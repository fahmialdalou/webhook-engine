export type BackoffPolicy = {
  baseMs: number;
  maxMs: number;
};

/**
 * Exponential backoff with full jitter: a random delay in [0, min(max, base * 2^(n-1))].
 * Full jitter spreads retries from many deliveries that failed together, which avoids
 * hammering a recovering receiver in synchronized waves.
 */
export function computeBackoffMs(
  attemptNumber: number,
  policy: BackoffPolicy,
  random: () => number = Math.random,
): number {
  const exponent = Math.min(Math.max(attemptNumber - 1, 0), 30);
  const ceiling = Math.min(policy.maxMs, policy.baseMs * 2 ** exponent);
  return Math.floor(random() * ceiling);
}

/** Parses Retry-After as delta-seconds or an HTTP date. Returns undefined when unusable. */
export function parseRetryAfter(value: string | undefined, now: Date = new Date()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - now.getTime());
}

/** A receiver's Retry-After wins over our own backoff, but never beyond the policy maximum. */
export function nextDelayMs(
  attemptNumber: number,
  policy: BackoffPolicy,
  retryAfterMs: number | undefined,
  random?: () => number,
): number {
  if (retryAfterMs !== undefined) return Math.min(retryAfterMs, policy.maxMs);
  return computeBackoffMs(attemptNumber, policy, random);
}
