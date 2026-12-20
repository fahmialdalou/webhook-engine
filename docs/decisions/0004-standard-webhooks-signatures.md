# 4. Standard Webhooks signing scheme

Status: accepted

## Context

Every provider signs webhooks differently. A custom scheme would work, but receivers would need custom code to verify it.

## Decision

Use the [Standard Webhooks](https://www.standardwebhooks.com) scheme for inbound and outbound requests: `webhook-id`, `webhook-timestamp` and `webhook-signature: v1,<base64 HMAC-SHA256 of "id.timestamp.body">`. Several space-separated signatures are accepted to support secret rotation.

## Consequences

- Receivers can verify outbound requests with existing Standard Webhooks libraries. The implementation is checked against the specification's reference test vector.
- The timestamp is part of the signed content, which bounds replay attacks to the tolerance window.
- The outbound `webhook-id` is the internal event id. It stays the same across retries and replays, so receivers can deduplicate on it.
