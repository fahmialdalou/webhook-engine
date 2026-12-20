import { describe, expect, it } from 'vitest';
import { generateSecret, sign, verify } from '../../src/domain/signature.js';

const secret = generateSecret();
const body = JSON.stringify({ type: 'order.created', data: { id: 1 } });
const now = new Date('2026-01-01T12:00:00Z');

describe('signature', () => {
  it('verifies a signature it produced', () => {
    const headers = sign(secret, 'evt_1', body, now);
    expect(verify(secret, headers, body, 300, now)).toEqual({ ok: true });
  });

  it('matches the Standard Webhooks reference vector', () => {
    const vectorSecret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
    const headers = sign(
      vectorSecret,
      'msg_p5jXN8AQM9LWM0D4loKWxJek',
      '{"test": 2432232314}',
      new Date(1614265330 * 1000),
    );
    expect(headers['webhook-signature']).toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
  });

  it('rejects a modified body', () => {
    const headers = sign(secret, 'evt_1', body, now);
    expect(verify(secret, headers, body.replace('1', '2'), 300, now)).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });
  });

  it('rejects a different secret', () => {
    const headers = sign(generateSecret(), 'evt_1', body, now);
    expect(verify(secret, headers, body, 300, now).ok).toBe(false);
  });

  it('rejects a reused signature with a different event id', () => {
    const headers = { ...sign(secret, 'evt_1', body, now), 'webhook-id': 'evt_2' };
    expect(verify(secret, headers, body, 300, now).ok).toBe(false);
  });

  it('rejects timestamps outside the tolerance in both directions', () => {
    const headers = sign(secret, 'evt_1', body, now);
    const later = new Date(now.getTime() + 301_000);
    const earlier = new Date(now.getTime() - 301_000);
    expect(verify(secret, headers, body, 300, later)).toEqual({ ok: false, reason: 'timestamp_out_of_tolerance' });
    expect(verify(secret, headers, body, 300, earlier)).toEqual({ ok: false, reason: 'timestamp_out_of_tolerance' });
  });

  it('accepts any valid signature in a multi-signature header (secret rotation)', () => {
    const headers = sign(secret, 'evt_1', body, now);
    const rotated = { ...headers, 'webhook-signature': `v1,AAAA ${headers['webhook-signature']}` };
    expect(verify(secret, rotated, body, 300, now).ok).toBe(true);
  });

  it('reports missing and malformed headers', () => {
    expect(verify(secret, {}, body, 300, now)).toEqual({ ok: false, reason: 'missing_headers' });
    const headers = { ...sign(secret, 'evt_1', body, now), 'webhook-timestamp': 'yesterday' };
    expect(verify(secret, headers, body, 300, now)).toEqual({ ok: false, reason: 'invalid_timestamp' });
  });
});
