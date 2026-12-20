import { afterAll, describe, expect, it } from 'vitest';
import { Worker } from 'bullmq';
import { createHttpClient } from '../../src/delivery/http-client.js';
import { processDelivery } from '../../src/delivery/processor.js';
import { sign } from '../../src/domain/signature.js';
import { createRedis } from '../../src/lib/redis.js';
import { createDeliveryQueue, queueScheduler, type DeliveryJob } from '../../src/queue/delivery-queue.js';
import { TEST_REDIS_URL, auth, createTestApp, createTestDb, logger, startReceiver, truncate } from './helpers.js';

const db = createTestDb();
const queueName = `test-${crypto.randomUUID()}`;
const queue = createDeliveryQueue(queueName, TEST_REDIS_URL);
const scheduler = queueScheduler(queue);
const http = createHttpClient({ allowHttp: true, allowedPrivateHosts: ['127.0.0.1'] });
const workerConnection = createRedis(TEST_REDIS_URL);

afterAll(async () => {
  await queue.obliterate({ force: true });
  await queue.close();
  await http.close();
  workerConnection.disconnect();
  await db.$disconnect();
});

describe('end to end through BullMQ', () => {
  it('ingests, queues, retries and delivers an event', async () => {
    await truncate(db);
    let calls = 0;
    const receiver = await startReceiver((_request, response) => {
      calls += 1;
      response.statusCode = calls === 1 ? 503 : 200;
      response.end();
    });
    const worker = new Worker<DeliveryJob>(
      queueName,
      async (job) => processDelivery({ db, http, scheduler, logger }, job.data),
      { connection: workerConnection, concurrency: 4 },
    );
    const app = await createTestApp(db, scheduler);

    try {
      const source = (
        await app.inject({ method: 'POST', url: '/v1/sources', headers: auth, payload: { name: 'e2e' } })
      ).json<{ id: string; signingSecret: string }>();
      await app.inject({
        method: 'POST',
        url: '/v1/endpoints',
        headers: auth,
        payload: { url: receiver.url, eventTypes: ['order.paid'], backoffBaseMs: 100, backoffMaxMs: 1_000 },
      });

      const body = JSON.stringify({ type: 'order.paid', data: { orderId: 99 } });
      const response = await app.inject({
        method: 'POST',
        url: `/v1/sources/${source.id}/events`,
        headers: { 'content-type': 'application/json', ...sign(source.signingSecret, 'evt_e2e', body) },
        payload: body,
      });
      expect(response.statusCode).toBe(202);

      await expect
        .poll(async () => (await db.delivery.findFirst())?.status, { timeout: 10_000, interval: 100 })
        .toBe('SUCCEEDED');
      expect(calls).toBe(2);
      expect(await db.deliveryAttempt.count()).toBe(2);
    } finally {
      await worker.close();
      await app.close();
      await receiver.close();
    }
  });
});
