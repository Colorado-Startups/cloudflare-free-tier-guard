# Threat Model

## Scope

`@colorado-startups/cloudflare-free-tier-guard` (`CFG-1`) provides deeply frozen free-tier limit constants, fail-closed integer budget checks, hardened HTTP `429` responses, and a local `workerd` test harness.

## Trust Boundaries & Mitigations

| Threat | Mitigation |
| --- | --- |
| Budget bypass via `NaN`, `Infinity`, negative numbers, floats, or integer overflow | `evaluateFreeTierCap()` enforces `Number.isSafeInteger()` and `>= 0` on inputs and `used + requested`, throwing `RangeError` on any violation |
| Runtime tampering with free-tier caps | `CLOUDFLARE_FREE_TIER_LIMITS` and `RESEND_FREE_TIER_LIMITS` are deeply frozen with `Object.freeze()` |
| Header injection or cached error responses on `429` | `createBudgetExceededResponse()` validates `retryAfterSeconds` as a non-negative safe integer and sets `Cache-Control: no-store` and `X-Content-Type-Options: nosniff` |
| Node-only API leakage breaking `workerd` deploys | `test/unit/limits.test.mjs` statically rejects `node:`, `process.`, and `Buffer.` across `packages/` and `dist/`, and CI executes real `workerd` tests via `@cloudflare/vitest-plugin` |
| Live Cloudflare account access during CI | `vitest.config.ts` sets `remoteBindings: false` and `wrangler.jsonc` uses a synthetic zero-UUID D1 ID |
| Secret leakage into public Git history | CI `secret-scan` runs SHA-256-verified `gitleaks 8.30.1` on every PR and push |

## Residual Risks

- `CFG-1` evaluates caller-supplied counters only; atomic D1 reservation and zero-retry `env.AI` enforcement arrive in `CFG-2`.
- Resend contact cap enforcement and SHA-256 suppression storage arrive in `CFG-3`.
- Cross-region D1+R2 backup and restore drills arrive in `CFG-4`.
- Hardened `/mcp`, A2A, and `/link` WebSocket routing arrive in `CFG-5`.
