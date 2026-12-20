# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through [GitHub security advisories](https://github.com/fahmialdalou/webhook-engine/security/advisories/new), not as public issues. You can expect an initial response within a week.

## Threat model

| Threat                       | Mitigation                                                                                           |
| ---------------------------- | ---------------------------------------------------------------------------------------------------- |
| Forged inbound events        | HMAC-SHA256 over the raw body, constant-time comparison                                              |
| Replay of captured requests  | Signed timestamp with a 5-minute tolerance; duplicate ids are rejected as duplicates                 |
| Probing for valid source ids | Unknown sources and bad signatures return identical `401` responses                                  |
| SSRF through endpoint URLs   | Scheme and literal-IP validation; every resolved address is checked at connection time; no redirects |
| Oversized payloads           | 256 KB ingest body limit; outbound response bodies read up to 1 KB                                   |
| Ingestion floods             | Per-source rate limit in Redis                                                                       |
| Secret leakage in logs       | Authorization and signature headers and secrets are redacted by the logger                           |
| Admin API misuse             | Bearer key compared as a fixed-length digest                                                         |

## Known gaps

- Signing secrets are stored unencrypted in PostgreSQL.
- A single admin key with full access; no roles or audit log.
- The rate limiter fails open when Redis is unavailable.
