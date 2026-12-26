# Threat Model

## Scope

`@colorado-startups/cloudflare-free-tier-guard` (`CFG-1` through `CFG-5`) provides deeply frozen free-tier limit constants, fail-closed integer budget checks, hardened HTTP `429` responses, atomic D1 Workers AI Neuron caps (`./workers-ai`), lease-guarded Resend contact sync and SHA-256 suppression (`./resend`), D1+R2 backup and SHA-256 restore drills (`./backup`), hardened `/mcp`/A2A/`/link` edge handlers (`./edge`), and a local `workerd` test harness.

## Trust Boundaries & Mitigations

| Threat | Mitigation |
| --- | --- |
| Budget bypass via `NaN`, `Infinity`, negative numbers, floats, or integer overflow | `evaluateFreeTierCap()` enforces `Number.isSafeInteger()` and `>= 0` on inputs and `used + requested`, throwing `RangeError` on any violation |
| Runtime tampering with free-tier caps | `CLOUDFLARE_FREE_TIER_LIMITS` and `RESEND_FREE_TIER_LIMITS` are deeply frozen with `Object.freeze()` |
| Header injection or cached error responses on `429` | `createBudgetExceededResponse()` validates `retryAfterSeconds` as a non-negative safe integer and sets `Cache-Control: no-store` and `X-Content-Type-Options: nosniff` |
| Node-only API leakage breaking `workerd` deploys | `test/unit/limits.test.mjs` statically rejects `node:`, `process.`, and `Buffer.` across `packages/` and `dist/`, and CI executes real `workerd` tests via `@cloudflare/vitest-plugin` |
| Live Cloudflare account access during CI | `vitest.config.ts` sets `remoteBindings: false` and `wrangler.jsonc` uses a synthetic zero-UUID D1 ID |
| Secret leakage into public Git history | CI `secret-scan` runs SHA-256-verified `gitleaks 8.30.1` on every PR and push |
| Workers AI daily cap overshoot, token-dense prompts, or unbounded payloads (`./workers-ai`) | `reserveD1Budget()` enforces single-statement atomic reservations; `measureInputTokens()` uses UTF-8 byte length (1 token/byte worst case), counts `number[]`/`number[][]` token-ID arrays directly, and rejects unbounded/non-token payloads as `ModelRefusedError` before `ai.run()` (`#9`); `createWorkersAiClient()` enforces zero retries, `@cf/` non-PRC allowlist, AI Gateway refusal, and fail-closed Llama Guard 3 + grounding checks |
| Resend contact cap overshoot or suppression bypass (`./resend`) | `syncResendContactGuarded()` and `syncSlotResendContactGuarded()` retain reserved capacity on uncertain `delivery` failures and expired leases (`#10`), enforce `resend_sync_status != 'suppressed'` and `email_suppressions` predicates on slotless members (`#11`), keep `email_suppressions` SHA-256-only and append-only, and retry remote `PATCH` unsubscribes via `reconcilePendingResendPreferences()` before marking `'suppressed'` (`#12`) |
| Unbounded backup writes, skipped rows, or unrestorable D1 snapshots (`./backup`) | `runBackup()` charges UTF-8 bytes and `1` Class A write before every R2 `put` including manifests (pre-upload `estManifestBytes`), schema, row pages, and summary (`#27`); `readSchema()`/`dumpTable()`/`restoreRows()` use a verified unshadowed SQLite rowid alias with strictly increasing checks (`#28`); `verifyBackupConsistency()` streams schema, PK uniqueness, and FK checks before publishing `summary.json` (`#29`) |
| Edge protocol abuse, CSRF, oversized bodies, or unauthorized `/link` WS frames (`./edge`) | `createMcpWorkerHandler()` and `HibernatingLinkRelay` enforce bounded bodies, Origin/CSRF checks, timing-safe comparison, security headers, rate limiting, PRC host blocking, and HMAC nonce auth without issuing OAuth tokens |

## Residual Risks

- Open `P1` hardening issues remain tracked in GitHub Issues: CI/security (`#18`), `workers-ai` (`#13`-`#16`), `resend` (`#17`), and `backup` (`#30`-`#32`).
- Remaining roadmap cards (`CFG-6` through `CFG-12`) on Board #57 cover Artifacts, Durable Objects, standalone `./link` extraction, KV/D1/Cron/Workflows guards, unified headroom alerts, release packaging, and Resend remote-contact inventory seeding.
- Persisting verified re-opt-in intent across reconciliation retries and evaluating backup FK checks under SQLite column affinity/collation remain open follow-ups from PRs `#35` and `#36`.
