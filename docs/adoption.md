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
| `@colorado-startups/cloudflare-free-tier-guard/edge` | Hardened Streamable HTTP `/mcp`, SEP-2127 server card, A2A `agent-card.json`, MCP Apps, `/link` relay |

## 1. Workers AI + Atomic D1 Neuron Cap

Apply `SPEND_COUNTERS_MIGRATION_SQL` to your D1 database once, then wrap `env.AI`:

```ts
import {
  BudgetExhaustedError,
  DEFAULT_SAFE_DAILY_NEURON_CAP,
  createBudgetExceededResponse,
  createMeteredWorkersAiBinding,
} from "@colorado-startups/cloudflare-free-tier-guard/workers-ai";

export async function handleChat(env: { AI: unknown; DB: D1Database }, prompt: string): Promise<Response> {
  const ai = createMeteredWorkersAiBinding({
    ai: env.AI,
    db: env.DB,
    dailyCap: DEFAULT_SAFE_DAILY_NEURON_CAP, // 9,000 of 10,000 free Neurons/day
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
  sendResendEmail,
  syncSlotResendContactGuarded,
} from "@colorado-startups/cloudflare-free-tier-guard/resend";

// Marketing contact sync: enforces 950 cap, 60s lease, and SHA-256 suppression ledger.
await syncSlotResendContactGuarded(env, {
  email: "founder@example.org",
  segmentId: "audience-id-placeholder",
  slotMode: "standalone",
});

// Transactional email: bypasses contact-slot reservation.
await sendResendEmail(
  { apiKey: env.RESEND_API_KEY },
  {
    from: "auth@example.org",
    to: "founder@example.org",
    subject: "Sign-in link",
    text: "Use this link to sign in.",
  },
);
```

## 3. D1 + R2 Backup & SHA-256 Restore Drill

```ts
import {
  DEFAULT_BACKUP_POLICY,
  createBackupWorkflowStepAdapter,
  runBackup,
  runDrill,
} from "@colorado-startups/cloudflare-free-tier-guard/backup";

export async function runNightlyBackup(env: {
  DB: D1Database;
  SOURCE_BUCKET: R2Bucket;
  BACKUP_BUCKET: R2Bucket;
  SCRATCH_DB: D1Database;
  SCRATCH_BUCKET: R2Bucket;
}) {
  const summary = await runBackup(
    {
      d1Sources: [{ name: "app", db: env.DB }],
      r2Sources: [{ name: "uploads", bucket: env.SOURCE_BUCKET }],
      backupBucket: env.BACKUP_BUCKET,
      policy: DEFAULT_BACKUP_POLICY, // 9 GB / 100k Class A safe caps
    },
    createBackupWorkflowStepAdapter(),
  );

  return runDrill({
    backupBucket: env.BACKUP_BUCKET,
    scratchDb: env.SCRATCH_DB,
    scratchBucket: env.SCRATCH_BUCKET,
    runId: summary.runId,
  });
}
```

## 4. Hardened `/mcp`, Server Card, and Agent Card

```ts
import {
  buildAgentCard,
  buildServerCard,
  createAgentCardHandler,
  createMcpWorkerHandler,
  createServerCardHandler,
} from "@colorado-startups/cloudflare-free-tier-guard/edge";

const handleMcp = createMcpWorkerHandler({
  serverInfo: { name: "example-mcp", version: "1.0.0" },
  tools: [],
  allowedOrigins: ["https://example.org"],
});

const handleServerCard = createServerCardHandler(
  buildServerCard({
    name: "example-mcp",
    version: "1.0.0",
    remotes: [{ url: "https://example.org/mcp" }],
  }),
);

const handleAgentCard = createAgentCardHandler(
  buildAgentCard({
    name: "Example Agent",
    description: "Zero-dollar Workers MCP edge.",
    version: "1.0.0",
    url: "https://example.org/mcp",
  }),
);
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
