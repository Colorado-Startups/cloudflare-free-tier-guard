// SPDX-License-Identifier: Apache-2.0

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { reserveArtifactsD1Ops } from "../../packages/artifacts/index.ts";
import { reserveDurableObjectD1Budget } from "../../packages/durable-objects/index.ts";
import {
  reserveKvD1DailyOps,
  reserveWorkflowD1Steps,
} from "../../packages/platform/index.ts";
import { RESEND_GUARD_MIGRATION_SQL } from "../../packages/resend/index.ts";
import {
  TELEMETRY_SPEND_COUNTERS_MIGRATION_SQL,
  createBudgetHealthHandler,
  createDefaultFreeTierMeters,
  createFreeTierGuardMiddleware,
  getFreeTierBudgetSnapshot,
  type BudgetThresholdEvent,
} from "../../packages/telemetry/index.ts";
import { reserveD1Budget } from "../../packages/workers-ai/index.ts";

interface TestBindings {
  DB: D1Database;
  BACKUP_BUCKET: R2Bucket;
}

const FIXED_NOW = new Date("2026-12-28T23:30:00.000Z"); // 1800s until UTC midnight

async function execStatements(db: D1Database, sql: string): Promise<void> {
  const statements = sql
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const stmt of statements) {
    await db.prepare(stmt).run();
  }
}

async function resetTables(db: D1Database): Promise<void> {
  await execStatements(db, TELEMETRY_SPEND_COUNTERS_MIGRATION_SQL);
  await execStatements(db, RESEND_GUARD_MIGRATION_SQL);
  await db.prepare("DELETE FROM spend_counters").run();
  await db.prepare("DELETE FROM resend_contact_slots").run();
  await db.prepare("DELETE FROM email_suppressions").run();
}

describe("telemetry snapshot, middleware, and health in workerd (CFG-10)", () => {
  it("reads real D1 spend_counters, Resend contact slots, and R2 bucket bytes across modules", async () => {
    const { DB, BACKUP_BUCKET } = env as unknown as TestBindings;
    await resetTables(DB);

    const period = "2026-12-28";
    expect(
      await reserveD1Budget(DB, { meter: "neurons", period, amount: 7_200, limit: 9_000 }),
    ).toBe(true);
    expect(
      (await reserveArtifactsD1Ops(DB, { billedOps: 810, now: FIXED_NOW })).allowed,
    ).toBe(true);
    expect(
      (await reserveKvD1DailyOps(DB, { writes: 90, reads: 100, now: FIXED_NOW })).allowed,
    ).toBe(true);
    expect(
      (await reserveWorkflowD1Steps(DB, { steps: 27, now: FIXED_NOW })).allowed,
    ).toBe(true);
    expect(
      (await reserveDurableObjectD1Budget(DB, { requests: 12, now: FIXED_NOW })).allowed,
    ).toBe(true);

    await DB.prepare(
      "INSERT INTO resend_contact_slots (email_sha256, status, claim_token, claim_expires_at, member_id, remote_observed_at, created_at, updated_at) " +
        "VALUES (?1, 'synced', NULL, NULL, NULL, NULL, ?2, ?2)",
    )
      .bind("a".repeat(64), FIXED_NOW.toISOString())
      .run();

    const r2Key = "telemetry-test/sample.bin";
    await BACKUP_BUCKET.put(r2Key, new Uint8Array(128));
    try {
      const meters = createDefaultFreeTierMeters({
        includeResendContacts: true,
        includeR2Buckets: true,
      });
      const snapshot = await getFreeTierBudgetSnapshot(DB, meters, {
        now: FIXED_NOW,
        resendSlotMode: "standalone",
        r2Buckets: [BACKUP_BUCKET],
      });

      expect(snapshot.severity).toBe("critical");
      expect(snapshot.exhausted).toBe(false);

      const byMeter = new Map(snapshot.meters.map((m) => [m.meter, m]));
      expect(byMeter.get("neurons")).toMatchObject({ used: 7_200, severity: "warn" });
      expect(byMeter.get("artifacts_ops")).toMatchObject({ used: 810, severity: "critical" });
      expect(byMeter.get("kv_writes")).toMatchObject({ used: 90, severity: "ok" });
      expect(byMeter.get("workflow_steps")).toMatchObject({ used: 27, severity: "ok" });
      expect(byMeter.get("do_requests")).toMatchObject({ used: 12, severity: "ok" });
      expect(byMeter.get("resend_contacts")).toMatchObject({ used: 1, severity: "ok" });
      expect(byMeter.get("r2_storage_bytes")!.used).toBeGreaterThanOrEqual(128);
      expect(JSON.stringify(snapshot)).not.toContain(r2Key);
    } finally {
      await BACKUP_BUCKET.delete(r2Key);
    }
  });

  it("enforces request caps in middleware with 429 short-circuit and waitUntil alerts", async () => {
    const { DB } = env as unknown as TestBindings;
    await resetTables(DB);

    const events: BudgetThresholdEvent[] = [];
    const pending: Promise<unknown>[] = [];
    let calls = 0;

    const wrapped = createFreeTierGuardMiddleware({
      db: DB,
      now: () => FIXED_NOW,
      requestMeters: [{ meter: "workers_requests", amount: 1, cap: 5, hardLimit: 100 }],
      onThreshold: (ev) => {
        events.push(ev);
      },
    })(async () => {
      calls += 1;
      return new Response("ok", { status: 200 });
    });

    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
      },
    };

    for (let i = 0; i < 5; i += 1) {
      const res = await wrapped(new Request("https://example.org/api"), {}, ctx);
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("RateLimit-Limit")).toBe("5");
    }

    const blocked = await wrapped(new Request("https://example.org/api"), {}, ctx);
    await Promise.all(pending);

    expect(calls).toBe(5);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Retry-After")).toBe("1800");
    expect(blocked.headers.get("X-Free-Tier-Headroom")).toBe(
      "meter=workers_requests; remaining=0; cap=5; pct=100; severity=exhausted",
    );
    expect(events.some((e) => e.severity === "warn" && !e.blocked)).toBe(true);
    expect(events.some((e) => e.severity === "exhausted" && e.blocked)).toBe(true);
  });

  it("serves authenticated budget health JSON and rejects unauthenticated requests", async () => {
    const { DB } = env as unknown as TestBindings;
    await resetTables(DB);

    const health = createBudgetHealthHandler({
      db: DB,
      now: () => FIXED_NOW,
      authorize: (req) =>
        req.headers.get("authorization") === "Bearer test-operator"
          ? { ok: true }
          : { ok: false, status: 401, error: "unauthorized" },
      meters: createDefaultFreeTierMeters(),
    });

    const denied = await health(new Request("https://example.org/health"), {});
    expect(denied.status).toBe(401);

    const allowed = await health(
      new Request("https://example.org/health", {
        headers: { authorization: "Bearer test-operator" },
      }),
      {},
    );
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("Cache-Control")).toBe("no-store");
    expect(allowed.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const json = (await allowed.json()) as {
      ok: boolean;
      costUsd: number;
      modules: Record<string, unknown>;
    };
    expect(json.ok).toBe(true);
    expect(json.costUsd).toBe(0);
    expect(Object.keys(json.modules).sort()).toEqual([
      "artifacts",
      "backup",
      "durable-objects",
      "platform",
      "resend",
      "workers-ai",
    ]);
  });
});
