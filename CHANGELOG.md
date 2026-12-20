# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org).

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
