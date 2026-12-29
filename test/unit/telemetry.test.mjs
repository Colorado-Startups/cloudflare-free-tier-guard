// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_BUDGET_CRITICAL_PCT,
  DEFAULT_BUDGET_WARN_PCT,
  DEFAULT_FREE_TIER_METERS,
  TELEMETRY_METER_PRESETS,
  TELEMETRY_SPEND_COUNTERS_MIGRATION_SQL,
  classifyBudgetSeverity,
  computeUtilizationPct,
  createBudgetHealthHandler,
  createFreeTierGuardMiddleware,
  createResendContactsMeterSpec,
  evaluateBudgetMeterSnapshot,
  formatHeadroomHeader,
  getFreeTierBudgetSnapshot,
  normalizeBudgetThresholds,
  secondsUntilUtcNextMonth,
  selectTightestBudgetMeter,
  validateTelemetryMeterName,
} from "../../dist/packages/telemetry/index.js";

const FIXED_NOW = new Date("2026-12-28T23:00:00.000Z"); // 3600s to UTC midnight

function createMockD1() {
  const rows = new Map();
  let batchCalls = 0;
  let snapshotQueries = 0;
  let reserveQueries = 0;
  let failNext = null;

  return {
    rows,
    get batchCalls() {
      return batchCalls;
    },
    get snapshotQueries() {
      return snapshotQueries;
    },
    get reserveQueries() {
      return reserveQueries;
    },
    setFailNext(err) {
      failNext = err;
    },
    prepare(query) {
      const sql = query.trim();
      return {
        bind(...values) {
          return { _sql: sql, _values: values };
        },
      };
    },
    async batch(statements) {
      batchCalls += 1;
      if (failNext) {
        const err = failNext;
        failNext = null;
        throw err;
      }
      assert.equal(statements.length, 1, "Expected single atomic batch statement");
      const stmt = statements[0];
      const items = JSON.parse(stmt._values[0]);

      if (stmt._sql.includes("LEFT JOIN spend_counters s") && !stmt._sql.includes("INSERT INTO")) {
        snapshotQueries += 1;
        return [
          {
            results: items.map((item) => ({
              meter: item.m,
              period: item.p,
              used: rows.has(`${item.m}\u0000${item.p}`) ? rows.get(`${item.m}\u0000${item.p}`) : 0,
            })),
          },
        ];
      }

      if (stmt._sql.includes("INSERT INTO spend_counters")) {
        reserveQueries += 1;
        for (const item of items) {
          const key = `${item.m}\u0000${item.p}`;
          const used = rows.get(key) ?? 0;
          if (used > item.l - item.a) {
            return [{ results: [] }];
          }
        }
        const results = items.map((item) => {
          const key = `${item.m}\u0000${item.p}`;
          const next = (rows.get(key) ?? 0) + item.a;
          rows.set(key, next);
          return { meter: item.m, period: item.p, used: next };
        });
        return [{ results }];
      }

      throw new Error(`Unexpected SQL: ${stmt._sql}`);
    },
  };
}

function createMockCtx() {
  const pending = [];
  return {
    pending,
    waitUntil(promise) {
      pending.push(promise);
    },
    async flush() {
      await Promise.all(pending);
    },
  };
}

test("TELEMETRY_METER_PRESETS and DEFAULT_FREE_TIER_METERS are deeply frozen across all domains", () => {
  assert.equal(Object.isFrozen(TELEMETRY_METER_PRESETS), true);
  assert.equal(Object.isFrozen(DEFAULT_FREE_TIER_METERS), true);
  assert.equal(DEFAULT_BUDGET_WARN_PCT, 80);
  assert.equal(DEFAULT_BUDGET_CRITICAL_PCT, 90);
  assert.equal(typeof TELEMETRY_SPEND_COUNTERS_MIGRATION_SQL, "string");

  for (const preset of Object.values(TELEMETRY_METER_PRESETS)) {
    assert.equal(Object.isFrozen(preset), true);
  }
  const meterNames = new Set(DEFAULT_FREE_TIER_METERS.map((m) => m.meter));
  for (const expected of [
    "neurons",
    "workers_requests",
    "d1_rows_read",
    "d1_rows_written",
    "kv_reads",
    "kv_writes",
    "kv_deletes",
    "kv_lists",
    "workflow_steps",
    "do_requests",
    "do_gb_ms",
    "do_sql_rows_read",
    "do_sql_rows_written",
    "artifacts_ops",
    "r2_class_a_ops",
    "r2_class_b_ops",
    "resend_emails_daily",
    "resend_emails_monthly",
  ]) {
    assert.equal(meterNames.has(expected), true, `missing preset meter ${expected}`);
  }
  assert.equal(DEFAULT_FREE_TIER_METERS.length, 18);
});

test("secondsUntilUtcNextMonth handles standard, year rollover, leap year, and invalid dates", () => {
  assert.equal(secondsUntilUtcNextMonth(new Date("2026-12-31T23:59:00.000Z")), 60);
  assert.equal(secondsUntilUtcNextMonth(new Date("2026-04-30T23:00:00.000Z")), 3_600);
  assert.equal(secondsUntilUtcNextMonth(new Date("2024-02-28T00:00:00.000Z")), 2 * 86_400);
  assert.throws(() => secondsUntilUtcNextMonth(new Date("invalid")), RangeError);
});

test("classifyBudgetSeverity and computeUtilizationPct handle exact boundaries without float drift", () => {
  assert.equal(classifyBudgetSeverity(79, 100), "ok");
  assert.equal(classifyBudgetSeverity(80, 100), "warn");
  assert.equal(classifyBudgetSeverity(89, 100), "warn");
  assert.equal(classifyBudgetSeverity(90, 100), "critical");
  assert.equal(classifyBudgetSeverity(99, 100), "critical");
  assert.equal(classifyBudgetSeverity(100, 100), "exhausted");
  assert.equal(classifyBudgetSeverity(120, 100), "exhausted");
  assert.equal(classifyBudgetSeverity(0, 0), "exhausted");

  // Float-drift edge cases
  assert.equal(computeUtilizationPct(29, 100), 29);
  assert.equal(computeUtilizationPct(899_999, 1_000_000), 89.99);
  assert.equal(classifyBudgetSeverity(899_999, 1_000_000), "warn");
  assert.equal(computeUtilizationPct(999_999, 1_000_000), 99.99);
  assert.equal(classifyBudgetSeverity(999_999, 1_000_000), "critical");
  assert.equal(computeUtilizationPct(0, 0), 100);

  // Custom thresholds including fractional percentages
  assert.equal(classifyBudgetSeverity(749, 1_000, { warnPct: 75, criticalPct: 95 }), "ok");
  assert.equal(classifyBudgetSeverity(750, 1_000, { warnPct: 75, criticalPct: 95 }), "warn");
  assert.equal(classifyBudgetSeverity(755, 1_000, { warnPct: 75.5, criticalPct: 95 }), "warn");
  assert.equal(classifyBudgetSeverity(754, 1_000, { warnPct: 75.5, criticalPct: 95 }), "ok");
  // Regression for IEEE-754 multiplication drift (80.18 * 100 === 8018.000000000001)
  assert.equal(classifyBudgetSeverity(8_017, 10_000, { warnPct: 80.18, criticalPct: 95 }), "ok");
  assert.equal(classifyBudgetSeverity(8_018, 10_000, { warnPct: 80.18, criticalPct: 95 }), "warn");
  assert.equal(classifyBudgetSeverity(8_019, 10_000, { warnPct: 80.18, criticalPct: 95 }), "warn");

  assert.throws(() => normalizeBudgetThresholds({ warnPct: 0, criticalPct: 90 }), RangeError);
  assert.throws(() => normalizeBudgetThresholds({ warnPct: 90, criticalPct: 90 }), RangeError);
  assert.throws(() => normalizeBudgetThresholds({ warnPct: 80, criticalPct: 101 }), RangeError);
  assert.throws(() => classifyBudgetSeverity(-1, 100), RangeError);
  assert.throws(() => classifyBudgetSeverity(1.5, 100), RangeError);
  assert.throws(() => validateTelemetryMeterName("founder@example.org"), RangeError);
  assert.throws(() => validateTelemetryMeterName("bad meter"), RangeError);
  assert.throws(() => validateTelemetryMeterName("bad\r\nheader"), RangeError);
  assert.throws(() => validateTelemetryMeterName(""), RangeError);
  assert.throws(() => createResendContactsMeterSpec(10, 1_001), RangeError);
});

test("getFreeTierBudgetSnapshot batches daily/monthly counters, supports usedOverride, and omits PII", async () => {
  const db = createMockD1();
  db.rows.set("neurons\u00002026-12-28", 7_200); // 80% -> warn
  db.rows.set("r2_class_a_ops\u00002026-12", 95_000); // 95% -> critical
  db.rows.set("kv_writes\u00002026-12-28", 900); // 100% -> exhausted

  const snapshot = await getFreeTierBudgetSnapshot(
    db,
    [
      TELEMETRY_METER_PRESETS.workersAiNeurons,
      TELEMETRY_METER_PRESETS.r2ClassAOps,
      TELEMETRY_METER_PRESETS.kvWrites,
      TELEMETRY_METER_PRESETS.d1RowsRead, // missing -> 0
      createResendContactsMeterSpec(475), // usedOverride -> skips D1
    ],
    { now: FIXED_NOW },
  );

  assert.equal(db.snapshotQueries, 1);
  assert.equal(snapshot.generatedAt, FIXED_NOW.toISOString());
  assert.equal(snapshot.overallSeverity, "exhausted");
  assert.equal(snapshot.worstMeter, "kv_writes");
  assert.equal(snapshot.meters.length, 5);
  assert.deepEqual(Object.keys(snapshot).sort(), [
    "generatedAt",
    "meters",
    "overallSeverity",
    "worstMeter",
  ]);
  for (const m of snapshot.meters) {
    assert.deepEqual(Object.keys(m).sort(), [
      "cap",
      "meter",
      "period",
      "remaining",
      "retryAfterSeconds",
      "severity",
      "used",
      "utilizationPct",
      "window",
    ]);
  }
  assert.equal(snapshot.meters[0].severity, "warn");
  assert.equal(snapshot.meters[1].severity, "critical");
  assert.equal(snapshot.meters[1].period, "2026-12");
  assert.equal(snapshot.meters[2].severity, "exhausted");
  assert.equal(snapshot.meters[3].used, 0);
  assert.equal(snapshot.meters[4].meter, "resend_contacts");
  assert.equal(snapshot.meters[4].used, 475);
  assert.equal(snapshot.meters[4].utilizationPct, 50);

  // Tie-break: same severity -> higher utilizationPct -> lower remaining
  const tie = selectTightestBudgetMeter([
    evaluateBudgetMeterSnapshot({ meter: "a", used: 80, cap: 100, now: FIXED_NOW }),
    evaluateBudgetMeterSnapshot({ meter: "b", used: 85, cap: 100, now: FIXED_NOW }),
    evaluateBudgetMeterSnapshot({ meter: "c", used: 85, cap: 100, now: FIXED_NOW }),
  ]);
  assert.equal(tie.meter, "b");

  // Corrupted DB row throws RangeError
  db.rows.set("neurons\u00002026-12-28", -5);
  await assert.rejects(
    () => getFreeTierBudgetSnapshot(db, [TELEMETRY_METER_PRESETS.workersAiNeurons], { now: FIXED_NOW }),
    RangeError,
  );
});

test("createFreeTierGuardMiddleware enforces atomic multi-meter caps, headers, and waitUntil alerts", async () => {
  const db = createMockD1();
  db.rows.set("workers_requests\u00002026-12-28", 79);
  db.rows.set("kv_writes\u00002026-12-28", 8);

  const events = [];
  let handlerCalls = 0;
  let now = new Date("2026-12-28T23:00:00.000Z");

  const mw = createFreeTierGuardMiddleware({
    getDb: () => db,
    meters: [
      { meter: "workers_requests", cap: 100, amount: 1 },
      { meter: "kv_writes", cap: 10, amount: 1 },
    ],
    alertDedupeWindowMs: 60_000,
    now: () => now,
    onThreshold: (ev) => {
      events.push(ev);
      throw new Error("alert sink failure must not break request");
    },
  });

  const wrapped = mw(async () => {
    handlerCalls += 1;
    return new Response("ok", { status: 200 });
  });

  // 1st request: workers_requests -> 80/100 (warn), kv_writes -> 9/10 (critical)
  const ctx1 = createMockCtx();
  const res1 = await wrapped(new Request("https://example.org/api"), {}, ctx1);
  await ctx1.flush();

  assert.equal(res1.status, 200);
  assert.equal(handlerCalls, 1);
  assert.equal(db.reserveQueries, 1);
  assert.equal(db.snapshotQueries, 0, "happy path should require zero extra snapshot queries");
  assert.equal(res1.headers.get("Cache-Control"), "no-store");
  assert.equal(res1.headers.get("RateLimit-Limit"), "10");
  assert.equal(res1.headers.get("RateLimit-Remaining"), "1");
  assert.equal(res1.headers.get("RateLimit-Reset"), "3600");
  assert.equal(
    res1.headers.get("X-Free-Tier-Headroom"),
    formatHeadroomHeader(
      evaluateBudgetMeterSnapshot({ meter: "kv_writes", used: 9, cap: 10, now }),
    ),
  );
  assert.equal(events.length, 2);
  for (const ev of events) {
    assert.deepEqual(Object.keys(ev).sort(), [
      "blocked",
      "cap",
      "meter",
      "period",
      "remaining",
      "retryAfterSeconds",
      "severity",
      "timestamp",
      "used",
      "utilizationPct",
      "window",
    ]);
    assert.equal(ev.blocked, false);
  }

  // 2nd request: workers_requests -> 81 (warn deduped), kv_writes -> 10 (exhausted, NOT deduped)
  const ctx2 = createMockCtx();
  const res2 = await wrapped(new Request("https://example.org/api"), {}, ctx2);
  await ctx2.flush();
  assert.equal(res2.status, 200);
  assert.equal(events.filter((e) => e.meter === "workers_requests").length, 1);
  assert.equal(events.some((e) => e.meter === "kv_writes" && e.severity === "exhausted" && !e.blocked), true);

  // 3rd request: blocked 429, handler NOT called, workers_requests stays 81
  const ctx3 = createMockCtx();
  const res3 = await wrapped(new Request("https://example.org/api"), {}, ctx3);
  await ctx3.flush();
  assert.equal(res3.status, 429);
  assert.equal(handlerCalls, 2);
  assert.equal(db.rows.get("workers_requests\u00002026-12-28"), 81);
  assert.equal(db.rows.get("kv_writes\u00002026-12-28"), 10);
  assert.equal(res3.headers.get("Retry-After"), "3600");
  assert.equal(res3.headers.get("RateLimit-Remaining"), "0");
  assert.equal(events.some((e) => e.meter === "kv_writes" && e.blocked === true), true);

  // D1 outage fails closed with 503 and does not call handler or leak error message
  db.setFailNext(new Error("secret internal d1 error"));
  const res503 = await wrapped(new Request("https://example.org/api"), {}, createMockCtx());
  assert.equal(res503.status, 503);
  assert.equal(handlerCalls, 2);
  const body503 = await res503.text();
  assert.equal(body503.includes("secret internal"), false);

  // Exception thrown by the wrapped handler propagates instead of turning into 503
  const boom = new Error("application handler failure");
  const throwingWrapped = createFreeTierGuardMiddleware({
    getDb: () => db,
    meters: [{ meter: "workers_requests", cap: 100, amount: 1 }],
    now: () => now,
  })(() => {
    throw boom;
  });
  await assert.rejects(
    () => throwingWrapped(new Request("https://example.org/boom"), {}, createMockCtx()),
    (err) => err === boom,
  );
});

test("createFreeTierGuardMiddleware supports check-only meters, empty meters, and 101 passthrough", async () => {
  const db = createMockD1();
  db.rows.set("readonly_gate\u00002026-12-28", 11);

  const checkMw = createFreeTierGuardMiddleware({
    getDb: () => db,
    meters: [
      { meter: "readonly_gate", cap: 10, amount: 0 },
      { meter: "write_meter", cap: 10, amount: 1 },
    ],
    now: () => FIXED_NOW,
  });
  let called = false;
  const blocked = await checkMw(() => {
    called = true;
    return new Response("ok");
  })(new Request("https://example.org/"), {}, createMockCtx());
  assert.equal(blocked.status, 429);
  assert.equal(called, false);
  assert.equal(db.reserveQueries, 0);

  // Empty meters skips D1 completely
  const emptyMw = createFreeTierGuardMiddleware({
    getDb: () => db,
    meters: () => [],
    now: () => FIXED_NOW,
  });
  const emptyRes = await emptyMw(() => new Response("bypass"))(
    new Request("https://example.org/"),
    {},
    createMockCtx(),
  );
  assert.equal(emptyRes.status, 200);
  assert.equal(db.batchCalls, 1);

  // Exception thrown by handler on exempt route (meters: () => []) propagates instead of 503
  const exemptBoom = new Error("exempt handler boom");
  await assert.rejects(
    () =>
      emptyMw(() => {
        throw exemptBoom;
      })(new Request("https://example.org/exempt"), {}, createMockCtx()),
    (err) => err === exemptBoom,
  );

  // 101 response returned as-is
  const wsRes = { status: 101 };
  const passMw = createFreeTierGuardMiddleware({
    getDb: () => db,
    meters: [{ meter: "ws_meter", cap: 10, amount: 1 }],
    now: () => FIXED_NOW,
  });
  const got = await passMw(() => wsRes)(new Request("https://example.org/ws"), {}, createMockCtx());
  assert.equal(got, wsRes);
});

test("createBudgetHealthHandler enforces auth gate, method checks, CORS safety, and zero-PII JSON", async () => {
  const db = createMockD1();
  db.rows.set("neurons\u00002026-12-28", 9_000);

  assert.throws(() => createBudgetHealthHandler({ getDb: () => db }), TypeError);
  assert.throws(() => createBudgetHealthHandler({ authorize: () => true }), TypeError);
  assert.throws(
    () =>
      createBudgetHealthHandler({
        authorize: () => true,
        getDb: () => db,
        corsOrigin: "*",
      }),
    RangeError,
  );

  const handler = createBudgetHealthHandler({
    authorize: (req) => {
      const auth = req.headers.get("authorization");
      if (auth === "Bearer throw") throw new Error("auth boom");
      if (auth === "Bearer forbidden") return { ok: false, status: 403, error: "forbidden" };
      if (auth === "Bearer custom") return new Response("custom-deny", { status: 401 });
      return auth === "Bearer valid-token";
    },
    getDb: () => db,
    meters: [TELEMETRY_METER_PRESETS.workersAiNeurons],
    extraMeters: () => [createResendContactsMeterSpec(95)],
    exhaustedStatus: 429,
    corsOrigin: "https://console.example.org",
    now: () => FIXED_NOW,
  });

  // POST -> 405
  const postRes = await handler(new Request("https://example.org/health", { method: "POST" }), {});
  assert.equal(postRes.status, 405);
  assert.equal(postRes.headers.get("Allow"), "GET, HEAD, OPTIONS");

  // OPTIONS preflight with matching corsOrigin -> 204
  const preflightOk = await handler(
    new Request("https://example.org/health", {
      method: "OPTIONS",
      headers: { origin: "https://console.example.org" },
    }),
    {},
  );
  assert.equal(preflightOk.status, 204);
  assert.equal(preflightOk.headers.get("Access-Control-Allow-Origin"), "https://console.example.org");
  assert.equal(preflightOk.headers.get("Access-Control-Allow-Methods"), "GET, HEAD, OPTIONS");
  assert.equal(preflightOk.headers.get("Access-Control-Allow-Headers"), "Authorization");
  assert.equal(preflightOk.headers.get("Vary"), "Origin");

  // OPTIONS preflight with unmatched origin -> 403
  const preflightBad = await handler(
    new Request("https://example.org/health", {
      method: "OPTIONS",
      headers: { origin: "https://evil.example.org" },
    }),
    {},
  );
  assert.equal(preflightBad.status, 403);

  // Unauthenticated -> 401
  const unauthRes = await handler(new Request("https://example.org/health"), {});
  assert.equal(unauthRes.status, 401);
  assert.equal(unauthRes.headers.get("Cache-Control"), "no-store");

  // Forbidden -> 403
  const forbRes = await handler(
    new Request("https://example.org/health", { headers: { authorization: "Bearer forbidden" } }),
    {},
  );
  assert.equal(forbRes.status, 403);

  // Custom Response -> security headers added
  const customRes = await handler(
    new Request("https://example.org/health", { headers: { authorization: "Bearer custom" } }),
    {},
  );
  assert.equal(customRes.status, 401);
  assert.equal(customRes.headers.get("X-Content-Type-Options"), "nosniff");

  // Auth exception -> fail closed 503
  const authErrRes = await handler(
    new Request("https://example.org/health", { headers: { authorization: "Bearer throw" } }),
    {},
  );
  assert.equal(authErrRes.status, 503);

  // Authenticated GET with exhausted meter -> configured 429 status and zero-PII payload
  const okRes = await handler(
    new Request("https://example.org/health", { headers: { authorization: "Bearer valid-token" } }),
    {},
  );
  assert.equal(okRes.status, 429);
  assert.equal(okRes.headers.get("Access-Control-Allow-Origin"), "https://console.example.org");
  assert.equal(okRes.headers.get("Cache-Control"), "no-store");
  assert.equal(okRes.headers.get("X-Content-Type-Options"), "nosniff");
  assert.ok(okRes.headers.get("X-Free-Tier-Headroom")?.startsWith("meter=neurons; severity=exhausted;"));
  const body = await okRes.json();
  assert.equal(body.ok, false);
  assert.equal(body.status, "exhausted");
  assert.equal(body.worstMeter, "neurons");
  assert.deepEqual(body.summary, { total: 2, ok: 1, warn: 0, critical: 0, exhausted: 1 });
  assert.deepEqual(Object.keys(body).sort(), [
    "generatedAt",
    "meters",
    "ok",
    "status",
    "summary",
    "worstMeter",
  ]);

  // Authenticated HEAD -> empty body
  const headRes = await handler(
    new Request("https://example.org/health", {
      method: "HEAD",
      headers: { authorization: "Bearer valid-token" },
    }),
    {},
  );
  assert.equal(headRes.status, 429);
  assert.equal(await headRes.text(), "");

  // D1 outage -> fail closed 503
  db.setFailNext(new Error("d1 down"));
  const outRes = await handler(
    new Request("https://example.org/health", { headers: { authorization: "Bearer valid-token" } }),
    {},
  );
  assert.equal(outRes.status, 503);
});
