import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pino } from 'pino';
import { loadEnv } from '../../src/config/env.js';
import { buildApp } from '../../src/api/app.js';
import { createDb, type Db } from '../../src/lib/db.js';
import { createSecretBox } from '../../src/lib/secret-box.js';
import { createApiMetrics } from '../../src/metrics.js';
import type { DeliveryScheduler } from '../../src/queue/delivery-queue.js';
import { TEST_DATABASE_URL } from './global-setup.js';

export const TEST_REDIS_URL = process.env['TEST_REDIS_URL'] ?? 'redis://localhost:6380/1';
export const ADMIN_KEY = 'test-admin-key-0123456789abcdef0123456789';
export const logger = pino({ level: 'silent' });

export const testEnv = loadEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: TEST_DATABASE_URL,
  REDIS_URL: TEST_REDIS_URL,
  ADMIN_API_KEY: ADMIN_KEY,
  SECRETS_ENCRYPTION_KEYS: `test-1:${Buffer.alloc(32, 7).toString('base64')}`,
  OUTBOUND_ALLOW_HTTP: 'true',
  OUTBOUND_ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
});

export const secrets = createSecretBox(testEnv.SECRETS_ENCRYPTION_KEYS);

export const auth = { authorization: `Bearer ${ADMIN_KEY}` };

export function createTestDb(): Db {
  return createDb(TEST_DATABASE_URL);
}

export async function truncate(db: Db) {
  await db.$executeRawUnsafe(
    'TRUNCATE "DeliveryAttempt", "Delivery", "Event", "Endpoint", "Source" RESTART IDENTITY CASCADE',
  );
}

export type ScheduledCall = { deliveryId: string; attempt: number; delayMs: number; replaceFinished: boolean };

export function recordingScheduler(): DeliveryScheduler & { calls: ScheduledCall[]; fail: boolean } {
  const scheduler = {
    calls: [] as ScheduledCall[],
    fail: false,
    async schedule(deliveryId: string, attempt: number, delayMs: number, options?: { replaceFinished?: boolean }) {
      if (scheduler.fail) throw new Error('redis unavailable');
      scheduler.calls.push({ deliveryId, attempt, delayMs, replaceFinished: options?.replaceFinished ?? false });
    },
  };
  return scheduler;
}

export async function createTestApp(db: Db, scheduler: DeliveryScheduler, env: Partial<typeof testEnv> = {}) {
  return buildApp({
    env: { ...testEnv, ...env },
    db,
    secrets,
    scheduler,
    metrics: createApiMetrics(async () => ({})),
    pingRedis: async () => undefined,
  });
}

type ReceivedRequest = { path: string; headers: IncomingHttpHeaders; body: string };
type Handler = (request: ReceivedRequest, response: ServerResponse) => void | Promise<void>;

export async function startReceiver(handler: Handler) {
  const requests: ReceivedRequest[] = [];
  const server = createServer((request, response) => void handle(request, response));
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const received = { path: request.url ?? '/', headers: request.headers, body: Buffer.concat(chunks).toString() };
    requests.push(received);
    await handler(received, response);
  };
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export const respond =
  (status: number, headers: Record<string, string> = {}): Handler =>
  (_request, response) => {
    for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
    response.statusCode = status;
    response.end('{}');
  };
