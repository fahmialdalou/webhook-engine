# 3. SSRF check at connection time

Status: accepted

## Context

Endpoint URLs are user-supplied. Checking the hostname's IP when the endpoint is registered is not enough: DNS can change afterwards (rebinding), and a resolve-then-fetch check has a window between the two lookups.

## Decision

Two layers:

1. Static validation when an endpoint is registered and before each request: scheme, embedded credentials, literal IP ranges.
2. A custom `lookup` function passed to the undici `Agent`. Every address the connection resolves is checked against a `net.BlockList` of private, loopback, link-local, CGNAT, documentation, multicast and IPv4-mapped ranges. The socket connects only to an address that passed the check.

Redirects are not followed. Local development uses an explicit hostname allowlist instead of a global "disable" switch.

## Consequences

- No time-of-check/time-of-use gap, and no extra dependency (`node:net` `BlockList`).
- If outbound traffic must go through an HTTP proxy, the check has to move to the proxy, because the agent would only see the proxy's address.
