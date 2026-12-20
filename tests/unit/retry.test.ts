import { describe, expect, it } from 'vitest';
import { decide, isRetryable, type AttemptOutcome } from '../../src/domain/retry.js';

const http = (statusCode: number): AttemptOutcome =>
  statusCode < 300 ? { kind: 'success', statusCode } : { kind: 'http_error', statusCode };

describe('isRetryable', () => {
  it.each([500, 502, 503, 504, 408, 409, 425, 429])('retries HTTP %i', (status) => {
    expect(isRetryable(http(status))).toBe(true);
  });

  it.each([400, 401, 403, 404, 410, 413, 422, 301])('does not retry HTTP %i', (status) => {
    expect(isRetryable(http(status))).toBe(false);
  });

  it('retries network errors but never blocked targets', () => {
    expect(isRetryable({ kind: 'network_error', error: 'ECONNREFUSED' })).toBe(true);
    expect(isRetryable({ kind: 'blocked', error: 'private address' })).toBe(false);
  });
});

describe('decide', () => {
  it('succeeds on 2xx', () => expect(decide(http(204), 1, 3)).toEqual({ action: 'succeed' }));
  it('retries while budget remains', () => expect(decide(http(503), 2, 3)).toEqual({ action: 'retry' }));
  it('dead-letters when the budget is exhausted', () => {
    expect(decide(http(503), 3, 3)).toEqual({ action: 'dead', reason: 'max attempts (3) exhausted: HTTP 503' });
  });
  it('dead-letters permanent failures immediately', () => {
    expect(decide(http(410), 1, 10)).toEqual({ action: 'dead', reason: 'HTTP 410' });
  });
});
