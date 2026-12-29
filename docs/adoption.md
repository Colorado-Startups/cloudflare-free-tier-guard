# Adoption Guide

Copy-paste recipes for consuming `@colorado-startups/cloudflare-free-tier-guard` inside Cloudflare Workers (`workerd`) with zero runtime dependencies.

## Install

```bash
npm install @colorado-startups/cloudflare-free-tier-guard
```

## Subpath Exports

| Subpath | Purpose |
| --- | --- |
| `@colorado-startups/cloudflare-free-tier-guard` | Barrel re-exporting all modules |
| `@colorado-startups/cloudflare-free-tier-guard/core` | Frozen limits, `evaluateFreeTierCap()`, `createBudgetExceededResponse()`, runtime check |
| `@colorado-startups/cloudflare-free-tier-guard/workers-ai` | Atomic D1 `spend_counters` Neuron cap, metered `env.AI`, SSE usage tap, zero-retry client, safety guards |
| `@colorado-startups/cloudflare-free-tier-guard/resend` | Lease-guarded `950`-contact D1 sync, append-only SHA-256 suppressions, RFC 5322 MIME builder |
| `@colorado-startups/cloudflare-free-tier-guard/backup` | Configurable D1 + R2 backup Workflow, pre-write R2 caps, SHA-256 scratch restore drills |
| `@colorado-startups/cloudflare-free-tier-guard/durable-objects` | SQLite Durable Object daily, storage, class, alarm cadence, and atomic `spend_counters` guards |
| `@colorado-startups/cloudflare-free-tier-guard/artifacts` | Cloudflare Artifacts daily ops ratio weighting, storage/push/file/object/repo caps, naming guard, and atomic D1 ops ledger |
| `@colorado-startups/cloudflare-free-tier-guard/link` | Standalone hibernating Durable Object WebSocket `/link` relay decoupled from auth via injected hooks |
| `@colorado-startups/cloudflare-free-tier-guard/platform` | Workers KV, D1 row/size/query/param, Workflows step/state/concurrency, and Workers Cron Trigger/account guards with atomic D1 ledgers |
| `@colorado-startups/cloudflare-free-tier-guard/telemetry` | Zero-PII unified `spend_counters` budget snapshot, atomic Worker headroom middleware (`RateLimit-*` / `X-Free-Tier-Headroom` / `waitUntil` alerts), and authenticated `GET`/`HEAD` budget health handler |
| `@colorado-startups/cloudflare-free-tier-guard/edge` | Hardened Streamable HTTP `/mcp`, SEP-2127 server card, A2A `agent-card.json`, MCP Apps, `/link` relay |

## 1. Workers AI + Atomic D1 Neuron Cap

Apply `SPEND_COUNTERS_MIGRATION_SQL` to your D1 database once, then wrap `env.AI`:

```ts
import { createBudgetExceededResponse } from "@colorado-startups/cloudflare-free-tier-guard/core";
import {
  BudgetExhaustedError,
  DEFAULT_SAFE_DAILY_NEURON_CAP,
  createMeteredWorkersAiBinding,
  type WorkersAiBindingLike,
} from "@colorado-startups/cloudflare-free-tier-guard/workers-ai";

export async function handleChat(
  env: { AI: WorkersAiBindingLike; DB: D1Database },
  prompt: string,
): Promise<Response> {
  const ai = createMeteredWorkersAiBinding(env.AI, env.DB, {
    dailyNeuronCap: DEFAULT_SAFE_DAILY_NEURON_CAP, // 9,000 of 10,000 free Neurons/day
  });

  try {
    const result = await ai.run("@cf/meta/llama-3.2-3b-instruct", { prompt });
    return Response.json(result);
  } catch (err) {
    if (err instanceof BudgetExhaustedError) {
      return createBudgetExceededResponse(err.meter, {
        retryAfterSeconds: err.retryAfterSeconds,
      });
    }
    throw err;
  }
}
```

## 2. Resend 950-Contact Cap & Suppression

Apply `RESEND_GUARD_MIGRATION_SQL` to D1 for standalone slot-only mode, and keep marketing contact syncs separate from user-requested transactional auth emails:

```ts
import {
  getResendCapacitySnapshot,
  seedResendInventory,
  sendResendEmail,
  syncSlotResendContactGuarded,
} from "@colorado-startups/cloudflare-free-tier-guard/resend";

// One-time / periodic reconciliation: seed existing remote contacts into the
// hash-only capacity ledger without overwriting active reserving leases (CFG-12).
await seedResendInventory(env.DB, env, { slotMode: "standalone" });

// Inspect current contact headroom before accepting new signups.
const capacity = await getResendCapacitySnapshot(env.DB, { slotMode: "standalone" });
console.log({ used: capacity.trackedSlots, remaining: capacity.remainingBeforeCap });

// Marketing contact sync: enforces 950 cap, 60s lease, and SHA-256 suppression ledger.
await syncSlotResendContactGuarded(
  env.DB,
  env, // { RESEND_API_KEY, RESEND_AUDIENCE_ID }
  { email: "founder@example.org" },
  { slotMode: "standalone" },
);

// Transactional email: bypasses contact-slot reservation.
await sendResendEmail(env.RESEND_API_KEY, {
  from: "auth@example.org",
  to: "founder@example.org",
  subject: "Sign-in link",
  text: "Use this link to sign in.",
  html: "<p>Use this link to sign in.</p>",
});
```

For explicit contact removal, release the capacity slot only after Resend confirms deletion:

```ts
import { deleteResendMemberContact } from "@colorado-startups/cloudflare-free-tier-guard/resend";

await deleteResendMemberContact(
  env.DB,
  env,
  { email: "departing@example.org" },
  { slotMode: "standalone" },
);
```

## 3. D1 + R2 Backup & SHA-256 Restore Drill

```ts
import {
  createBackupWorkflowStepAdapter,
  digestBody,
  runBackup,
  runDrill,
  runIdAt,
  type BackupEnv,
  type BackupTools,
  type WorkflowStepLike,
} from "@colorado-startups/cloudflare-free-tier-guard/backup";

export async function runNightlyBackup(env: BackupEnv, step: WorkflowStepLike) {
  const backupStep = createBackupWorkflowStepAdapter(step);
  const tools: BackupTools = { hash: digestBody, now: () => Date.now() };
  const run = runIdAt(new Date(), "nightly");
  const options = { sources: ["uploads"] };

  const backup = await runBackup(env, backupStep, run, tools, options);
  return runDrill(env, backupStep, backup.run, tools, options);
}
```

## 4. Hardened `/mcp`, Server Card, and Agent Card

```ts
import {
  createAgentCardHandler,
  createMcpWorkerHandler,
  createServerCardHandler,
} from "@colorado-startups/cloudflare-free-tier-guard/edge";

const handleMcp = createMcpWorkerHandler({
  server: { name: "example-mcp", version: "1.0.0" },
  tools: [],
  corsOrigins: ["https://example.org"],
});

const handleServerCard = createServerCardHandler({
  default: {
    name: "example/example-mcp",
    title: "Example MCP",
    description: "Zero-dollar Workers MCP edge.",
    version: "1.0.0",
    remoteUrl: "https://example.org/mcp",
  },
});

const handleAgentCard = createAgentCardHandler({
  slug: "example-agent",
  name: "Example Agent",
  role: "assistant",
  description: "Zero-dollar Workers MCP edge.",
  version: "1.0.0",
  url: "https://example.org/mcp",
});
```

## 5. SQLite Durable Object Free-Tier Guard

```ts
import {
  canScheduleAlarm,
  createDurableObjectBudgetExceededResponse,
  reserveDurableObjectSqlBudget,
  type DurableObjectStorageLike,
} from "@colorado-startups/cloudflare-free-tier-guard/durable-objects";

export function guardAlarmAndRequest(storage: DurableObjectStorageLike): Response | null {
  const cadence = canScheduleAlarm({
    intervalMs: 3_600_000,
    activeObjects: 10,
    estimatedDurationMsPerAlarm: 1_000,
    estimatedSqlRowsReadPerAlarm: 50,
    estimatedSqlRowsWrittenPerAlarm: 10,
  });
  if (!cadence.allowed) {
    return createDurableObjectBudgetExceededResponse(cadence);
  }

  const reservation = reserveDurableObjectSqlBudget(storage, {
    requests: 1,
    durationMs: 250,
    sqlRowsRead: 10,
    sqlRowsWritten: 2,
    // Explicit per-DO allocation (<= 1 GB Workers Free per-object limit;
    // 45 MB x 100 objects fits the 4.5 GB account cap without concurrent-write races).
    // `otherObjectsStoredBytes` is a point-in-time snapshot, not a cross-DO hold.
    // Use reserveDurableObjectD1Budget() for off-DO coordination and zero DO SQLite reads on 429s.
    perObjectStorageBytesCap: 45_000_000,
  });
  if (!reservation.allowed) {
    return createDurableObjectBudgetExceededResponse(reservation);
  }
  return null;
}
```

## 6. Cloudflare Artifacts Free-Tier Guard

```ts
import {
  calculateArtifactsBilledOps,
  createArtifactsBudgetExceededResponse,
  evaluateArtifactsBudget,
  reserveArtifactsD1Ops,
  validateArtifactsIdentifier,
} from "@colorado-startups/cloudflare-free-tier-guard/artifacts";

export async function guardArtifactsPush(
  db: D1Database,
  namespace: string,
  repo: string,
  stats: { repoBytes: number; accountBytes: number; pushBytes: number; fileBytes: number; objectsInPush: number },
): Promise<Response | null> {
  if (!validateArtifactsIdentifier(namespace, "namespace").valid) {
    return new Response("Invalid namespace", { status: 400 });
  }
  if (!validateArtifactsIdentifier(repo, "repo").valid) {
    return new Response("Invalid repo", { status: 400 });
  }

  const billedOps = calculateArtifactsBilledOps({
    standardOps: 1, // push
    contentReads: 10, // billed as ceil(10 / 100) = 1
    tokenOps: 1, // billed as ceil(1 / 5) = 1
  });

  const decision = evaluateArtifactsBudget({
    usedOps: 0,
    requestedOps: billedOps,
    repoBytes: stats.repoBytes,
    accountBytes: stats.accountBytes,
    requestedStorageBytes: stats.pushBytes,
    pushBytes: stats.pushBytes,
    fileBytes: stats.fileBytes,
    objectsInPush: stats.objectsInPush,
  });
  if (!decision.allowed) {
    return createArtifactsBudgetExceededResponse(decision);
  }

  const reservation = await reserveArtifactsD1Ops(db, { billedOps });
  if (!reservation.allowed) {
    return createArtifactsBudgetExceededResponse(reservation);
  }
  return null;
}
```

## 7. Hibernating Durable Object WebSocket `/link` Relay

```ts
import {
  createHibernatingLinkRelay,
  type HibernatingLinkRelayInstance,
} from "@colorado-startups/cloudflare-free-tier-guard/link";

export class LinkRelayDO {
  private readonly relay: HibernatingLinkRelayInstance;

  constructor(ctx: DurableObjectState, env: { EXPECTED_TOKEN: string }) {
    this.relay = createHibernatingLinkRelay(ctx, env, {
      authorizeRequest: (req, currentEnv) =>
        req.headers.get("authorization") === `Bearer ${currentEnv.EXPECTED_TOKEN}`
          ? { ok: true }
          : {
              ok: false,
              status: 401,
              error: "Unauthorized",
              headers: { "WWW-Authenticate": 'Bearer realm="mcp"' },
            },
      verifyLinkHandshake: ({ frame }) => frame.token === env.EXPECTED_TOKEN,
      budgetGuard: {
        storage: ctx.storage,
        perObjectStorageBytesCap: 45_000_000,
      },
    });
  }

  fetch(request: Request) {
    return this.relay.fetch(request);
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    return this.relay.webSocketMessage(ws, message);
  }

  webSocketClose(ws: WebSocket) {
    this.relay.webSocketClose(ws);
  }
}
```

## 8. Workers KV, D1, Cron Trigger, and Workflows Guards

```ts
import {
  createPlatformBudgetExceededResponse,
  evaluateD1Guard,
  evaluateWorkersAccountGuard,
  reserveKvD1DailyOps,
  reserveWorkflowD1Steps,
} from "@colorado-startups/cloudflare-free-tier-guard/platform";

export async function guardPlatformAction(
  db: D1Database,
  account: { cronTriggers: number; databaseBytes: number; pendingWriteBytes: number },
): Promise<Response | null> {
  const cron = evaluateWorkersAccountGuard({
    cronTriggers: account.cronTriggers,
    requestedCronTriggers: 1, // safe cap: 4 of 5 Cron Triggers/account
  });
  if (!cron.allowed) {
    return createPlatformBudgetExceededResponse(cron);
  }

  const d1 = evaluateD1Guard({
    databaseBytes: account.databaseBytes,
    requestedStorageBytes: account.pendingWriteBytes, // safe cap: 450 MB of 500 MB/DB
  });
  if (!d1.allowed) {
    return createPlatformBudgetExceededResponse(d1);
  }

  const kv = await reserveKvD1DailyOps(db, {
    reads: 1,
    writes: 1, // safe cap: 900 of 1,000 writes/day (atomic across meters)
  });
  if (!kv.allowed) {
    return createPlatformBudgetExceededResponse(kv);
  }

  const wf = await reserveWorkflowD1Steps(db, {
    steps: 2, // safe cap: 2,700 of 3,000 steps/day
  });
  if (!wf.allowed) {
    return createPlatformBudgetExceededResponse(wf);
  }
  return null;
}
```

## 9. Unified Budget Snapshot, Headroom Middleware & Operator Health

```ts
import {
  DEFAULT_FREE_TIER_METERS,
  TELEMETRY_METER_PRESETS,
  createBudgetHealthHandler,
  createFreeTierGuardMiddleware,
  createResendContactsMeterSpec,
  getFreeTierBudgetSnapshot,
} from "@colorado-startups/cloudflare-free-tier-guard/telemetry";

interface Env {
  DB: D1Database;
  OPS_TOKEN: string;
}

const withFreeTierGuard = createFreeTierGuardMiddleware<Env, ExecutionContext>({
  getDb: (env) => env.DB,
  meters: [
    { ...TELEMETRY_METER_PRESETS.workersRequests, amount: 1 },
    { ...TELEMETRY_METER_PRESETS.kvWrites, amount: 1 },
  ],
  alertDedupeWindowMs: 60_000,
  onThreshold: (event) => {
    // Strictly zero-PII metadata: meter, window, period, used, cap, remaining, severity, blocked.
    console.warn("budget_threshold", event);
  },
});

const handleBudgetHealth = createBudgetHealthHandler<Env>({
  authorize: (req, env) => req.headers.get("authorization") === `Bearer ${env.OPS_TOKEN}`,
  getDb: (env) => env.DB,
  meters: DEFAULT_FREE_TIER_METERS,
  extraMeters: async () => [createResendContactsMeterSpec(0)],
});

export async function readOperatorSnapshot(env: Env) {
  return getFreeTierBudgetSnapshot(env.DB, DEFAULT_FREE_TIER_METERS);
}

export default {
  fetch: withFreeTierGuard(async (request, env) => {
    if (new URL(request.url).pathname === "/health/budget") {
      return handleBudgetHealth(request, env);
    }
    return new Response("ok");
  }),
};
```

## Verification & Release Checks

```bash
npm run check:dashes
npm run typecheck
npm run build
npm run test:unit
npm run test:worker
npm run check:pack
npm publish --dry-run
```

GitHub Releases and npmjs.org publishes run automatically on `vX.Y.Z` tags matching `package.json` via `.github/workflows/release.yml` using OIDC Trusted Publishing (`--provenance`, zero stored npm tokens).
