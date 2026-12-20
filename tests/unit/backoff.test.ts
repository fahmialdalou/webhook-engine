import { describe, expect, it } from 'vitest';
import { computeBackoffMs, nextDelayMs, parseRetryAfter } from '../../src/domain/backoff.js';

const policy = { baseMs: 1_000, maxMs: 60_000 };

describe('computeBackoffMs', () => {
  it('doubles the ceiling with every attempt', () => {
    const atMax = () => 0.999_999;
    expect(computeBackoffMs(1, policy, atMax)).toBe(999);
    expect(computeBackoffMs(2, policy, atMax)).toBe(1_999);
    expect(computeBackoffMs(4, policy, atMax)).toBe(7_999);
  });

  it('never exceeds the policy maximum', () => {
    expect(computeBackoffMs(50, policy, () => 0.999_999)).toBeLessThan(policy.maxMs);
  });

  it('uses full jitter, so the delay can be anywhere from zero to the ceiling', () => {
    expect(computeBackoffMs(5, policy, () => 0)).toBe(0);
    const samples = Array.from({ length: 1_000 }, () => computeBackoffMs(3, policy));
    expect(Math.min(...samples)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...samples)).toBeLessThan(4_000);
  });
});

describe('parseRetryAfter', () => {
  const now = new Date('2026-01-01T00:00:00Z');
  it('parses delta seconds', () => expect(parseRetryAfter('120', now)).toBe(120_000));
  it('parses HTTP dates', () => expect(parseRetryAfter('Thu, 01 Jan 2026 00:00:30 GMT', now)).toBe(30_000));
  it('clamps dates in the past to zero', () => expect(parseRetryAfter('Wed, 31 Dec 2025 00:00:00 GMT', now)).toBe(0));
  it('ignores garbage', () => {
    expect(parseRetryAfter('soon', now)).toBeUndefined();
    expect(parseRetryAfter(undefined, now)).toBeUndefined();
  });
});

describe('nextDelayMs', () => {
  it('prefers Retry-After but caps it at the policy maximum', () => {
    expect(nextDelayMs(1, policy, 5_000)).toBe(5_000);
    expect(nextDelayMs(1, policy, 3_600_000)).toBe(60_000);
  });
});
