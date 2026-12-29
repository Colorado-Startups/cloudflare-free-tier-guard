# Threat Model

## Scope

`@colorado-startups/cloudflare-free-tier-guard` (`CFG-1` through `CFG-5`, `CFG-12`) provides deeply frozen free-tier limit constants, fail-closed integer budget checks, hardened HTTP `429` responses, atomic D1 Workers AI spend caps, a member-lifecycle-independent Resend `950`-contact capacity ledger with remote inventory seeding, D1+R2 backup/restore drills, hardened `/mcp`/A2A/`/link` edge handlers, and a local `workerd` test harness.

## Trust Boundaries & Mitigations

| Threat | Mitigation |
| --- | --- |
| Budget bypass via `NaN`, `Infinity`, negative numbers, floats, or integer overflow | `evaluateFreeTierCap()` enforces `Number.isSafeInteger()` and `>= 0` on inputs and `used + requested`, throwing `RangeError` on any violation |
| Runtime tampering with free-tier caps | `CLOUDFLARE_FREE_TIER_LIMITS` and `RESEND_FREE_TIER_LIMITS` are deeply frozen with `Object.freeze()` |
| Header injection or cached error responses on `429` | `createBudgetExceededResponse()` validates `retryAfterSeconds` as a non-negative safe integer and sets `Cache-Control: no-store` and `X-Content-Type-Options: nosniff` |
| Node-only API leakage breaking `workerd` deploys | `test/unit/limits.test.mjs` statically rejects `node:`, `process.`, and `Buffer.` across `packages/` and `dist/`, and CI executes real `workerd` tests via `@cloudflare/vitest-plugin` |
| Live Cloudflare account access during CI | `vitest.config.ts` sets `remoteBindings: false` and `wrangler.jsonc` uses a synthetic zero-UUID D1 ID |
| Secret leakage into public Git history | CI `secret-scan` runs SHA-256-verified `gitleaks 8.30.1` on every PR and push |
| Silent Resend cap overrun from unseeded remote contacts or deleted member rows | `seedResendInventory()` seeds hash-only `resend_contact_slots` rows via cursor-paginated `listResendContacts()` before admitting writes; `syncResendContactGuarded()` retains hash-only slots after finalization and unsubscribes; `deleteResendMemberContact()` releases capacity only after `deleteResendContactVerified()` confirms deletion |

## Residual Risks

- `seedResendInventory()` relies on a non-segmented global listing (`complete === true`) to safely prune stale slots; segmented or truncated runs deliberately retain existing rows.
- When remote deletion fails or lacks `RESEND_API_KEY`, retained hash-only slots conservatively hold capacity until a subsequent confirmed delete or complete inventory re-seed.
