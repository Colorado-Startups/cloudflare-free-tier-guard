# Security

## Report a Vulnerability

| Channel | Use for |
| --- | --- |
| [Report a vulnerability](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/security/advisories/new) (GitHub private advisory) | Any vulnerability in `@colorado-startups/cloudflare-free-tier-guard` |

Do not open a public issue for a security vulnerability. A maintainer will respond privately.

## Controls

| Control | Where |
| --- | --- |
| Fail-closed numeric guards | `evaluateFreeTierCap()` rejects negative, float, `NaN`, `Infinity`, and unsafe integers with `RangeError` |
| Hardened `429` responses | `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, JSON content type, safe `Retry-After` integer validation |
| Immutable free-tier limits | `CLOUDFLARE_FREE_TIER_LIMITS` and `RESEND_FREE_TIER_LIMITS` are deeply frozen |
| Atomic `$0` Workers AI D1 guard (`./workers-ai`, `#4`, `#34`) | Single-statement `ON CONFLICT ... WHERE used + ? <= ? RETURNING`, multi-meter `WITH gate AS MATERIALIZED` batch, conservative UTF-8 byte and numeric token-ID worst-case holds (`#9`), unbounded/non-token payload refusal, zero retries, `@cf/` & non-PRC model allowlist, AI Gateway refusal, and fail-closed Llama Guard 3 + echo grounding checks |
| Resend `950`-contact cap & suppression guard (`./resend`, `#5`, `#35`) | Atomic `950`-contact cap with `60`s expiring leases, capacity preserved on uncertain `delivery` failures and expired leases (`#10`), slotless suppression enforcement unless `allowVerifiedReoptIn` (`#11`), confirmed unsubscribe reconciliation (`#12`), append-only SHA-256 `email_suppressions` ledger, and CRLF-stripped RFC 5322 MIME builder |
| D1 + R2 backup & restore guard (`./backup`, `#6`, `#36`) | Pre-write `9` GB / `100k` Class A guards across blobs, manifests, schema, row pages, and summary (`#27`), true SQLite rowid paging with fail-closed `without-rowid` detection (`#28`), streaming schema/PK/FK consistency verification before publishing `summary.json` (`#29`), Wrangler isolation checks, and SHA-256 scratch-bucket restore drills returning counts and hashes only |
| Hardened edge surface (`./edge`, `#22`) | Streamable HTTP `/mcp` protocol negotiation, bounded body caps, CSRF/Origin checks, security headers, rate limiter, SEP-2127 server card, A2A v1.0 `agent-card.json`, PRC host blocking, SEP-1865 MCP Apps, and HMAC-authenticated hibernating WebSocket `/link` relay |
| Zero secrets & synthetic harness | `wrangler.jsonc` uses `00000000-0000-0000-0000-000000000000` only; `remoteBindings: false` |
| Fork PR isolation | `pull_request` trigger only; no secrets exposed to forks |
| Secret scanning | CI `secret-scan` runs pinned `gitleaks 8.30.1` with SHA-256 verification and `--self-test` |
