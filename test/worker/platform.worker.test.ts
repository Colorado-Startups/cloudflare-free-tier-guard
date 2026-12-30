// SPDX-License-Identifier: Apache-2.0

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  D1_FREE_TIER_LIMITS,
  KV_FREE_TIER_LIMITS,
  MULTI_WORKER_ROOM_BUDGET_PRESET,
  MULTI_WORKER_ROOM_ROLES,
  PLATFORM_SPEND_COUNTERS_MIGRATION_SQL,
  WORKERS_FREE_TIER_LIMITS,
  WORKFLOWS_FREE_TIER_LIMITS,
  createMultiWorkerPreflightExceededResponse,
  createPlatformBudgetExceededResponse,
  evaluateD1Guard,
  evaluateKvDailyGuard,
  evaluateMultiWorkerRoomPreflight,
  evaluateWorkersAccountGuard,
  evaluateWorkflowGuard,
  getKvD1DailyUsage,
  getWorkflowD1StepsUsed,
  reserveKvD1DailyOps,
  reserveWorkflowD1Steps,
} from "../../packages/platform/index.ts";
import {
  MULTI_WORKER_ROOM_TELEMETRY_METERS,
  getFreeTierBudgetSnapshot,
} from "../../packages/telemetry/index.ts";

interface TestBindings {
  DB: D1Database;
}

const FIXED_NOW = new Date("2026-12-28T23:30:00.000Z"); // 1800s until UTC midnight

describe("platform free-tier guards in workerd (CFG-9)", () => {
  it("reserves KV ops atomically in D1 and rolls back all meters on breach", async () => {
    const { DB } = env as unknown as TestBindings;
    await DB.exec(PLATFORM_SPEND_COUNTERS_MIGRATION_SQL);
    await DB.prepare("DELETE FROM spend_counters").run();

    const first = await reserveKvD1DailyOps(DB, {
      reads: 50,
      writes: 899,
      deletes: 10,
      lists: 5,
      now: FIXED_NOW,
    });
    expect(first).toEqual({
      allowed: true,
      status: 200,
      breachedMetric: null,
      breachedMetrics: [],
      period: "2026-12-28",
      retryAfterSeconds: 0,
    });

    // Writes exceed default 900 safe cap: reads/deletes/lists must NOT increment.
    const denied = await reserveKvD1DailyOps(DB, {
      reads: 25,
      writes: 2,
      deletes: 1,
      lists: 1,
      now: FIXED_NOW,
    });
    expect(denied).toEqual({
      allowed: false,
      status: 429,
      breachedMetric: "writes_per_day",
      breachedMetrics: ["writes_per_day"],
      period: "2026-12-28",
      retryAfterSeconds: 1_800,
    });

    expect(await getKvD1DailyUsage(DB, { now: FIXED_NOW })).toEqual({
      period: "2026-12-28",
      reads: 50,
      writes: 899,
      deletes: 10,
      lists: 5,
    });

    const res = createPlatformBudgetExceededResponse(denied);
    expect(res.status).toBe(429);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Retry-After")).toBe("1800");
    const body = (await res.json()) as { error: string; resource: string };
    expect(body.error).toBe("free_tier_cap_exceeded");
    expect(body.resource).toBe("platform_writes_per_day");
  });

  it("reserves Workflows daily steps atomically in D1", async () => {
    const { DB } = env as unknown as TestBindings;
    await DB.exec(PLATFORM_SPEND_COUNTERS_MIGRATION_SQL);
    await DB.prepare("DELETE FROM spend_counters").run();

    const ok = await reserveWorkflowD1Steps(DB, {
      steps: WORKFLOWS_FREE_TIER_LIMITS.stepsPerDaySafeCap,
      now: FIXED_NOW,
    });
    expect(ok.allowed).toBe(true);
    expect(ok.status).toBe(200);

    const denied = await reserveWorkflowD1Steps(DB, {
      steps: 1,
      now: FIXED_NOW,
    });
    expect(denied).toEqual({
      allowed: false,
      status: 429,
      breachedMetric: "steps_per_day",
      period: "2026-12-28",
      steps: 1,
      retryAfterSeconds: 1_800,
    });

    expect(await getWorkflowD1StepsUsed(DB, { now: FIXED_NOW })).toEqual({
      period: "2026-12-28",
      usedSteps: WORKFLOWS_FREE_TIER_LIMITS.stepsPerDaySafeCap,
    });
  });

  it("evaluates KV, D1, Workflows, and Workers Cron Trigger limits inside workerd", () => {
    expect(
      evaluateKvDailyGuard({
        sameKeyWritesInCurrentSecond: KV_FREE_TIER_LIMITS.writesPerSecondPerKeyLimit,
        requestedSameKeyWrites: 1,
        now: FIXED_NOW,
      }),
    ).toMatchObject({
      allowed: false,
      status: 429,
      breachedMetric: "writes_per_second_per_key",
      retryAfterSeconds: 1,
    });

    expect(
      evaluateD1Guard({
        databaseBytes: D1_FREE_TIER_LIMITS.maxDatabaseBytesLimit,
        requestedStorageBytes: 1,
        caps: { databaseBytes: D1_FREE_TIER_LIMITS.maxDatabaseBytesLimit },
        now: FIXED_NOW,
      }),
    ).toMatchObject({
      allowed: false,
      status: 429,
      breachedMetric: "database_bytes",
      retryAfterSeconds: 1_800,
    });

    expect(
      evaluateWorkflowGuard({
        instanceSteps: WORKFLOWS_FREE_TIER_LIMITS.safeStepsPerInstanceCap,
        requestedSteps: 1,
        now: FIXED_NOW,
      }),
    ).toMatchObject({
      allowed: false,
      status: 429,
      breachedMetric: "steps_per_instance",
    });

    expect(
      evaluateWorkersAccountGuard({
        cronTriggers: WORKERS_FREE_TIER_LIMITS.cronTriggersPerAccountLimit,
        requestedCronTriggers: 1,
        caps: { cronTriggersPerAccount: WORKERS_FREE_TIER_LIMITS.cronTriggersPerAccountLimit },
        now: FIXED_NOW,
      }),
    ).toMatchObject({
      allowed: false,
      status: 429,
      breachedMetric: "cron_triggers_per_account",
      retryAfterSeconds: 1_800,
    });
  });

  it("runs multi-worker room preflight and telemetry snapshot inside workerd (CFG-13)", async () => {
    const { DB } = env as unknown as TestBindings;
    await DB.exec(PLATFORM_SPEND_COUNTERS_MIGRATION_SQL);
    await DB.prepare("DELETE FROM spend_counters").run();

    expect(MULTI_WORKER_ROOM_BUDGET_PRESET.workerCount).toBe(3);
    expect(MULTI_WORKER_ROOM_BUDGET_PRESET.maxCronTriggers).toBe(0);

    const ok = evaluateMultiWorkerRoomPreflight({
      workers: [
        { role: "web", name: "room-web", projectedRequestsPerDay: 5_000 },
        { role: "mcp", name: "room-mcp", projectedRequestsPerDay: 2_000 },
        { role: "backup", name: "room-backup", triggers: { crons: [] }, projectedRequestsPerDay: 50 },
      ],
      requiredRoles: MULTI_WORKER_ROOM_ROLES,
      d1: { databaseBytes: 1_000_000, databaseCount: 1, requestedDatabases: 1 },
      r2: { storedBytes: 10_000_000, usedClassAOpsMonth: 100, usedClassBOpsMonth: 1_000 },
      kv: { usedReads: 10, usedWrites: 2 },
      durableObjects: { usedRequests: 100, accountStoredBytes: 500_000, classCount: 1 },
      backupAlarm: { intervalMs: 86_400_000, estimatedDurationMsPerAlarm: 5_000 },
      now: FIXED_NOW,
    });
    expect(ok.allowed).toBe(true);
    expect(ok.zeroCronCompliant).toBe(true);

    const denied = evaluateMultiWorkerRoomPreflight({
      workers: [
        { role: "web", name: "room-web", triggers: { crons: ["0 0 * * *"] } },
        { role: "mcp", name: "room-mcp" },
      ],
      requiredRoles: MULTI_WORKER_ROOM_ROLES,
      now: FIXED_NOW,
    });
    expect(denied.allowed).toBe(false);
    const res = createMultiWorkerPreflightExceededResponse(denied);
    expect(res.status).toBe(429);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const snapshot = await getFreeTierBudgetSnapshot(DB, MULTI_WORKER_ROOM_TELEMETRY_METERS, {
      now: FIXED_NOW,
    });
    expect(snapshot.overallSeverity).toBe("ok");
    expect(snapshot.meters.length).toBe(MULTI_WORKER_ROOM_TELEMETRY_METERS.length);
  });
});
