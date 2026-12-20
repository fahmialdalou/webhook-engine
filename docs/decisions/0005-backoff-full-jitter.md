# 5. Exponential backoff with full jitter

Status: accepted

## Context

When a receiver fails, many deliveries fail at the same moment. Plain exponential backoff retries them together, so the receiver gets synchronized bursts just as it recovers.

## Decision

Delay = `random(0, min(maxMs, baseMs * 2^(n-1)))` ("full jitter"). A receiver's `Retry-After` overrides it, capped at `maxMs`. Each endpoint has its own `maxAttempts`, `backoffBaseMs`, `backoffMaxMs` and `timeoutMs`.

## Consequences

- Retries spread evenly across the window, at the cost of some retries happening sooner than with a fixed delay.
- With the defaults (base 1 s, max 1 h, 8 attempts), the total retry window is bounded but random. The upper bound is what matters for receivers' expectations and is documented per endpoint.
