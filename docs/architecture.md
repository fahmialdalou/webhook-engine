# Architecture

## Components

| Component     | Entry point            | Responsibility                                                     |
| ------------- | ---------------------- | ------------------------------------------------------------------ |
| API           | `src/server.ts`        | Ingestion, admin API, health, metrics, OpenAPI                     |
| Worker        | `src/worker.ts`        | Executes delivery attempts, schedules retries, runs the reconciler |
| Demo receiver | `src/demo/receiver.ts` | Local receiver with deliberately failing routes                    |

Both processes are built from the same codebase and image and differ only in their command. This keeps deployment simple while letting API and worker scale independently.

## Module layout

```
src/
  api/          Fastify app, routes, request/response schemas, admin auth
  config/       Environment validation
  delivery/     Outbound HTTP client and the attempt processor
  domain/       Pure logic: signatures, backoff, retry decisions, SSRF rules
  queue/        BullMQ queue and the DeliveryScheduler abstraction
  services/     Ingestion, replay, reconciliation
  lib/          Database, Redis, logging, errors, shutdown
```

`domain/` has no I/O and is fully unit tested. `services/` and `delivery/` depend on the database and on the `DeliveryScheduler` interface, so tests can replace the queue with a recording fake.

## Data model

```mermaid
erDiagram
    Source ||--o{ Event : sends
    Event ||--o{ Delivery : "fans out to"
    Endpoint ||--o{ Delivery : receives
    Delivery ||--o{ DeliveryAttempt : records
    Event { uuid id string externalId string type jsonb payload }
    Delivery { uuid id enum status int attemptCount int attemptsBeforeReplay timestamp nextAttemptAt timestamp lockedUntil }
    DeliveryAttempt { int attemptNumber int statusCode string error int durationMs }
```

- `Event (sourceId, externalId)` is unique, which is the idempotency key.
- `Delivery (eventId, endpointId)` is unique, so an event can never be fanned out to the same endpoint twice.
- `DeliveryAttempt (deliveryId, attemptNumber)` is unique, so an attempt cannot be recorded twice.

## Ingestion flow

```mermaid
sequenceDiagram
    participant P as Provider
    participant A as API
    participant DB as PostgreSQL
    participant Q as Redis
    P->>A: POST /v1/sources/:id/events (signed)
    A->>DB: load source
    A->>A: verify signature on raw body, validate envelope
    A->>DB: BEGIN; insert event; select endpoints; insert deliveries; COMMIT
    alt unique violation
        A-->>P: 200 duplicate, original event id
    else committed
        A->>Q: enqueue attempt 1 per delivery (2 s timeout)
        A-->>P: 202
    end
```

The response is sent after the commit, not after the enqueue. If Redis is unavailable, enqueueing fails fast, the API still returns `202`, and the reconciler schedules the deliveries once Redis is back. This was verified by stopping the Redis container during ingestion.

## Delivery flow

Each BullMQ job is `{ deliveryId, attempt }`, with the deterministic job id `<deliveryId>_<attempt>`.

1. Load the delivery. Skip it if it is final or if `attemptCount + 1 !== attempt` (a stale job).
2. **Claim**: run `UPDATE … SET lockedUntil = now + timeout + 5s WHERE attemptCount = attempt - 1 AND status IN (PENDING, RETRYING) AND (lockedUntil IS NULL OR lockedUntil < now)`. If no row is updated, another worker owns this attempt.
3. Sign and send the request with the endpoint timeout, without following redirects.
4. Classify the outcome and decide whether to succeed, retry or dead-letter (`domain/retry.ts`).
5. In one transaction, insert the attempt row and update the delivery (status, `attemptCount`, `nextAttemptAt`, clear the lease).
6. For a retry, enqueue attempt `n + 1` with the computed delay.

Delivery retries are business logic, so they are stored in PostgreSQL and scheduled as new jobs. BullMQ's own job retries (5, exponential) only cover infrastructure errors such as the database being briefly unavailable. Keeping the two separate means per-endpoint policies and `Retry-After` are easy to apply, and the attempt history is always complete.

## Reconciler

Every `RECONCILE_INTERVAL_MS`, the worker selects `PENDING`/`RETRYING` deliveries whose `nextAttemptAt` is older than `RECONCILE_GRACE_MS` and that are not leased, then re-enqueues their next attempt. Deterministic job ids make this idempotent while a job is waiting or delayed. BullMQ ignores an add whose job id still exists, including completed and failed jobs, so the reconciler removes a finished job for the same attempt before re-adding it. The processor's stale, final-state and lease checks make that re-run safe.

It recovers from:

- Redis being unavailable during ingestion or retry scheduling
- a process crash between the database commit and the enqueue
- Redis losing data (for example, a restart without persistence)

## Failure matrix

| Failure                                               | Behaviour                                                                                                                                                                                                               |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Duplicate event from provider                         | `200`, original event id, nothing new created                                                                                                                                                                           |
| Concurrent duplicates                                 | Unique constraint; exactly one `202`                                                                                                                                                                                    |
| Bad signature, unknown source, stale timestamp        | `401`, same message for all three                                                                                                                                                                                       |
| Redis down during ingestion                           | `202`; deliveries wait in PostgreSQL for the reconciler                                                                                                                                                                 |
| Redis down for rate limiting                          | Rate limiting is skipped and requests are still accepted                                                                                                                                                                |
| PostgreSQL down during ingestion                      | `500`; the provider retries (nothing was acknowledged)                                                                                                                                                                  |
| Receiver 5xx / 408 / 429 / timeout / connection error | Retry with backoff                                                                                                                                                                                                      |
| Receiver 4xx (other) / 3xx                            | Dead-lettered immediately                                                                                                                                                                                               |
| Endpoint resolves to a private IP                     | Dead-lettered as `blocked`                                                                                                                                                                                              |
| Endpoint disabled                                     | Pending deliveries are dead-lettered on their next attempt, recorded as a consumed attempt, and can be replayed once the endpoint is re-enabled                                                                         |
| Worker crash mid-request                              | BullMQ's stalled-job check re-runs the job; it fails while the lease is held and is retried until the lease expires, then sends again. The receiver may see a duplicate                                                 |
| SIGTERM                                               | HTTP server stops accepting, in-flight jobs and any running reconcile pass finish, connections close. `SHUTDOWN_TIMEOUT_MS` (default 40 s) exceeds the longest endpoint timeout, and Compose allows 45 s before SIGKILL |
