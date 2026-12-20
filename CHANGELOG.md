# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org).

## [Unreleased]

### Security

- Signing secrets are encrypted at rest with AES-256-GCM, bound to their table and row. Keys come from the new required `SECRETS_ENCRYPTION_KEYS` setting, which supports rotation.
- `pnpm secrets:reencrypt` encrypts existing plaintext secrets and moves secrets to the current key; plaintext values remain readable until it has run.

## [0.1.1] - 2026-12-20

### Fixed

- Release the delivery lease when an attempt fails unexpectedly after claiming it; a job that finds the lease held now fails and is retried instead of completing unprocessed
- Replaying a delivery dead-lettered because its endpoint was disabled now delivers (the disabled outcome is recorded as a consumed attempt, so the replay gets a new job id)
- The reconciler removes completed as well as failed jobs for the same attempt before re-adding, since BullMQ ignores adds for existing job ids
- Ingest rate limit is keyed by source and client IP, so unsigned traffic cannot exhaust a provider's quota
- Shutdown timeout (default 40 s) exceeds the longest endpoint timeout; Compose grace period raised to 45 s; shutdown waits for an in-flight reconcile pass

## [0.1.0] - 2026-12-20

### Added

- Signed webhook ingestion (Standard Webhooks) with timestamp tolerance and envelope validation
- Idempotent event storage per source and webhook id
- Fan-out to endpoints by event type
- Asynchronous delivery through BullMQ with per-endpoint retry policy, full-jitter backoff and `Retry-After` support
- Dead-letter queue, delivery history and replay (single, per event, bulk)
- Reconciler that re-enqueues deliveries missing from the queue
- SSRF protection at connection time
- Admin API with OpenAPI documentation
- Per-source rate limiting, health checks, Prometheus metrics, structured logging, graceful shutdown
- Docker image, Docker Compose stack and a demo receiver with failure scenarios
