# Changelog

All notable changes to `@colorado-startups/cloudflare-free-tier-guard` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Versioning Policy

- Pre-1.0 (`0.x.y`): minor bumps may introduce breaking changes; patch bumps are backwards-compatible fixes.
- Starting at `1.0.0`: follows [Semantic Versioning 2.0.0](https://semver.org/).
- Git release tags use the form `vX.Y.Z` and must match `package.json` `version`.

## [Unreleased]

## [1.1.0] - 2026-12-30

Backwards-compatible minor release adding opt-in `external-rebuild` derived-table backup support (`#69`), zero-PII MCP telemetry and probe classification (`#70`), and the multi-worker room budget preset and preflight helper (`CFG-13`, `#71`).

| Item | PRs / Issues | Summary |
| --- | --- | --- |
| `#69` | [#71](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/71) | Opt-in `external-rebuild` derived table mode for internal-content FTS5 and companion tracking tables (`./backup`) |
| `#70` | [#70](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/70) | Zero-PII MCP `onTelemetry` hook, `isKnownMcpProbe()`, and coarse `classifyMcpClient()` (`./edge`) |
| `CFG-13` | [#71](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/71) | Multi-worker room (`web` + `mcp` + DO-alarm `backup`) budget preset, preflight helper, and telemetry meters (`./platform`, `./telemetry`) |

### Added

- **Opt-in `external-rebuild` Derived Table Mode (`./backup`, `#69`, [#71](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/71))**: Added `DERIVED_TABLE_MODES`, `DerivedTableMode`, `assertValidDerivedMode()`, `BackupPolicy.derivedMode` (default `"fts5-rebuild"`), `D1Options.derivedMode`, and `TablePlan.externalRebuild`. Opting into `derivedMode: "external-rebuild"` lets `readSchema()`, `runBackup()`, `runDrill()`, and `runRestore()` carry internal-content FTS5 virtual tables and companion tracking tables (including `WITHOUT ROWID` metadata tables) created empty on restore for an external indexer, while keeping default fail-closed validation unchanged (rejects unlisted virtual tables and fails before `createTables` when restoring an `external-rebuild` snapshot without opting in).
- **Multi-Worker Room Budget Preset & Preflight Helper (`./platform`, `./telemetry`, `CFG-13`, [#71](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/71))**: Added deeply frozen `MULTI_WORKER_ROOM_ROLES`, `MULTI_WORKER_ROOM_BUDGET_PRESET`, `evaluateMultiWorkerRoomPreflight()`, and `createMultiWorkerPreflightExceededResponse()` to validate combined Worker script counts, zero-cron compliance (with optional `workers[].existingCronTriggers` subtraction on redeploy), static assets, daily requests, D1/R2/KV/Durable Object headroom, `128` MB DO floor, per-term GB-seconds ceiling, and full-24h UTC recurring DO-alarm backup cadence before deploy, plus `MULTI_WORKER_ROOM_TELEMETRY_METERS` in `./telemetry`.
- **Zero-PII MCP Telemetry Hook & Probe Classifier (`./edge`, [#70](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/70))**: Added `McpTelemetryEvent`, `isKnownMcpProbe()`, `classifyMcpClient()`, and non-blocking `config.onTelemetry` invoked via `ctx.waitUntil` (allow-lists `tools/call` and `prompts/get` `toolName`, sanitizes `resources/read` URIs when `readResource` is set, validates `protocolVersion`, and emits coarse client buckets without raw `User-Agent`).

## [1.0.0] - 2026-12-29

First stable SemVer `2.0.0` release covering all 11 subpath exports (`CFG-1` through `CFG-10`, `CFG-12`, and the `CFG-11` release pipeline, subpath export contract verification, and adoption guide). Existing git tags and GitHub Releases `v0.1.0` (`a533fc6`) and `v0.1.1` (`e0114b8`) remain immutable for existing tarball consumers.

| Milestone | PRs | Summary |
| --- | --- | --- |
| `CFG-6` | [#57](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/57) | Cloudflare Artifacts free-tier guard (`1,000` ops/day, `100` MB / `32` MB caps, ratio weighting, naming guard) |
| `CFG-7` | [#51](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/51), [#56](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/56) | SQLite Durable Object alarm, row, storage, page-headroom, and mandatory `transactionSync` guard |
| `CFG-8` | [#58](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/58) | Standalone hibernating Durable Object WebSocket `/link` relay (`./link`) |
| `CFG-9` | [#59](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/59), [#61](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/61) | Workers KV, D1 row/size, Cron Trigger, and Workflows guards (including independent `requestedInstanceSteps`) |
| `CFG-10` | [#63](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/63) | Unified zero-PII budget snapshot, headroom middleware, `waitUntil` alerts, and authenticated health handler |
| `CFG-11` | [#49](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/49), `v1.0.0` PR | OIDC Trusted Publishing release workflow, barrel-parity & encapsulation `check:pack`, SQL migration matrix, and `v1.0.0` adoption guide |
| `CFG-12` | [#52](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/52), [#60](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/60) | Resend remote-contact inventory seeding, lifecycle-independent capacity ledger, and monotonic `remote_observed_at` guards |

### Added

- **Unified Free-Tier Budget Snapshot, Headroom Middleware, and Operator Alerts (`./telemetry`, `CFG-10`, [#63](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/63))**: Added deeply frozen `TELEMETRY_METER_PRESETS` and `DEFAULT_FREE_TIER_METERS` spanning Workers AI, Workers, D1, KV, Workflows, Durable Objects, Artifacts, R2, and Resend; exact `BigInt` `classifyBudgetSeverity()` and `computeUtilizationPct()` (`80%` warn / `90%` critical / `100%` exhausted without float drift); `getFreeTierBudgetSnapshot()` reading daily and monthly `spend_counters` via chunked single-statement `json_each(?1)` queries with `usedOverride` support (`createResendContactsMeterSpec()`); `createFreeTierGuardMiddleware()` enforcing atomic multi-meter D1 holds, attaching `Cache-Control: no-store`, `RateLimit-*`, `X-Free-Tier-Headroom`, and `Retry-After` headers, failing closed with `503` on guard errors, and dispatching isolated zero-PII `onThreshold` alerts via `ctx.waitUntil` with bounded deduplication; and `createBudgetHealthHandler()` requiring an explicit `authorize` gate, refusing wildcard CORS, allowing only `GET`/`HEAD`, and serving hardened zero-PII JSON.
- **Workers KV, D1, Cron Trigger, and Workflows Free-Tier Guards (`./platform`, `CFG-9`, [#59](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/59))**: Expanded `CLOUDFLARE_FREE_TIER_LIMITS.workers` (`5` Cron Triggers/account, `100` Workers/account, `20,000` Static Assets/version, `90,000` req/day safe cap) and `CLOUDFLARE_FREE_TIER_LIMITS.d1` (`500` MB single-DB, `5` GB account, `10` DBs, `1,000` queries/invocation, `100` bound params/query, `2` MB row/BLOB, `7` days Time Travel) strictly additively; added deeply frozen `CLOUDFLARE_FREE_TIER_LIMITS.kv` (`100k` reads, `1,000` writes, `1` write/s/key, `1,000` deletes, `1,000` lists, `1` GB, `1,000` namespaces, `512` B key, `1,024` B metadata, `25` MiB value) and `CLOUDFLARE_FREE_TIER_LIMITS.workflows` (`3,000` steps/day, `1,024` steps/instance, `100` MB state, `100` concurrent instances, `50` subrequests/instance, `3` days retention); added fail-closed evaluators (`evaluateKvDailyGuard()`, `evaluateD1Guard()`, `evaluateWorkflowGuard()`, `evaluateWorkersAccountGuard()`, `createPlatformBudgetExceededResponse()`) and atomic D1 `spend_counters` helpers (`reserveKvD1DailyOps()`, `getKvD1DailyUsage()`, `reserveWorkflowD1Steps()`, `getWorkflowD1StepsUsed()`).
- **Cloudflare Artifacts Free-Tier Guard (`./artifacts`, `CFG-6`, [#57](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/57))**: Added deeply frozen `CLOUDFLARE_FREE_TIER_LIMITS.artifacts` (`900`/`1,000` ops/day, `1:1` standard, `100:1` read, and `5:1` token ratios, `90`/`100` MB account and `28`/`32` MB repo storage, `64` MiB push, `32` MiB file, `50,000` objects/push, `1` MiB ref updates, `100,000` folder entries, `900`/`1,000` repos, `2,000` req/`10`s rate limit, namespace `2-63` / repo `1-255` length bounds, `60`-`31,536,000`s token TTL), fail-closed evaluators (`breakdownArtifactsBilledOps()`, `calculateArtifactsBilledOps()` with exact integer ceiling, `validateArtifactsIdentifier()`, `evaluateArtifactsBudget()` enforcing hard Free Tier cap ceilings, `createArtifactsBudgetExceededResponse()`), and atomic D1 `spend_counters` daily ops helpers (`reserveArtifactsD1Ops()`, `getArtifactsD1OpsUsed()`).
- **SQLite Durable Object Free-Tier Guard (`./durable-objects`, `CFG-7`, [#51](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/51))**: Added deeply frozen `CLOUDFLARE_FREE_TIER_LIMITS.durableObjects` (`90%` safe caps for `100k` req/day, `13k` GB-s/day at fixed `128` MB, `5M` SQL rows read/day, `100k` SQL rows written/day, `5` GB account / `1` GB per-object Workers Free storage, `100` classes, `900`s max alarm wall time clamped against overrides, `60`s min alarm interval), fail-closed evaluators (`estimateDurableObjectGbSeconds()`, `estimateDurableObjectMilliGbSeconds()`, `evaluateDurableObjectDailyGuard()`, `evaluateDurableObjectStorageGuard()`, `canScheduleAlarm()`, `createDurableObjectBudgetExceededResponse()`), and atomic `spend_counters` reservation helpers for DO `SqlStorage` (`reserveDurableObjectSqlBudget()` with conservative ledger read/write accounting, mandatory `perObjectStorageBytesCap <= 1 GB`, post-write `databaseSize` rollback recheck, and cached pre-write snapshot on denial, `getDurableObjectSqlUsage()`) and D1 (`reserveDurableObjectD1Budget()` with daily-meter-only `DurableObjectD1ReservationInput`).
- **Resend Remote-Contact Inventory Seeding (`./resend`, `CFG-12`, [#52](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/52))**: Added cursor-paginated `listResendContacts()`, `seedResendInventory()`, `deleteResendContactVerified()`, `deleteResendMemberContact()`, and `getResendCapacitySnapshot()` with a member-lifecycle-independent capacity ledger so deleting a member row never releases capacity until remote deletion is confirmed.
- **Standalone Hibernating Durable Object WebSocket `/link` Relay (`./link`, `CFG-8`, [#58](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/58))**: Added deeply frozen `DEFAULT_LINK_LIMITS`, `normalizeLinkLimits()`, `parseLinkFrame()`, `validateLinkClientFrame()`, `filterRelayHeaders()`, `createLinkJsonRpcErrorResponse()`, `HibernatingLinkRelayController`, and `createHibernatingLinkRelay()`. Decouples streaming HTTP-over-WS transport from auth via injected `authorizeRequest`, `verifyLinkUpgrade`, and `verifyLinkHandshake` hooks (or HMAC `appSecret` convenience), enforces `512` KB body caps, per-IP request/upgrade flood caps, bounded concurrent-ask and pending-handshake queues, `ping`/`pong` auto-response keepalives, and integrates directly with `CFG-7` Durable Object free-tier budget guards.
- **`v1.0.0` Adoption Guide & Subpath Contract Checks (`CFG-11`)**: Expanded `tools/check-pack.mjs` to enforce package metadata invariants (`license`, `type`, `publishConfig.access`, semver), `"types"`-before-`"default"` export key ordering, zero `cloudflare:` runtime imports, full `CFG-12` / `#60` `./resend` runtime and type smoke coverage, programmatic barrel parity across all 10 subpaths (allow-listing `./edge` `escapeHtml`), and unexported-path encapsulation (`ERR_PACKAGE_PATH_NOT_EXPORTED`). Hardened `.github/workflows/release.yml` with `package-lock.json` version parity, non-empty `CHANGELOG.md` release-note verification on tags, and `npm publish --dry-run` in `verify`. Expanded `docs/adoption.md` with request-flow Mermaid diagram, SQL migrations matrix, `CFG-12` Resend seeding recipe, consumer `wrangler.jsonc` / TypeScript configs, `0.1.x` -> `1.0.0` upgrade notes, SemVer stability contract, and OIDC Trusted Publishing bootstrap runbook.

### Changed

- Promoted package version from `0.1.2` (never published to npmjs.org) to `1.0.0` across `package.json` and `package-lock.json`, and updated `package.json` `description` to summarize all 11 subpath exports.

### Fixed

- **Workflow `step.sleep` Instance-Step Accounting (`./platform`, `CFG-9`, [#61](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/61))**: Added optional `requestedInstanceSteps?: number | undefined` to `WorkflowGuardInput` in `evaluateWorkflowGuard()` (defaulting to `requestedSteps` when omitted) so operations like `step.sleep` count toward daily billed steps without consuming the per-instance `1,024`-step maximum.
- **Monotonic `seedResendInventory()` Upsert, `remote_observed_at`, & Replacement-Reservation Guards (`./resend`, [#55](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/issues/55), [#60](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/60))**: Separated remote-existence evidence (`remote_observed_at`, upgrade via `RESEND_CONTACT_SLOTS_OBSERVED_ALTER_SQL`) from reservation lease ownership (`status`, `claim_token`, `claim_expires_at`). All `seedResendInventory()` branches now preserve concurrent/active/replacement `'reserving'` leases while advancing `remote_observed_at` and `updated_at` monotonically, and only promote exact observed non-active `'reserving'` versions. On definitive reservation release, `releaseOwnedReservingSlot()` deletes immediately when `remote_observed_at IS NULL` and verifies remote absence via `checkResendContactExists()` (`GET /contacts/:email`) when observed (`2xx` promotes to `'synced'`, `404` releases with `remote_observed_at` guard, uncertain errors retain capacity fail-closed). Counts `slotsInserted`/`slotsUpdated` from actual D1 row changes.
- **Durable Object SQL Ledger Headroom & Mandatory `transactionSync` (`./durable-objects`, [#53](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/issues/53), [#56](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/56))**: `reserveDurableObjectSqlBudget()` now enforces a configurable pre-flight SQLite page headroom bound (`DURABLE_OBJECT_SQL_LEDGER_PAGE_HEADROOM_BYTES = 8_192`, `2 x 4 KiB` pages) before issuing ledger upserts so near-cap denials perform zero billed SQLite writes, and requires `storage.transactionSync` at both compile time and runtime (splitting read-only/DDL helpers onto `DurableObjectSqlOnlyStorageLike`) so post-write `databaseSize` breaches always roll back atomically.

### Security

- Enforced zero `cloudflare:` runtime imports, `"types"`-before-`"default"` export ordering, root-barrel parity, and unexported-path encapsulation in `tools/check-pack.mjs`; enforced `package-lock.json` parity, non-empty `CHANGELOG.md` tag notes, and `npm publish --dry-run` in `.github/workflows/release.yml`.

## [0.1.2] - 2026-12-28

Unpublished staging milestone preparing the initial OIDC Trusted Publishing pipeline (`CFG-11`, [#49](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/49)); superseded by `1.0.0`. Existing git tags and GitHub Releases `v0.1.0` (`a533fc6`) and `v0.1.1` (`e0114b8`) remain immutable for existing tarball consumers.

### Added

- **`tools/check-pack.mjs` (`npm run check:pack`)**: Verifies zero runtime dependencies, exact `package.json` `exports` (`.js` + `.d.ts`) and required root files, zero leaked forbidden paths, clean tarball install without `.npmrc`, zero `node:`/`process.`/`Buffer.` references in packed `dist/packages/**/*.js`, runtime ESM imports across all 6 exports, and strict TypeScript `NodeNext` and `Bundler` resolution (`skipLibCheck: false`). Supports both npm 11 array and npm 12 object `npm pack --json` output.
- **`.github/workflows/release.yml`**: Tag-triggered (`v*`) and `workflow_dispatch` release pipeline with pinned action SHAs, gitleaks `8.30.1` SHA-256-checked secret scan, full `check:dashes`/`typecheck`/`build`/`test:unit`/`test:worker`/`check:pack`/`npm audit` verification, OIDC Trusted Publishing (`id-token: write`, `--provenance`, zero stored npm tokens, no `setup-node` `registry-url` placeholder), and idempotent GitHub Release creation from `CHANGELOG.md`.
- **`docs/adoption.md`**: Copy-paste Worker integration guide covering install, subpath table, Workers AI + D1 Neuron caps, Resend `950`-contact cap and suppression, D1 + R2 backup and SHA-256 drill, and hardened `/mcp`, server-card, and agent-card handlers.
- **`CHANGELOG.md`**: Keep a Changelog history and SemVer versioning policy.
- **`package.json` & `.github/workflows/ci.yml`**: Added `publishConfig.access = "public"`, `homepage`, `bugs`, `CHANGELOG.md` in `files`, and `check:pack` script; wired `tools/**`, `CHANGELOG.md`, and `npm run check:pack` into CI.

## [0.1.1] - 2026-12-27

### Fixed

- Restored the Web-Standard `Uint8Array.prototype.toBase64()` fast-path in `bytesToBase64()` (with chunked `btoa` fallback, zero `node:*`/`Buffer`/`process` usage) so 1 MiB audio transcription stays well under the `10` ms Cloudflare Workers Free Tier CPU limit ([#48](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/48)).

## [0.1.0] - 2026-12-27

Initial GitHub Release covering `CFG-1` through `CFG-5` and hardening passes (`#34`-`#47`).

| Milestone | PRs | Summary |
| --- | --- | --- |
| `CFG-1` | [#1](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/1), [#38](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/38), [#46](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/46), [#2](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/2) | Bootstrap repo, deeply frozen limits, fail-closed `evaluateFreeTierCap()`, `workerd` CI harness, trusted base-branch secret-scan, tracked-file `check-dashes`, dev-dep bumps |
| `CFG-2` | [#4](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/4), [#34](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/34), [#39](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/39), [#43](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/43) | Atomic D1 `spend_counters` Neuron caps, `reserveD1BudgetAll()`, SSE `tapSseUsage()`, image/speech metering, opt-in `allowGateway`, refusal release, zero-retry AI client, Llama Guard 3 verifier |
| `CFG-3` | [#5](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/5), [#35](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/35), [#40](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/40), [#44](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/44) | Resend `950`-contact cap, `60`s lease guard, standalone slot-only mode, Unicode `email_normalized` matching, append-only SHA-256 `email_suppressions`, RFC 5322 MIME builder |
| `CFG-4` | [#6](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/6), [#36](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/36), [#41](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/41), [#45](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/45) | Configurable D1 + R2 backup Workflow, `9` GB / `100k` Class A pre-write guards, true SQLite rowid paging, SCC cyclic FK staging, FTS5 rebuild, `sqlite_sequence` verification, zero-egress SHA-256 drills |
| `CFG-5` | [#22](https://github.com/Colorado-Startups/cloudflare-free-tier-guard/pull/22) | Hardened Streamable HTTP `/mcp`, SEP-2127 server card, A2A v1.0 `agent-card.json`, SEP-1865 MCP Apps, and hibernating WebSocket `/link` relay |

### Added

- **Core (`./core`)**: `CLOUDFLARE_FREE_TIER_LIMITS`, `RESEND_FREE_TIER_LIMITS`, `evaluateFreeTierCap()`, `createBudgetExceededResponse()`, and `checkWorkerdRuntimeCompatibility()`.
- **Workers AI (`./workers-ai`)**: Atomic D1 spend reservations (`reserveD1Budget()`, `reserveD1BudgetAll()`, `adjustD1Budget()`), `createMeteredWorkersAiBinding()`, `createWorkersAiClient()`, `tapSseUsage()`, non-PRC model catalog, `parseLlamaGuardVerdict()`, and `checkGrounding()`.
- **Resend (`./resend`)**: `syncResendContactGuarded()`, `syncSlotResendContactGuarded()`, `reconcilePendingResendPreferences()`, `backfillMemberNormalizedEmails()`, `recordEmailSuppression()`, SQL migrations, and `buildRawPlainTextEmail()`.
- **Backup (`./backup`)**: `runBackup()`, `runDrill()`, `runRestore()`, `pruneRuns()`, `backupConfigProblems()`, `createBackupWorkflowStepAdapter()`, `verifyBackupConsistency()`, and `sqlite_sequence` helpers.
- **Edge (`./edge`)**: `createMcpWorkerHandler()`, `createServerCardHandler()`, `createAgentCardHandler()`, `buildMcpAppCardHtml()`, `HibernatingLinkRelay`, security headers, CSRF/body/rate gates, and PRC host blocking.

### Security

- Trusted base-branch `secret-scan` extraction on PRs (`#38`), fail-closed conservative Neuron worst-case bounds and unbilled-refusal release (`#34`, `#39`, `#43`), capacity preservation on uncertain Resend failures and strict MIME/RFC 2047 validation (`#35`, `#40`, `#44`), and pre-write R2 budget enforcement with streaming PK/FK/sequence verification (`#36`, `#41`, `#45`).
