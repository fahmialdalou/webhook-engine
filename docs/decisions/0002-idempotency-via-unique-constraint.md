# 2. Idempotency through a database unique constraint

Status: accepted

## Context

Providers retry. The same `webhook-id` can arrive twice, sometimes at the same moment from two provider workers. A "check if it exists, then insert" in application code has a race window. A Redis `SET NX` key adds a second store that can disagree with the database.

## Decision

`Event (sourceId, externalId)` is unique. Ingestion inserts inside a transaction, and a unique violation (`P2002`) is treated as "duplicate, return the original".

## Consequences

- Correct under any concurrency without locks; covered by a test that sends 20 identical requests in parallel.
- The duplicate path costs a failed insert and a read. That is cheap and rare.
- The idempotency window is unlimited for as long as events are retained. A retention job would have to keep ids longer than the providers' retry horizon.
