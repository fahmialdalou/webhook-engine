import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { generateSecret, sign } from '../../src/domain/signature.js';
import { createSecretBox, parseKeyring } from '../../src/lib/secret-box.js';
import { reencryptSecrets } from '../../src/services/reencrypt.js';
import { auth, createTestApp, createTestDb, recordingScheduler, secrets, truncate } from './helpers.js';

const db = createTestDb();
let scheduler = recordingScheduler();
let app: FastifyInstance;

async function setup() {
  await app?.close();
  scheduler = recordingScheduler();
  app = await createTestApp(db, scheduler);
  const source = (
    await app.inject({ method: 'POST', url: '/v1/sources', headers: auth, payload: { name: 'shop' } })
  ).json<{ id: string; signingSecret: string }>();
  await app.inject({
    method: 'POST',
    url: '/v1/endpoints',
    headers: auth,
    payload: { url: 'https://hooks.example.com/orders', eventTypes: ['order.created'] },
  });
  await app.inject({
    method: 'POST',
    url: '/v1/endpoints',
    headers: auth,
    payload: { url: 'https://audit.example.com/all', eventTypes: ['*'] },
  });
  return source;
}

function send(
  source: { id: string; signingSecret: string },
  id: string,
  payload: object,
  secret = source.signingSecret,
) {
  const body = JSON.stringify(payload);
  return app.inject({
    method: 'POST',
    url: `/v1/sources/${source.id}/events`,
    headers: { 'content-type': 'application/json', ...sign(secret, id, body) },
    payload: body,
  });
}

const orderCreated = { type: 'order.created', data: { orderId: 1 } };

beforeEach(async () => {
  await truncate(db);
});

afterAll(async () => {
  await app?.close();
  await db.$disconnect();
});

describe('POST /v1/sources/:sourceId/events', () => {
  it('stores the event and fans out to every matching endpoint', async () => {
    const source = await setup();
    const response = await send(source, 'evt_1', orderCreated);

    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({ duplicate: false, deliveries: 2 });
    expect(await db.delivery.count({ where: { status: 'PENDING' } })).toBe(2);
    expect(scheduler.calls.map((call) => call.attempt)).toEqual([1, 1]);
  });

  it('only fans out to endpoints subscribed to the event type', async () => {
    const source = await setup();
    const response = await send(source, 'evt_1', { type: 'customer.updated', data: {} });
    expect(response.json()).toMatchObject({ deliveries: 1 });
  });

  it('returns the original event for a duplicate webhook-id without new deliveries', async () => {
    const source = await setup();
    const first = await send(source, 'evt_1', orderCreated);
    const second = await send(source, 'evt_1', orderCreated);

    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ eventId: first.json().eventId, duplicate: true, deliveries: 0 });
    expect(await db.delivery.count()).toBe(2);
  });

  it('accepts exactly one of many concurrent identical requests', async () => {
    const source = await setup();
    const responses = await Promise.all(Array.from({ length: 20 }, () => send(source, 'evt_race', orderCreated)));

    expect(responses.filter((response) => response.statusCode === 202)).toHaveLength(1);
    expect(responses.filter((response) => response.statusCode === 200)).toHaveLength(19);
    expect(await db.event.count()).toBe(1);
    expect(await db.delivery.count()).toBe(2);
  });

  it('rejects a bad signature, an unknown source and a stale timestamp identically', async () => {
    const source = await setup();
    const forged = await send(source, 'evt_1', orderCreated, generateSecret());
    const unknown = await send({ ...source, id: crypto.randomUUID() }, 'evt_1', orderCreated);

    const body = JSON.stringify(orderCreated);
    const stale = await app.inject({
      method: 'POST',
      url: `/v1/sources/${source.id}/events`,
      headers: {
        'content-type': 'application/json',
        ...sign(source.signingSecret, 'evt_2', body, new Date(Date.now() - 10 * 60_000)),
      },
      payload: body,
    });

    for (const response of [forged, unknown, stale]) {
      expect(response.statusCode).toBe(401);
      expect(response.json().error.message).toBe('Signature verification failed');
    }
    expect(await db.event.count()).toBe(0);
  });

  it('rejects signed bodies that do not match the event envelope', async () => {
    const source = await setup();
    const response = await send(source, 'evt_1', { type: 'Not A Type!', data: [] });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('invalid_event');
  });

  it('accepts the event even when the queue is unavailable, leaving it for the reconciler', async () => {
    const source = await setup();
    scheduler.fail = true;
    const response = await send(source, 'evt_1', orderCreated);

    expect(response.statusCode).toBe(202);
    expect(await db.delivery.count({ where: { status: 'PENDING' } })).toBe(2);
  });
});

describe('admin API', () => {
  it('requires the admin key', async () => {
    await setup();
    const missing = await app.inject({ method: 'GET', url: '/v1/endpoints' });
    const wrong = await app.inject({ method: 'GET', url: '/v1/endpoints', headers: { authorization: 'Bearer nope' } });
    expect(missing.statusCode).toBe(401);
    expect(wrong.statusCode).toBe(401);
  });

  it('refuses endpoints that point at private or metadata addresses', async () => {
    await setup();
    const response = await app.inject({
      method: 'POST',
      url: '/v1/endpoints',
      headers: auth,
      payload: { url: 'http://169.254.169.254/latest/meta-data', eventTypes: ['*'] },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toMatch(/not publicly routable/);
  });

  it('never returns signing secrets after creation', async () => {
    await setup();
    const list = await app.inject({ method: 'GET', url: '/v1/endpoints', headers: auth });
    expect(list.body).not.toContain('whsec_');
  });

  it('paginates deliveries with a cursor', async () => {
    const source = await setup();
    for (const id of ['a', 'b', 'c']) await send(source, `evt_${id}`, orderCreated);

    const first = await app.inject({ method: 'GET', url: '/v1/deliveries?limit=4', headers: auth });
    const page1 = first.json<{ data: Array<{ id: string }>; nextCursor: string }>();
    const second = await app.inject({
      method: 'GET',
      url: `/v1/deliveries?limit=4&cursor=${page1.nextCursor}`,
      headers: auth,
    });
    const page2 = second.json<{ data: Array<{ id: string }>; nextCursor: string | null }>();

    expect(page1.data).toHaveLength(4);
    expect(page2.data).toHaveLength(2);
    expect(page2.nextCursor).toBeNull();
    expect(new Set([...page1.data, ...page2.data].map((row) => row.id)).size).toBe(6);
  });

  it('serves an OpenAPI document', async () => {
    await setup();
    const response = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(response.json().paths).toHaveProperty('/v1/sources/{sourceId}/events');
  });
});

describe('rate limiting', () => {
  it('limits per source and client IP, so unsigned traffic from elsewhere cannot exhaust a provider', async () => {
    const source = await setup();
    await app.close();
    app = await createTestApp(db, scheduler, { INGEST_RATE_LIMIT_PER_MINUTE: 3 });

    const attempt = (remoteAddress: string) =>
      app.inject({
        method: 'POST',
        url: `/v1/sources/${source.id}/events`,
        remoteAddress,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });

    const attacker = await Promise.all(Array.from({ length: 5 }, () => attempt('203.0.113.10')));
    expect(attacker.map((response) => response.statusCode)).toContain(429);

    const body = JSON.stringify(orderCreated);
    const provider = await app.inject({
      method: 'POST',
      url: `/v1/sources/${source.id}/events`,
      remoteAddress: '198.51.100.20',
      headers: { 'content-type': 'application/json', ...sign(source.signingSecret, 'evt_rl', body) },
      payload: body,
    });
    expect(provider.statusCode).toBe(202);
  });
});

describe('signing secrets at rest', () => {
  it('stores secrets encrypted and bound to their row, and still verifies with them', async () => {
    const source = await setup();
    const stored = await db.source.findUniqueOrThrow({ where: { id: source.id } });
    expect(stored.signingSecret).toMatch(/^enc:v1:test-1:/);
    expect(stored.signingSecret).not.toContain(source.signingSecret.slice(6));
    for (const endpoint of await db.endpoint.findMany()) expect(endpoint.signingSecret).toMatch(/^enc:v1:test-1:/);
    expect((await send(source, 'evt_enc', orderCreated)).statusCode).toBe(202);
  });

  it('accepts a legacy plaintext secret, then re-encrypts it without changing it', async () => {
    const source = await setup();
    const plaintext = generateSecret();
    await db.source.update({ where: { id: source.id }, data: { signingSecret: plaintext } });
    expect((await send({ id: source.id, signingSecret: plaintext }, 'evt_legacy', orderCreated)).statusCode).toBe(202);

    expect(await reencryptSecrets(db, secrets)).toEqual({ sources: 1, endpoints: 0 });
    expect((await db.source.findUniqueOrThrow({ where: { id: source.id } })).signingSecret).toMatch(/^enc:v1:test-1:/);
    expect((await send({ id: source.id, signingSecret: plaintext }, 'evt_after', orderCreated)).statusCode).toBe(202);
    expect(await reencryptSecrets(db, secrets)).toEqual({ sources: 0, endpoints: 0 });
  });

  it('moves secrets to a new key during rotation', async () => {
    const source = await setup();
    const rotated = createSecretBox(
      parseKeyring(`test-2:${Buffer.alloc(32, 9).toString('base64')},test-1:${Buffer.alloc(32, 7).toString('base64')}`),
    );
    expect(await reencryptSecrets(db, rotated)).toEqual({ sources: 1, endpoints: 2 });
    const stored = await db.source.findUniqueOrThrow({ where: { id: source.id } });
    expect(stored.signingSecret).toMatch(/^enc:v1:test-2:/);
    expect(rotated.decrypt(stored.signingSecret, { table: 'source', id: source.id })).toBe(source.signingSecret);
  });

  it('never returns the stored value from the admin API', async () => {
    await setup();
    const listed = await app.inject({ method: 'GET', url: '/v1/endpoints', headers: auth });
    expect(listed.body).not.toContain('enc:v1:');
    expect(listed.body).not.toContain('whsec_');
  });
});
