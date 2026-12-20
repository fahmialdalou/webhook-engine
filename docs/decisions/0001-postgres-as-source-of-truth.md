# 1. PostgreSQL is the source of truth, Redis only schedules

Status: accepted

## Context

Delivery state could live in the queue (BullMQ job state and attempts) or in the database. BullMQ alone is simpler, but job data is not queryable, it is removed once a job completes, and Redis is often run without durable persistence.

## Decision

Events, deliveries and every attempt are stored in PostgreSQL. A BullMQ job only says "run attempt N of delivery X now or later". Delivery retries are scheduled as new jobs, with policy read from the endpoint row.

## Consequences

- The dead-letter queue, delivery history and replay are simple SQL queries.
- Losing Redis loses timing, not data. The reconciler rebuilds the schedule.
- Every attempt costs a few database writes. That is acceptable at the volumes this targets, and it is the first thing to measure if throughput becomes a concern.
- Writing to the database and then enqueueing is not atomic. Instead of a full transactional outbox, the delivery row carries `nextAttemptAt` and the reconciler closes the gap. That gives the same eventual guarantee with less machinery.
