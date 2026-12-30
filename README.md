# cloudflare-free-tier-guard

Zero-dollar (`$0`) Cloudflare Free Tier guardrails for startups (`Apache-2.0`): strict fail-closed budget caps, zero-dependency `workerd` compatibility harness, atomic Workers AI Neuron caps, Resend `950`-contact lease guards, D1+R2 backup/restore drills, and hardened MCP/A2A edge routing.

```mermaid
flowchart LR
  REQ["Incoming Request"] --> CAP["Fail-Closed Budget Guard<br/>evaluateFreeTierCap()"]
  CAP -->|"projected <= cap"| OK["Proceed inside $0 tier"]
  CAP -->|"projected > cap"| STOP["HTTP 429 JSON<br/>no-store, nosniff, Retry-After"]
```

## Free-Tier Guardrails Targeted

| Resource | Free-Tier Limit | Safety Cap / Rule | Module |
| --- | --- | --- | --- |
| Workers AI | `10,000` Neurons / day (`00:00` UTC reset) | Atomic D1 reservation, zero retries, HTTP `429` | `CFG-2` |
| Workers | `100,000` req/day, `10` ms CPU, `5` Cron Triggers/account, `100` Workers/account, `20,000` Static Assets/version | Zero runtime dependencies, `90%` safe caps (`4` Crons, `90` Workers, `18,000` assets) | `CFG-1`, `CFG-9` |
| D1 Database | `5` GB account / `500` MB single-DB, `10` DBs, `5M` reads/day, `100k` writes/day, `1,000` queries/invocation, `100` params/query, `2` MB row | `90%` safe caps (`450` MB DB, `4.5` GB account, `9` DBs), atomic guards, paginated dumps | `CFG-2`, `CFG-4`, `CFG-9` |
| Workers KV | `100k` reads/day, `1,000` writes/day (`1`/s/key), `1,000` deletes/day, `1,000` lists/day, `1` GB, `1,000` namespaces, `512` B key, `25` MiB value | `90%` safe caps (`900` writes/deletes/lists, `900` MB), `1`s hot-key `Retry-After`, atomic D1 ops ledger | `CFG-9` |
| Workflows | `3,000` steps/day, `1,024` steps/instance, `100` MB state, `100` concurrent instances, `50` subrequests/instance, `3` days retention | `90%` safe caps (`2,700` steps/day, `920`/instance, `90` MB, `90` concurrent, `45` subrequests), atomic D1 step ledger | `CFG-9` |
| R2 Storage | `10` GB storage, `1M` Class A / month | `9` GB safe cap, `100k` Class A safe cap, SHA-256 restore drill | `CFG-4` |
| Resend Contacts | `1,000` contacts max | `950` safe cap, `60`s expiring leases, SHA-256 suppression ledger | `CFG-3` |
| Durable Objects (SQLite) | `100k` req/day, `13k` GB-s/day, `5M` reads/day, `100k` writes/day, `5` GB, `100` classes | `90%` safe caps, `15`-min alarm ceiling, `60`s min interval, atomic `spend_counters` | `CFG-7` |
| Cloudflare Artifacts | `1,000` ops/day, `100` MB account / `32` MB repo, `64` MiB push, `32` MiB file, `50,000` objects, `1,000` repos | `900` ops/day safe cap, `90` MB / `28` MB storage caps, `100:1` read / `5:1` token ceil weighting, naming guard | `CFG-6` |
| MCP / A2A / `/link` | Edge protocol surface | Protocol negotiation, body caps, CSRF, standalone hibernating WS relay | `CFG-5`, `CFG-8` |

## What Ships Now (`v1.1.0`: `CFG-1` through `CFG-13`)

| Export / File | Purpose |
| --- | --- |
| `CLOUDFLARE_FREE_TIER_LIMITS` | Deeply frozen Workers AI, Workers, D1, KV, Workflows, R2, Durable Objects, and Artifacts free-tier constants and safe caps |
| `RESEND_FREE_TIER_LIMITS` | Deeply frozen `950`-contact cap, `60`s lease, and send limits |
| `evaluateFreeTierCap({ used, requested, cap })` | Fail-closed safe-integer budget evaluator returning `{ allowed, remaining, status: 200 \| 429 }` |
| `createBudgetExceededResponse(resource, options?)` | Hardened HTTP `429` JSON response (`Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, optional `Retry-After`) |
| `checkWorkerdRuntimeCompatibility()` | Verifies Web Standard globals (`crypto.subtle`, `Headers`, `Request`, `Response`, `URL`) |
| `reserveD1Budget()`, `reserveD1BudgetAll()`, `adjustD1Budget()` | Single-statement atomic D1 spend reservations, single-statement `json_each(?1)` multi-meter atomic upserts (`MAX_D1_BUDGET_RESERVATION_METERS = 100`, zero leaked rows on rejection), and non-negative settlement (`./workers-ai`) |
| `tapSseUsage()` | Zero-copy SSE stream wrapper capturing native Workers AI `"response"` / `"content"` / `"reasoning_content"` chunks and settling `usage` frames (including JSON frames containing literal `[DONE]`) on end or cancel with immediate upstream abort (`./workers-ai`) |
| `createMeteredWorkersAiBinding()` | Wraps `env.AI` with pre-flight D1 Neuron holds (`measureInputTokens` UTF-8 bytes + token-ID arrays, FLUX.2 Klein 4B megapixels, Whisper Large v3 Turbo bytes/duration), verified catalog rates, `@cf/` & non-PRC model enforcement, gateway refusal by default (forwarding validated `gateway` + `signal` only when `allowGateway: true`), unbounded-payload rejection, unbilled-refusal release (`5016`/`3042`/`3006`), and pre-call/post-reservation abort guards (`./workers-ai`) |
| `createWorkersAiClient()` | Zero-retry typed client (`runText`, `runJson`, `embed`, `generateImage`, `transcribe`, `listModels`) with optional D1 budget (`./workers-ai`) |
| `parseLlamaGuardVerdict()`, `checkGrounding()` | Fail-closed Llama Guard 3 safety verifier and deterministic grounding/echo checker (`./workers-ai`) |
| `syncResendContactGuarded()`, `syncSlotResendContactGuarded()`, `reconcilePendingResendPreferences()`, `backfillMemberNormalizedEmails()`, `seedResendInventory()`, `deleteResendMemberContact()`, `getResendCapacitySnapshot()`, `listResendContacts()`, `deleteResendContactVerified()`, `recordEmailSuppression()`, `buildRawPlainTextEmail()` | Lease-guarded `950`-contact D1 sync (retaining capacity on uncertain timeouts, expired leases, and member deletions), standalone slot-only mode (`slotMode: "auto" \| "standalone" \| "shared"`) when only `RESEND_GUARD_MIGRATION_SQL` is applied, remote-contact inventory seeding (`seedResendInventory`), verified delete gating (`deleteResendContactVerified`), Unicode-normalized `email_normalized` matching with invalidation trigger and cursor-paginated / bounded inline backfill (`RESEND_MEMBER_EMAIL_NORMALIZED_ALTER_SQL`), deterministic Unicode collision precedence, slotless suppression enforcement, confirmed unsubscribe reconciliation, append-only SHA-256 suppression ledger, SQL migrations, and zero-dep RFC 5322 MIME builder with strict addr-spec and non-empty RFC 2047 validation (`./resend`) |
| `runBackup()`, `runDrill()`, `runRestore()`, `pruneRuns()`, `backupConfigProblems()`, `createBackupWorkflowStepAdapter()`, `verifyBackupConsistency()`, `readSequences()`, `restoreSequences()`, `diffSequences()`, `assertValidDerivedMode()` | Configurable D1 + R2 Cloudflare Workflow backup engine (pre-write `9` GB / `100k` Class A guards across blobs, manifests, schema, row pages, and summary), true SQLite rowid paging, pre-load standalone unique indexes, atomic SCC staging for self-referencing/cyclic FKs, external-content FTS5 `'rebuild'`/`'integrity-check'`, opt-in `derivedMode: "external-rebuild"` for internal-content FTS5 and companion tracking tables (`#69`), `sqlite_sequence` high-water mark capture/restore/drill verification (`mismatchedSequences`), streaming PK/FK/sequence snapshot consistency checks, immutable object copying, and zero-egress SHA-256 scratch-bucket restore drills returning counts and hashes only (`./backup`) |
| `evaluateDurableObjectDailyGuard()`, `evaluateDurableObjectStorageGuard()`, `canScheduleAlarm()`, `reserveDurableObjectSqlBudget()`, `reserveDurableObjectD1Budget()` | Fail-closed SQLite Durable Object daily (`90%` safe caps for requests, `128` MB GB-s, SQL rows read/written), storage (`4.5` GB / `90` classes), alarm cadence (`15`-min wall time, `60`s anti-storm), and atomic `spend_counters` guards (`./durable-objects`) |
| `calculateArtifactsBilledOps()`, `breakdownArtifactsBilledOps()`, `validateArtifactsIdentifier()`, `evaluateArtifactsBudget()`, `createArtifactsBudgetExceededResponse()`, `reserveArtifactsD1Ops()`, `getArtifactsD1OpsUsed()` | Fail-closed Cloudflare Artifacts free-tier guards (`900`/`1,000` ops/day with `1:1` standard, `100:1` read, and `5:1` token ceil weighting, `90`/`100` MB account and `28`/`32` MB repo caps, `64` MiB push, `32` MiB file, `50,000` objects, `1` MiB ref updates, `100,000` folder entries, `900`/`1,000` repos, namespace `2-63` and repo `1-255` naming rules, and atomic D1 `spend_counters` daily ops reservation) (`./artifacts`) |
| `DEFAULT_LINK_LIMITS`, `createHibernatingLinkRelay()`, `HibernatingLinkRelayController`, `parseLinkFrame()`, `validateLinkClientFrame()`, `filterRelayHeaders()`, `createLinkJsonRpcErrorResponse()` | Standalone transport-only hibernating Durable Object WebSocket `/link` relay with injected auth hooks, `512` KB body cap, bounded queues, per-IP flood caps, `ping`/`pong` keepalive, and `CFG-7` budget integration (`./link`) |
| `evaluateKvDailyGuard()`, `evaluateD1Guard()`, `evaluateWorkflowGuard()`, `evaluateWorkersAccountGuard()`, `createPlatformBudgetExceededResponse()`, `reserveKvD1DailyOps()`, `getKvD1DailyUsage()`, `reserveWorkflowD1Steps()`, `getWorkflowD1StepsUsed()`, `MULTI_WORKER_ROOM_BUDGET_PRESET`, `evaluateMultiWorkerRoomPreflight()`, `createMultiWorkerPreflightExceededResponse()` | Fail-closed Workers KV, D1 (`500` MB single-DB / `5` GB account / `10` DBs / queries / params / row size), Workflows (`3,000` steps/day / `1,024` per instance / `100` MB / `100` concurrent / `50` subrequests), Workers account (`5` Cron Triggers/account, `100` Workers, `20,000` Static Assets), and multi-worker room (`web` + `mcp` + DO-alarm `backup`) preflight guards with atomic D1 `spend_counters` reservations (`./platform`) |
| `getFreeTierBudgetSnapshot()`, `createFreeTierGuardMiddleware()`, `createBudgetHealthHandler()`, `DEFAULT_FREE_TIER_METERS`, `MULTI_WORKER_ROOM_TELEMETRY_METERS`, `TELEMETRY_METER_PRESETS`, `createResendContactsMeterSpec()`, `classifyBudgetSeverity()`, `formatHeadroomHeader()` | Zero-PII unified `spend_counters` snapshot across daily/monthly meters (`80%` warn / `90%` critical / `100%` exhausted), single-statement atomic Worker fetch middleware with `RateLimit-*` / `X-Free-Tier-Headroom` / `Retry-After` headers and non-blocking `waitUntil` alerts, and authenticated `GET`/`HEAD` operator budget health endpoint (`./telemetry`) |
| `createMcpWorkerHandler()`, `isKnownMcpProbe()`, `classifyMcpClient()`, `createServerCardHandler()`, `createAgentCardHandler()`, `buildMcpAppCardHtml()`, `HibernatingLinkRelay` | Hardened Streamable HTTP `/mcp` with zero-PII `onTelemetry` hook and probe classifier (`#70`), SEP-2127 server card, A2A v1.0 `agent-card.json`, SEP-1865 MCP Apps, and hibernating WebSocket `/link` relay without OAuth/token issuance (`./edge`) |
| `vitest.config.ts` & `wrangler.jsonc` | Zero-secret local `workerd` test harness with synthetic D1 (`DB`) and R2 (`BACKUP_BUCKET`) bindings |

## Resend Marketing vs Transactional Separation

- **Marketing / newsletter / community contact syncs** MUST go through `syncResendContactGuarded()` or `syncSlotResendContactGuarded()` so every write honors the `950`-contact `$0` cap, `60`s expiring leases, and append-only SHA-256 `email_suppressions` ledger.
- **User-requested transactional auth emails** (verification links, magic sign-in, password resets) are sent directly via `sendResendEmail()` or `sendPlainTextEmail()` WITHOUT reserving a Resend contact slot or adding the address to any marketing list.

## Quickstart

```bash
npm install @colorado-startups/cloudflare-free-tier-guard
```

```ts
import {
  CLOUDFLARE_FREE_TIER_LIMITS,
  createBudgetExceededResponse,
  evaluateFreeTierCap,
} from "@colorado-startups/cloudflare-free-tier-guard";

const check = evaluateFreeTierCap({
  used: 9_900,
  requested: 150,
  cap: CLOUDFLARE_FREE_TIER_LIMITS.workersAi.neuronsPerDay,
});

if (!check.allowed) {
  return createBudgetExceededResponse("workers_ai_neurons", {
    retryAfterSeconds: 60,
  });
}
```

See [`docs/adoption.md`](docs/adoption.md) for the `v1.0.0` adoption guide covering all 11 subpath exports, SQL migrations matrix, `wrangler.jsonc` / TypeScript setup, and OIDC Trusted Publishing runbook, and [`CHANGELOG.md`](CHANGELOG.md) for release notes.

## Roadmap ([Board #57](https://github.com/orgs/Colorado-Startups/projects/57))

| Card | Milestone | Status |
| --- | --- | --- |
| `CFG-1` | Bootstrap repo, SEO/AEO docs, core budget guards, and zero-dep `workerd` CI harness | Done ([#1](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/1), [#38](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/38), [#46](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/46), [#2](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/2)) |
| `CFG-2` | Atomic D1 `$0` Workers AI spend cap, SSE usage settlement, and zero-retry `env.AI` client | Done ([#4](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/4), [#34](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/34), [#39](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/39), [#43](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/43)) |
| `CFG-3` | Resend `950`-contact cap, `60`s lease guard, and append-only SHA-256 suppression engine | Done ([#5](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/5), [#35](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/35), [#40](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/40), [#44](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/44)) |
| `CFG-4` | Cross-region D1 + R2 backup Workflow and SHA-256 scratch-bucket restore drills | Done ([#6](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/6), [#36](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/36), [#41](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/41), [#45](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/45)) |
| `CFG-5` | Hardened `/mcp`, A2A `agent-card.json`, SEP-1865 MCP Apps, and hibernating `/link` WS relay | Done ([#22](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/22)) |
| `CFG-6` | Cloudflare Artifacts free-tier guard (`1,000` ops/day, `100` MB / `32` MB caps) | Done ([#57](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/57)) |
| `CFG-7` | SQLite Durable Object alarm, row, and storage free-tier guard | Done ([#51](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/51), [#56](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/56)) |
| `CFG-8` | Extract hibernating Durable Object WebSocket `/link` relay (`./link`) | Done ([#58](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/58)) |
| `CFG-9` | Workers KV, D1 row/size, Cron Trigger, and Workflows free-tier guards | Done ([#59](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/59), [#61](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/61)) |
| `CFG-10` | Unified free-tier budget snapshot, headroom middleware, and operator alerts | Done ([#63](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/63)) |
| `CFG-11` | Package release pipeline, subpath export contract verification, and `v1.0.0` adoption guide | Done ([#49](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/49), [#65](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/65), [`v1.0.0`](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/releases/tag/v1.0.0) published on [npmjs.org](https://www.npmjs.com/package/@colorado-startups/cloudflare-free-tier-guard) with OIDC provenance) |
| `CFG-12` | Resend remote-contact inventory seeding and member-lifecycle-independent capacity ledger | Done ([#52](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/52), [#60](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/60)) |
| `CFG-13` | Multi-worker room (`web` + `mcp` + DO-alarm `backup`) budget preset and free-tier preflight helper (plus `#69` `external-rebuild` backup mode) | Done ([#71](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/71), closes [#69](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/issues/69); [#73](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/73), [`v1.1.0`](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/releases/tag/v1.1.0) published on [npmjs.org](https://www.npmjs.com/package/@colorado-startups/cloudflare-free-tier-guard/v/1.1.0) with OIDC provenance) |

## Local Checks

```bash
npm run check:dashes
npm run typecheck
npm run build
npm run test:unit
npm run test:worker
npm run check:pack
```

## Security & License

- Apache-2.0 (`LICENSE`).
- Zero runtime dependencies, zero brand assets, zero secrets in Git.
- See [`SECURITY.md`](SECURITY.md) and [`THREAT-MODEL.md`](THREAT-MODEL.md).
