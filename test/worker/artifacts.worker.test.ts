// SPDX-License-Identifier: Apache-2.0

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  ARTIFACTS_FREE_TIER_LIMITS,
  ARTIFACTS_SPEND_COUNTERS_MIGRATION_SQL,
  createArtifactsBudgetExceededResponse,
  evaluateArtifactsBudget,
  getArtifactsD1OpsUsed,
  reserveArtifactsD1Ops,
  validateArtifactsIdentifier,
} from "../../packages/artifacts/index.ts";

interface TestBindings {
  DB: D1Database;
}

const FIXED_NOW = new Date("2026-12-28T23:30:00.000Z"); // 1800s until UTC midnight

describe("Cloudflare Artifacts free-tier guard in workerd", () => {
  it("reserves mixed billed ops atomically in D1 and returns hardened 429 on breach", async () => {
    const { DB } = env as unknown as TestBindings;
    await DB.exec(ARTIFACTS_SPEND_COUNTERS_MIGRATION_SQL);
    await DB.prepare("DELETE FROM spend_counters").run();

    // 1 standard + ceil(101/100)=2 reads + ceil(6/5)=2 tokens = 5 billed ops
    const first = await reserveArtifactsD1Ops(DB, {
      standardOps: 1,
      contentReads: 101,
      tokenOps: 6,
      dailyOpsCap: 6,
      now: FIXED_NOW,
    });
    expect(first).toEqual({
      allowed: true,
      status: 200,
      breachedMetric: null,
      period: "2026-12-28",
      billedOps: 5,
      retryAfterSeconds: 0,
    });

    const usage = await getArtifactsD1OpsUsed(DB, { now: FIXED_NOW });
    expect(usage).toEqual({ period: "2026-12-28", usedOps: 5 });

    const denied = await reserveArtifactsD1Ops(DB, {
      standardOps: 2,
      dailyOpsCap: 6,
      now: FIXED_NOW,
    });
    expect(denied).toEqual({
      allowed: false,
      status: 429,
      breachedMetric: "ops_per_day",
      period: "2026-12-28",
      billedOps: 2,
      retryAfterSeconds: 1_800,
    });

    const afterDenial = await getArtifactsD1OpsUsed(DB, { now: FIXED_NOW });
    expect(afterDenial.usedOps).toBe(5);

    const res = createArtifactsBudgetExceededResponse(denied);
    expect(res.status).toBe(429);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Retry-After")).toBe("1800");
    const body = (await res.json()) as { error: string; resource: string };
    expect(body.error).toBe("free_tier_cap_exceeded");
    expect(body.resource).toBe("artifacts_ops_per_day");
  });

  it("enforces storage/push/file/objects/repo caps and identifier rules inside workerd", () => {
    expect(validateArtifactsIdentifier("agents-prod", "namespace").valid).toBe(true);
    expect(validateArtifactsIdentifier("a", "namespace")).toEqual({
      valid: false,
      kind: "namespace",
      reason: "too_short",
    });
    expect(validateArtifactsIdentifier("a", "repo").valid).toBe(true);

    const ok = evaluateArtifactsBudget({
      usedOps: 100,
      requestedOps: 5,
      repoBytes: 10_000_000,
      accountBytes: 50_000_000,
      requestedStorageBytes: 1_000_000,
      pushBytes: ARTIFACTS_FREE_TIER_LIMITS.maxPushBytes,
      fileBytes: ARTIFACTS_FREE_TIER_LIMITS.maxFileBytes,
      objectsInPush: ARTIFACTS_FREE_TIER_LIMITS.maxObjectsPerPush,
      repoCount: 10,
      requestedRepos: 1,
      now: FIXED_NOW,
    });
    expect(ok.allowed).toBe(true);

    const overPush = evaluateArtifactsBudget({
      usedOps: 0,
      repoBytes: 0,
      accountBytes: 0,
      pushBytes: ARTIFACTS_FREE_TIER_LIMITS.maxPushBytes + 1,
      now: FIXED_NOW,
    });
    expect(overPush.allowed).toBe(false);
    expect(overPush.status).toBe(429);
    expect(overPush.breachedMetric).toBe("push_bytes");
    expect(overPush.retryAfterSeconds).toBe(1_800);
  });
});
