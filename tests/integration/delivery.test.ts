import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHttpClient } from '../../src/delivery/http-client.js';
import { processDelivery, type ProcessorDeps } from '../../src/delivery/processor.js';
import { verify } from '../../src/domain/signature.js';
import { reconcileOnce } from '../../src/services/reconciler.js';
import { replayDelivery } from '../../src/services/replay.js';
import { createTestDb, logger, recordingScheduler, respond, secrets, startReceiver, truncate } from './helpers.js';

const db = createTestDb();
const http = createHttpClient({ allowHttp: true, allowedPrivateHosts: ['127.0.0.1'] });
let scheduler = recordingScheduler();
let receiver: Awaited<ReturnType<typeof startReceiver>> | undefined;

const deps = (): ProcessorDeps => ({ db, secrets, http, scheduler, logger, random: () => 0.5 });
const ENDPOINT_SECRET = 'whsec_ZW5kcG9pbnQtc2VjcmV0';

async function seed(
  url: string,
  overrides: Partial<{ maxAttempts: number; enabled: boolean; timeoutMs: number; plaintextSecret: boolean }> = {},
) {
  const endpointId = crypto.randomUUID();
  const source = await db.source.create({
    data: { name: `s-${crypto.randomUUID()}`, signingSecret: 'whsec_c2VjcmV0' },
  });
  const endpoint = await db.endpoint.create({
    data: {
      id: endpointId,
      url,
      eventTypes: ['*'],
      signingSecret: overrides.plaintextSecret
        ? ENDPOINT_SECRET
        : secrets.encrypt(ENDPOINT_SECRET, { table: 'endpoint', id: endpointId }),
      maxAttempts: overrides.maxAttempts ?? 3,
      backoffBaseMs: 1_000,
      backoffMaxMs: 10_000,
      timeoutMs: overrides.timeoutMs ?? 2_000,
      enabled: overrides.enabled ?? true,
    },
  });
  const event = await db.event.create({
    data: { sourceId: source.id, externalId: 'evt_1', type: 'order.created', payload: { orderId: 7 } },
  });
  const delivery = await db.delivery.create({
    data: { eventId: event.id, endpointId: endpoint.id, nextAttemptAt: new Date() },
  });
  return { endpoint, event, delivery };
}

beforeEach(async () => {
  await truncate(db);
  scheduler = recordingScheduler();
});

afterEach(async () => {
  await receiver?.close();
  receiver = undefined;
});

afterAll(async () => {
  await http.close();
  await db.$disconnect();
});

describe('processDelivery', () => {
  it('delivers a signed payload the receiver can verify', async () => {
    receiver = await startReceiver(respond(200));
    const { delivery, event, endpoint } = await seed(`${receiver.url}/hook`);

    expect(await processDelivery(deps(), { deliveryId: delivery.id, attempt: 1 })).toEqual({ result: 'succeeded' });

    const [request] = receiver.requests;
    expect(request?.headers['webhook-id']).toBe(event.id);
    expect(endpoint.signingSecret).toMatch(/^enc:v1:test-1:/);
    const verification = verify(
      ENDPOINT_SECRET,
      {
        'webhook-id': String(request?.headers['webhook-id']),
        'webhook-timestamp': String(request?.headers['webhook-timestamp']),
        'webhook-signature': String(request?.headers['webhook-signature']),
      },
      request?.body ?? '',
      300,
    );
    expect(verification.ok).toBe(true);
    expect(JSON.parse(request?.body ?? '{}')).toMatchObject({ type: 'order.created', data: { orderId: 7 } });

    const stored = await db.delivery.findUniqueOrThrow({ where: { id: delivery.id }, include: { attempts: true } });
    expect(stored.status).toBe('SUCCEEDED');
    expect(stored.attempts).toHaveLength(1);
    expect(stored.attempts[0]?.statusCode).toBe(200);
  });

  it('still delivers for an endpoint whose secret predates encryption', async () => {
    receiver = await startReceiver(respond(200));
    const { delivery } = await seed(`${receiver.url}/hook`, { plaintextSecret: true });
    expect(await processDelivery(deps(), { deliveryId: delivery.id, attempt: 1 })).toEqual({ result: 'succeeded' });
  });

  it('schedules a retry with backoff after a 503', async () => {
    receiver = await startReceiver(respond(503));
    const { delivery } = await seed(receiver.url);

    const result = await processDelivery(deps(), { deliveryId: delivery.id, attempt: 1 });

    expect(result).toEqual({ result: 'retry_scheduled', delayMs: 500 });
    expect(scheduler.calls).toEqual([{ deliveryId: delivery.id, attempt: 2, delayMs: 500, replaceFinished: false }]);
    const stored = await db.delivery.findUniqueOrThrow({ where: { id: delivery.id } });
    expect(stored).toMatchObject({ status: 'RETRYING', attemptCount: 1, lastError: 'HTTP 503', lockedUntil: null });
  });

  it('honours Retry-After from a 429', async () => {
    receiver = await startReceiver(respond(429, { 'retry-after': '7' }));
    const { delivery } = await seed(receiver.url);
    expect(await processDelivery(deps(), { deliveryId: delivery.id, attempt: 1 })).toEqual({
      result: 'retry_scheduled',
      delayMs: 7_000,
    });
  });

  it('moves the delivery to dead letters once attempts are exhausted', async () => {
    receiver = await startReceiver(respond(500));
    const { delivery } = await seed(receiver.url, { maxAttempts: 2 });

    await processDelivery(deps(), { deliveryId: delivery.id, attempt: 1 });
    const result = await processDelivery(deps(), { deliveryId: delivery.id, attempt: 2 });

    expect(result).toEqual({ result: 'dead' });
    const stored = await db.delivery.findUniqueOrThrow({ where: { id: delivery.id }, include: { attempts: true } });
    expect(stored.status).toBe('DEAD');
    expect(stored.lastError).toBe('max attempts (2) exhausted: HTTP 500');
    expect(stored.attempts.map((attempt) => attempt.attemptNumber).sort()).toEqual([1, 2]);
  });

  it('dead-letters a permanent failure without retrying', async () => {
    receiver = await startReceiver(respond(410));
    const { delivery } = await seed(receiver.url, { maxAttempts: 10 });
    expect(await processDelivery(deps(), { deliveryId: delivery.id, attempt: 1 })).toEqual({ result: 'dead' });
    expect(scheduler.calls).toHaveLength(0);
  });

  it('treats a timeout as retryable', async () => {
    receiver = await startReceiver(async (_request, response) => {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      response.end();
    });
    const { delivery } = await seed(receiver.url, { timeoutMs: 500 });
    const result = await processDelivery(deps(), { deliveryId: delivery.id, attempt: 1 });
    expect(result.result).toBe('retry_scheduled');
    const stored = await db.delivery.findUniqueOrThrow({ where: { id: delivery.id } });
    expect(stored.lastError).toBe('timeout after 500ms');
  });

  it('retries when the receiver is unreachable', async () => {
    const { delivery } = await seed('http://127.0.0.1:9');
    const result = await processDelivery(deps(), { deliveryId: delivery.id, attempt: 1 });
    expect(result.result).toBe('retry_scheduled');
    const stored = await db.delivery.findUniqueOrThrow({ where: { id: delivery.id } });
    expect(stored.lastError).toMatch(/ECONNREFUSED/);
  });

  it('sends only once when the same attempt is processed concurrently', async () => {
    receiver = await startReceiver(async (_request, response) => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      response.end('ok');
    });
    const { delivery } = await seed(receiver.url);

    const results = await Promise.all(
      Array.from({ length: 5 }, () => processDelivery(deps(), { deliveryId: delivery.id, attempt: 1 })),
    );

    expect(receiver.requests).toHaveLength(1);
    expect(results.filter((result) => result.result === 'succeeded')).toHaveLength(1);
  });

  it('ignores stale jobs and deliveries that are already final', async () => {
    receiver = await startReceiver(respond(200));
    const { delivery } = await seed(receiver.url);
    expect(await processDelivery(deps(), { deliveryId: delivery.id, attempt: 3 })).toEqual({ result: 'stale' });
    await processDelivery(deps(), { deliveryId: delivery.id, attempt: 1 });
    expect(await processDelivery(deps(), { deliveryId: delivery.id, attempt: 1 })).toEqual({ result: 'already_final' });
    expect(receiver.requests).toHaveLength(1);
  });

  it('dead-letters deliveries for a disabled endpoint without sending, as a consumed attempt', async () => {
    receiver = await startReceiver(respond(200));
    const { delivery } = await seed(receiver.url, { enabled: false });
    expect(await processDelivery(deps(), { deliveryId: delivery.id, attempt: 1 })).toEqual({ result: 'dead' });
    expect(receiver.requests).toHaveLength(0);
    const stored = await db.delivery.findUniqueOrThrow({ where: { id: delivery.id } });
    expect(stored).toMatchObject({ status: 'DEAD', attemptCount: 1, lastError: 'endpoint disabled' });
    expect(await replayDelivery({ db, scheduler }, delivery.id)).toEqual({ attempt: 2 });
  });

  it('releases the lease when the attempt fails unexpectedly, so a retry can claim it', async () => {
    receiver = await startReceiver(respond(200));
    const { delivery } = await seed(receiver.url);
    const exploding = {
      send: () => Promise.reject(new Error('unexpected failure')),
      close: () => Promise.resolve(),
    };

    await expect(
      processDelivery({ ...deps(), http: exploding }, { deliveryId: delivery.id, attempt: 1 }),
    ).rejects.toThrow('unexpected failure');
    const afterFailure = await db.delivery.findUniqueOrThrow({ where: { id: delivery.id } });
    expect(afterFailure).toMatchObject({ lockedUntil: null, attemptCount: 0, status: 'PENDING' });

    expect(await processDelivery(deps(), { deliveryId: delivery.id, attempt: 1 })).toEqual({ result: 'succeeded' });
  });

  it('blocks targets that resolve to private addresses at connection time', async () => {
    const strictHttp = createHttpClient({ allowHttp: true, allowedPrivateHosts: [] });
    try {
      const { delivery } = await seed('http://localhost:4000/hook');
      const result = await processDelivery({ ...deps(), http: strictHttp }, { deliveryId: delivery.id, attempt: 1 });
      expect(result).toEqual({ result: 'dead' });
      const stored = await db.delivery.findUniqueOrThrow({ where: { id: delivery.id } });
      expect(stored.lastError).toMatch(/^blocked: /);
    } finally {
      await strictHttp.close();
    }
  });
});

describe('replay', () => {
  it('gives a dead delivery a fresh attempt budget', async () => {
    receiver = await startReceiver(respond(500));
    const { delivery } = await seed(receiver.url, { maxAttempts: 1 });
    await processDelivery(deps(), { deliveryId: delivery.id, attempt: 1 });

    expect(await replayDelivery({ db, scheduler }, delivery.id)).toEqual({ attempt: 2 });
    const reset = await db.delivery.findUniqueOrThrow({ where: { id: delivery.id } });
    expect(reset).toMatchObject({ status: 'PENDING', attemptsBeforeReplay: 1, replayCount: 1 });

    const result = await processDelivery(deps(), { deliveryId: delivery.id, attempt: 2 });
    expect(result).toEqual({ result: 'dead' });
    expect(await db.deliveryAttempt.count({ where: { deliveryId: delivery.id } })).toBe(2);
  });

  it('refuses to replay a delivery that is still in progress', async () => {
    const { delivery } = await seed('http://127.0.0.1:9');
    await expect(replayDelivery({ db, scheduler }, delivery.id)).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe('reconcileOnce', () => {
  it('re-enqueues overdue deliveries and leaves fresh or locked ones alone', async () => {
    const overdue = await seed('https://a.example.com');
    const fresh = await seed('https://b.example.com');
    const locked = await seed('https://c.example.com');
    const past = new Date(Date.now() - 120_000);
    await db.delivery.update({ where: { id: overdue.delivery.id }, data: { nextAttemptAt: past } });
    await db.delivery.update({
      where: { id: locked.delivery.id },
      data: { nextAttemptAt: past, lockedUntil: new Date(Date.now() + 60_000) },
    });

    expect(await reconcileOnce({ db, scheduler, logger }, 60_000)).toBe(1);
    expect(scheduler.calls).toEqual([
      { deliveryId: overdue.delivery.id, attempt: 1, delayMs: 0, replaceFinished: true },
    ]);
    expect(fresh.delivery.id).not.toBe(overdue.delivery.id);
  });
});
