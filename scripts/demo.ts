import { randomUUID } from 'node:crypto';
import { sign } from '../src/domain/signature.js';

// Walks through the main failure scenarios against a running API, worker and demo receiver.
// Usage: pnpm demo   (expects API_URL, RECEIVER_URL and ADMIN_API_KEY, defaults match .env.example)

try {
  process.loadEnvFile();
} catch {
  // optional
}

const api = process.env['API_URL'] ?? 'http://localhost:3000';
const receiver = process.env['RECEIVER_URL'] ?? 'http://localhost:4000';
const adminKey = process.env['ADMIN_API_KEY'] ?? '';

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${api}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${adminKey}`,
      ...(body !== undefined && { 'content-type': 'application/json' }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const json = (await response.json()) as T;
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status} ${JSON.stringify(json)}`);
  return json;
}

async function send(sourceId: string, secret: string, id: string, type: string, data: object) {
  const body = JSON.stringify({ type, timestamp: new Date().toISOString(), data });
  const response = await fetch(`${api}/v1/sources/${sourceId}/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...sign(secret, id, body) },
    body,
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const suffix = randomUUID().slice(0, 8);

const source = await call<{ id: string; signingSecret: string }>('POST', '/v1/sources', { name: `demo-${suffix}` });
const endpoints = {
  ok: '/ok',
  flaky: '/flaky',
  rateLimited: '/rate-limited',
  gone: '/gone',
  slow: '/slow',
};
const policy = { maxAttempts: 4, backoffBaseMs: 500, backoffMaxMs: 4_000, timeoutMs: 2_000 };
const created: Record<string, string> = {};
for (const [name, path] of Object.entries(endpoints)) {
  const endpoint = await call<{ id: string }>('POST', '/v1/endpoints', {
    url: `${receiver}${path}`,
    description: `demo ${name}`,
    eventTypes: [`demo.${suffix}`],
    ...policy,
  });
  created[name] = endpoint.id;
}
console.log('registered source and endpoints:', Object.keys(created).join(', '));

const eventId = `evt_${suffix}`;
const first = await send(source.id, source.signingSecret, eventId, `demo.${suffix}`, { orderId: 1042 });
const duplicate = await send(source.id, source.signingSecret, eventId, `demo.${suffix}`, { orderId: 1042 });
const forged = await send(
  source.id,
  'whsec_' + Buffer.from('wrong-secret-wrong-secret-123456').toString('base64'),
  `evt_forged_${suffix}`,
  `demo.${suffix}`,
  {},
);
console.log('first send     ->', first.status, first.body);
console.log('duplicate send ->', duplicate.status, duplicate.body);
console.log('forged send    ->', forged.status, forged.body);

console.log('waiting for retries to play out...');
await sleep(15_000);

const event = await call<{
  deliveries: Array<{ id: string; endpointId: string; status: string; attemptCount: number; lastError: string | null }>;
}>('GET', `/v1/events/${String(first.body['eventId'])}`);
const nameOf = (endpointId: string) => Object.entries(created).find(([, id]) => id === endpointId)?.[0];
console.table(
  event.deliveries.map((delivery) => ({
    endpoint: nameOf(delivery.endpointId),
    status: delivery.status,
    attempts: delivery.attemptCount,
    lastError: delivery.lastError,
  })),
);

const dead = event.deliveries.find((delivery) => nameOf(delivery.endpointId) === 'gone');
if (dead) {
  await call('PATCH', `/v1/endpoints/${created['gone']}`, { url: `${receiver}/ok` });
  const replay = await call('POST', `/v1/deliveries/${dead.id}/replay`);
  await sleep(2_000);
  const after = await call<{ status: string; attempts: unknown[] }>('GET', `/v1/deliveries/${dead.id}`);
  console.log('replayed dead delivery after fixing the endpoint:', replay, '->', after.status);
}
