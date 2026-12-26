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
| Atomic `$0` Workers AI D1 guard (`./workers-ai`) | Single-statement `ON CONFLICT ... WHERE used + ? <= ? RETURNING`, multi-meter `WITH gate AS MATERIALIZED` batch, zero retries, `@cf/` & non-PRC model allowlist, AI Gateway refusal, and fail-closed Llama Guard 3 + echo grounding checks |
| Zero secrets & synthetic harness | `wrangler.jsonc` uses `00000000-0000-0000-0000-000000000000` only; `remoteBindings: false` |
| Fork PR isolation | `pull_request` trigger only; no secrets exposed to forks |
| Secret scanning | CI `secret-scan` runs pinned `gitleaks 8.30.1` with SHA-256 verification and `--self-test` |
