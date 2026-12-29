// SPDX-License-Identifier: Apache-2.0

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  TELEMETRY_METER_PRESETS,
  TELEMETRY_SPEND_COUNTERS_MIGRATION_SQL,
  createBudgetHealthHandler,
  createFreeTierGuardMiddleware,
  createResendContactsMeterSpec,
  getFreeTierBudgetSnapshot,
  type BudgetThresholdEvent,
} from "../../packages/telemetry/index.ts";

interface TestBindings {
  DB: D1Database;
}

const FIXED_NOW = new Date("2026-12-28T23:30:00.000Z"); // 1800s until UTC midnight

function createCtx() {
  const tasks: Promise<unknown>[] = [];
  return {
    tasks,
    waitUntil(promise: Promise<unknown>) {
      tasks.push(promise);
    },
    async flush() {
      await Promise.all(tasks);
    },
  };
}

describe("telemetry snapshot, middleware, and health in workerd (CFG-10)", () => {
  it("reads daily and monthly counters in one D1 batch query", async () => {
    const { DB } = env as unknown as TestBindings;
    await DB.exec(TELEMETRY_SPEND_COUNTERS_MIGRATION_SQL);
    await DB.prepare("DELETE FROM spend_counters").run();

    await DB.batch([
      DB.prepare("INSERT INTO spend_counters (meter, period, used) VALUES (?1, ?2, ?3)").bind(
        "neurons",
        "2026-12-28",
        7_200,
      ),
      DB.prepare("INSERT INTO spend_counters (meter, period, used) VALUES (?1, ?2, ?3)").bind(
        "r2_class_a_ops",
        "2026-12",
        91_000,
      ),
    ]);

    const snapshot = await getFreeTierBudgetSnapshot(
      DB,
      [
        TELEMETRY_METER_PRESETS.workersAiNeurons,
        TELEMETRY_METER_PRESETS.r2ClassAOps,
        TELEMETRY_METER_PRESETS.kvWrites,
        createResendContactsMeterSpec(190),
      ],
      { now: FIXED_NOW },
    );

    expect(snapshot.overallSeverity).toBe("critical");
    expect(snapshot.worstMeter).toBe("r2_class_a_ops");
    expect(snapshot.meters[0]).toMatchObject({ meter: "neurons", severity: "warn", used: 7_200 });
    expect(snapshot.meters[1]).toMatchObject({
      meter: "r2_class_a_ops",
      period: "2026-12",
      severity: "critical",
      used: 91_000,
    });
    expect(snapshot.meters[2]).toMatchObject({ meter: "kv_writes", severity: "ok", used: 0 });
    expect(snapshot.meters[3]).toMatchObject({
      meter: "resend_contacts",
      severity: "ok",
      used: 190,
      utilizationPct: 20,
    });
  });

  it("enforces atomic multi-meter caps in D1 and dispatches waitUntil alerts", async () => {
    const { DB } = env as unknown as TestBindings;
    await DB.exec(TELEMETRY_SPEND_COUNTERS_MIGRATION_SQL);
    await DB.prepare("DELETE FROM spend_counters").run();

    await DB.batch([
      DB.prepare("INSERT INTO spend_counters (meter, period, used) VALUES (?1, ?2, ?3)").bind(
        "workers_requests",
        "2026-12-28",
        1,
      ),
      DB.prepare("INSERT INTO spend_counters (meter, period, used) VALUES (?1, ?2, ?3)").bind(
        "kv_writes",
        "2026-12-28",
        8,
      ),
    ]);

    const alerts: BudgetThresholdEvent[] = [];
    let calls = 0;

    const middleware = createFreeTierGuardMiddleware<TestBindings, ReturnType<typeof createCtx>>({
      getDb: (e) => e.DB,
      meters: [
        { meter: "workers_requests", cap: 100, amount: 1 },
        { meter: "kv_writes", cap: 10, amount: 2 },
      ],
      now: () => FIXED_NOW,
      onThreshold: (event) => {
        alerts.push(event);
      },
    });

    const handler = middleware(() => {
      calls += 1;
      return new Response("ok", { status: 200 });
    });

    const ctx1 = createCtx();
    const res1 = await handler(new Request("https://example.org/run"), { DB }, ctx1);
    await ctx1.flush();

    expect(res1.status).toBe(200);
    expect(calls).toBe(1);
    expect(res1.headers.get("Cache-Control")).toBe("no-store");
    expect(res1.headers.get("RateLimit-Limit")).toBe("10");
    expect(res1.headers.get("RateLimit-Remaining")).toBe("0");
    expect(res1.headers.get("RateLimit-Reset")).toBe("1800");
    expect(res1.headers.get("X-Free-Tier-Headroom")).toContain("meter=kv_writes; severity=exhausted;");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ meter: "kv_writes", severity: "exhausted", blocked: false });

    const ctx2 = createCtx();
    const res2 = await handler(new Request("https://example.org/run"), { DB }, ctx2);
    await ctx2.flush();

    expect(res2.status).toBe(429);
    expect(calls).toBe(1);
    expect(res2.headers.get("Retry-After")).toBe("1800");
    expect(alerts[1]).toMatchObject({ meter: "kv_writes", severity: "exhausted", blocked: true });

    // Confirm workers_requests stayed at 2 (atomic rollback on denial).
    const row = await DB.prepare("SELECT used FROM spend_counters WHERE meter = ?1 AND period = ?2")
      .bind("workers_requests", "2026-12-28")
      .first<{ used: number }>();
    expect(row?.used).toBe(2);
  });

  it("serves hardened authenticated budget health JSON and enforces GET/HEAD", async () => {
    const { DB } = env as unknown as TestBindings;
    await DB.exec(TELEMETRY_SPEND_COUNTERS_MIGRATION_SQL);
    await DB.prepare("DELETE FROM spend_counters").run();

    const health = createBudgetHealthHandler<TestBindings>({
      authorize: (req) => req.headers.get("authorization") === "Bearer operator-token",
      getDb: (e) => e.DB,
      meters: [TELEMETRY_METER_PRESETS.workersAiNeurons],
      now: () => FIXED_NOW,
    });

    const unauth = await health(new Request("https://example.org/health"), { DB });
    expect(unauth.status).toBe(401);

    const post = await health(new Request("https://example.org/health", { method: "POST" }), { DB });
    expect(post.status).toBe(405);
    expect(post.headers.get("Allow")).toBe("GET, HEAD");

    const ok = await health(
      new Request("https://example.org/health", {
        headers: { authorization: "Bearer operator-token" },
      }),
      { DB },
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Cache-Control")).toBe("no-store");
    expect(ok.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const json = (await ok.json()) as { ok: boolean; status: string; summary: { total: number } };
    expect(json.ok).toBe(true);
    expect(json.status).toBe("ok");
    expect(json.summary.total).toBe(1);

    const head = await health(
      new Request("https://example.org/health", {
        method: "HEAD",
        headers: { authorization: "Bearer operator-token" },
      }),
      { DB },
    );
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });
});
