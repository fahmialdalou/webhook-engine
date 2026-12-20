# webhook-engine

[![CI](https://github.com/fahmialdalou/webhook-engine/actions/workflows/ci.yml/badge.svg)](https://github.com/fahmialdalou/webhook-engine/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A webhook ingestion and delivery service. It accepts signed events from upstream systems, stores each one exactly once, fans them out to subscribed endpoints, and delivers them with retries, dead-lettering and replay.

Built with TypeScript, Fastify, PostgreSQL (Prisma), Redis (BullMQ) and Docker.

## Why this exists

Webhooks look simple until they fail in production. Providers retry, so the same event arrives twice. Receivers go down for an hour, and when they come back every retry lands at once. A URL that a user typed in points at `169.254.169.254`. A deploy restarts the worker in the middle of a delivery.

This project handles those cases deliberately and documents what it guarantees and what it does not.

## Features

| Area            | What it does                                                                                                                                                  |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ingestion       | [Standard Webhooks](https://www.standardwebhooks.com) HMAC-SHA256 verification, timestamp tolerance, envelope validation, raw-body signing, 256 KB body limit |
| Idempotency     | One event per `(source, webhook-id)`, enforced by a unique constraint, so it also holds under concurrent duplicates                                           |
| Delivery        | Asynchronous fan-out through BullMQ, signed outbound requests, per-endpoint timeout                                                                           |
| Retries         | Exponential backoff with full jitter, per-endpoint policy, `Retry-After` support, retryable vs permanent failure classification                               |
| Dead letters    | Exhausted or permanently failed deliveries are kept with their full attempt history                                                                           |
| Replay          | Replay a single delivery, every dead delivery of an event, or dead letters in bulk                                                                            |
| Recovery        | A reconciler re-enqueues deliveries whose job never reached Redis                                                                                             |
| SSRF protection | Private, loopback, link-local and metadata addresses are blocked when the connection is made, which also stops DNS rebinding                                  |
| Operations      | Structured JSON logs with secret redaction, liveness/readiness checks, Prometheus metrics, graceful shutdown, per-source rate limiting                        |
| API             | OpenAPI 3 spec generated from the Zod schemas, Swagger UI at `/docs`                                                                                          |

## Architecture

```mermaid
flowchart LR
    P[Provider] -- signed POST --> API
    subgraph webhook-engine
      API[API<br/>Fastify] -- event + deliveries<br/>one transaction --> PG[(PostgreSQL)]
      API -- enqueue attempt 1 --> R[(Redis / BullMQ)]
      R --> W[Worker]
      W -- claim, record attempt --> PG
      W -- schedule retry --> R
      REC[Reconciler] -- overdue deliveries --> PG
      REC -- re-enqueue --> R
    end
    W -- signed POST<br/>SSRF-guarded --> E1[Endpoint A]
    W --> E2[Endpoint B]
```

PostgreSQL is the source of truth. Redis only schedules work. If a job is lost, the delivery row still records what should happen next, and the reconciler re-enqueues it. See [docs/architecture.md](docs/architecture.md) for the full design and [docs/decisions](docs/decisions) for the reasoning behind each choice.

### Delivery lifecycle

```mermaid
stateDiagram-v2
    [*] --> PENDING: event ingested
    PENDING --> SUCCEEDED: 2xx
    PENDING --> RETRYING: 5xx, 408, 429, timeout, network error
    RETRYING --> SUCCEEDED: 2xx
    RETRYING --> RETRYING: retryable failure, budget left
    PENDING --> DEAD: 4xx, blocked target, endpoint disabled
    RETRYING --> DEAD: budget exhausted
    DEAD --> PENDING: replay
    SUCCEEDED --> PENDING: replay
```

## Delivery guarantees

**Ingestion.** Once the API returns `202`, the event and its deliveries are committed to PostgreSQL. A repeated `webhook-id` from the same source returns `200` with the original event id and creates nothing new. This holds even when the duplicates arrive at the same moment (covered by a test that sends 20 identical requests concurrently).

**Delivery is at-least-once.** A receiver can get the same event more than once:

- the worker crashes after the receiver accepted the request but before the attempt is recorded,
- the request times out on our side after the receiver already processed it,
- an operator replays a delivery that had succeeded.

Every attempt for the same event carries the same `webhook-id` header, so receivers should deduplicate on it. Exactly-once delivery over HTTP is not achievable without the receiver's cooperation, and this service does not claim it.

**Ordering is not guaranteed.** Retries and concurrent workers can reorder events. Receivers that care about order should compare the event `timestamp` or a version field in the payload.

**Retries are bounded.** After `maxAttempts` attempts (default 8), or on a permanent failure, a delivery is moved to `DEAD` and stays there until it is replayed.

**Within one attempt, at most one sender.** A worker claims an attempt with a conditional update and a lease of the endpoint timeout plus 5 seconds. Because the outbound request is aborted at the endpoint timeout, the lease always outlives it. A second job for the same attempt (a stalled-job re-run or a reconciler re-enqueue) finds the lease held, fails, and is retried by BullMQ until the lease is released.

## Getting started

Requirements: Node.js 22.18+, pnpm, and Docker (Docker Desktop, OrbStack or Colima).

```bash
cp .env.example .env              # then set ADMIN_API_KEY (openssl rand -hex 32)
                                  # and SECRETS_ENCRYPTION_KEYS (echo "k1:$(openssl rand -base64 32)")
pnpm install
docker compose up -d postgres redis
pnpm db:migrate
```

Run the three processes, each in its own terminal:

```bash
pnpm dev:api        # http://localhost:3000, docs at /docs
pnpm dev:worker
pnpm dev:receiver   # demo receiver on http://localhost:4000
```

To try the demo locally, set `OUTBOUND_ALLOW_HTTP=true` and `OUTBOUND_ALLOWED_PRIVATE_HOSTS=localhost` in `.env` so the worker may call the local receiver.

### Full stack in Docker

```bash
docker compose --profile app up --build
RECEIVER_URL=http://receiver:4000 pnpm demo
```

## Demo

`pnpm demo` registers a source and five endpoints on the demo receiver, then sends an event, a duplicate and a forged event:

| Endpoint        | Receiver behaviour                       | Result                             |
| --------------- | ---------------------------------------- | ---------------------------------- |
| `/ok`           | 200                                      | `SUCCEEDED` after 1 attempt        |
| `/flaky`        | 503 twice, then 200                      | `SUCCEEDED` after 3 attempts       |
| `/rate-limited` | 429 with `Retry-After: 2`, then 200      | `SUCCEEDED` after 2 attempts       |
| `/gone`         | 410                                      | `DEAD` immediately (not retryable) |
| `/slow`         | answers after 15 s, endpoint timeout 2 s | `DEAD` after 4 attempts            |

It then points the `/gone` endpoint to a working URL and replays the dead delivery, which succeeds. Output from an actual run is in [docs/demo-output.txt](docs/demo-output.txt).

## API

All `/v1` routes except ingestion need `Authorization: Bearer $ADMIN_API_KEY`. The full spec is served at `/docs` and `/docs/json`.

| Method  | Path                            | Purpose                                                                                                                 |
| ------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `POST`  | `/v1/sources/:sourceId/events`  | Ingest a signed event (Standard Webhooks headers)                                                                       |
| `POST`  | `/v1/sources`                   | Register a source; the signing secret is returned only once                                                             |
| `POST`  | `/v1/endpoints`                 | Register an endpoint with its event types and retry policy                                                              |
| `PATCH` | `/v1/endpoints/:id`             | Update an endpoint; `enabled: false` dead-letters queued deliveries (replayable); a request already in flight completes |
| `GET`   | `/v1/events/:id`                | Event with its deliveries                                                                                               |
| `POST`  | `/v1/events/:id/replay`         | Replay every dead delivery of an event                                                                                  |
| `GET`   | `/v1/deliveries?status=DEAD`    | Dead-letter queue (cursor pagination)                                                                                   |
| `GET`   | `/v1/deliveries/:id`            | Delivery with full attempt history                                                                                      |
| `POST`  | `/v1/deliveries/:id/replay`     | Replay one delivery with a fresh attempt budget                                                                         |
| `POST`  | `/v1/dead-letters/replay`       | Bulk replay, optionally for one endpoint                                                                                |
| `GET`   | `/health/live`, `/health/ready` | Liveness and readiness (database and Redis)                                                                             |
| `GET`   | `/metrics`                      | Prometheus metrics (the worker serves its own on `:9464`)                                                               |

Sending an event:

```bash
body='{"type":"order.created","data":{"orderId":1042}}'
# Sign "<webhook-id>.<unix-seconds>.<body>" with the source secret, as in scripts/demo.ts
curl -X POST localhost:3000/v1/sources/$SOURCE_ID/events \
  -H 'content-type: application/json' \
  -H "webhook-id: evt_1042" -H "webhook-timestamp: $TS" -H "webhook-signature: v1,$SIG" \
  -d "$body"
```

## Configuration

Every variable is validated at startup, and the process exits with a list of problems if any value is invalid. See [.env.example](.env.example).

| Variable                                       | Default       | Notes                                                   |
| ---------------------------------------------- | ------------- | ------------------------------------------------------- |
| `DATABASE_URL`, `REDIS_URL`                    | —             | Required                                                |
| `ADMIN_API_KEY`                                | —             | Required, at least 32 characters                        |
| `SECRETS_ENCRYPTION_KEYS`                      | —             | Required, `id:base64key[,…]`; first key encrypts        |
| `WORKER_CONCURRENCY`                           | 10            | Concurrent deliveries per worker process                |
| `SIGNATURE_TOLERANCE_SECONDS`                  | 300           | Accepted clock skew for inbound timestamps              |
| `INGEST_RATE_LIMIT_PER_MINUTE`                 | 600           | Per source and client IP, stored in Redis               |
| `RECONCILE_INTERVAL_MS` / `RECONCILE_GRACE_MS` | 30000 / 60000 | How often and how late before a delivery is re-enqueued |
| `OUTBOUND_ALLOW_HTTP`                          | false         | Allow `http://` endpoints (local development only)      |
| `OUTBOUND_ALLOWED_PRIVATE_HOSTS`               | empty         | Hostnames exempt from the private-address check         |

## Testing

```bash
pnpm test               # unit tests, no services needed
pnpm test:integration   # needs `docker compose up -d postgres redis`
pnpm lint && pnpm typecheck
```

Unit tests cover signing (including the Standard Webhooks reference vector), backoff, retry classification and the SSRF guard. Integration tests run against real PostgreSQL and Redis. They cover idempotency under concurrency, signature rejection, fan-out, every retry path, timeouts, unreachable receivers, concurrent processing of the same attempt, replay, reconciliation, ingestion while the queue is down, and a full ingest → BullMQ → retry → delivery flow.

## Security

- Inbound requests are verified against the raw body with a constant-time comparison. Unknown sources and bad signatures get the same response, so source ids cannot be probed.
- Outbound targets are checked twice. URLs are validated statically when an endpoint is registered. Each resolved IP is checked again inside the HTTP agent's DNS lookup, so the address that was checked is the address that is connected to. Redirects are not followed.
- The admin key is compared as a fixed-length digest. Signing secrets are returned only once and redacted from logs.
- Signing secrets are encrypted at rest with AES-256-GCM. Each value is bound to its table and row id, so a value copied to another row does not decrypt. Keys come from `SECRETS_ENCRYPTION_KEYS`, never from the database; see [ADR 0006](docs/decisions/0006-encrypt-signing-secrets-at-rest.md) for rotation.
- The runtime image runs as a non-root user.

See [SECURITY.md](SECURITY.md) for the full threat model and how to report issues.

## Scaling

- The API is stateless and scales horizontally behind a load balancer.
- Workers scale horizontally. The attempt claim keeps concurrent workers from double-sending.
- PostgreSQL is the first bottleneck. The hot paths are indexed (`status, nextAttemptAt` for the reconciler, `endpointId, status` for dead-letter queries). At higher volume, `Event` and `DeliveryAttempt` should be partitioned by time and given a retention policy.
- A slow endpoint takes up worker slots. Per-endpoint concurrency limits or a circuit breaker would isolate it (see limitations).

## Known limitations

- Encryption keys come from an environment variable, not a KMS. Envelope encryption with a KMS-held key-encryption key would keep the key out of the process environment (see ADR 0006).
- One admin API key, with no tenants or roles.
- No per-endpoint concurrency limit or circuit breaker. A persistently slow endpoint consumes worker capacity until its deliveries are dead-lettered.
- No retention job: events and attempts are kept indefinitely.
- Every worker runs the reconciler. This is safe (job ids are deterministic and claims are conditional), but the queries are redundant with many workers.
- Event types are free-form strings. Per-type payload schemas are not enforced.

## Future improvements

- Per-endpoint circuit breaker and concurrency limits
- Secret rotation endpoint with a dual-signing window
- KMS-backed envelope encryption and a retention job
- OpenTelemetry tracing from ingestion through delivery

## License

[MIT](LICENSE)
