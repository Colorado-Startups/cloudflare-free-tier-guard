// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { ARTIFACTS_SPEND_METERS } from "../../dist/packages/artifacts/index.js";
import {
  CLOUDFLARE_FREE_TIER_LIMITS,
  RESEND_FREE_TIER_LIMITS,
} from "../../dist/packages/core/index.js";
import { DURABLE_OBJECT_SPEND_METERS } from "../../dist/packages/durable-objects/index.js";
import { PLATFORM_SPEND_METERS } from "../../dist/packages/platform/index.js";
import {
  DEFAULT_CRITICAL_THRESHOLD_PCT,
  DEFAULT_MIDDLEWARE_REQUEST_METERS,
  DEFAULT_WARN_THRESHOLD_PCT,
  FREE_TIER_METER_PRESETS,
  MAX_SNAPSHOT_METERS,
  SEVERITY_RANK,
  TELEMETRY_SPEND_COUNTERS_MIGRATION_SQL,
  TELEMETRY_SPEND_METERS,
  applyBudgetHeaders,
  createBudgetHealthHandler,
  createDefaultFreeTierMeters,
  createFreeTierGuardMiddleware,
  evaluateMeterBudget,
  formatFreeTierHeadroomHeader,
  getFreeTierBudgetSnapshot,
  secondsUntilUtcNextMonth,
  selectMostConstrainedMeter,
} from "../../dist/packages/telemetry/index.js";

const FIXED_NOW = new Date("2026-12-28T23:00:00.000Z"); // 3600s until UTC midnight; 262800s until 2027-01-01T00:00:00Z

function createMockD1Database(initialRows = [], options = {}) {
  const rows = new Map(initialRows.map(([m, p, u]) => [`${m}\u0000${p}`, u]));
  const slotRows = options.slotRows ?? [];
  const suppressionCount = options.suppressionCount ?? 0;
  let batchQueries = 0;

  function queryRowsForSpend(payload) {
    const items = JSON.parse(payload);
    const out = [];
    for (const item of items) {
      const key = `${item.m}\u0000${item.p}`;
      if (rows.has(key)) {
        out.push({ meter: item.m, period: item.p, used: rows.get(key) });
      }
    }
    return out;
  }

  return {
    rows,
    get batchQueries() {
      return batchQueries;
    },
    prepare(query) {
      const normalized = query.trim();
      const makeBound = (values) => ({
        _query: normalized,
        _values: values,
        async first() {
          if (normalized.startsWith("SELECT used FROM spend_counters")) {
            const [meter, period] = values;
            const key = `${meter}\u0000${period}`;
            if (!rows.has(key)) return null;
            return { used: rows.get(key) };
          }
          if (normalized.startsWith("INSERT INTO spend_counters")) {
            const [meter, period, amount, limit] = values;
            const key = `${meter}\u0000${period}`;
            const used = rows.get(key) ?? 0;
            if (used + amount > limit) return null;
            const next = used + amount;
            rows.set(key, next);
            return { used: next };
          }
          if (normalized.includes("FROM resend_contact_slots WHERE status = 'synced'")) {
            return { n: slotRows.filter((s) => s.status === "synced").length };
          }
          if (normalized.includes("FROM resend_contact_slots WHERE status = 'reserving'")) {
            return { n: slotRows.filter((s) => s.status === "reserving").length };
          }
          if (normalized.includes("FROM email_suppressions")) {
            return { n: suppressionCount };
          }
          if (normalized.includes("sqlite_master")) {
            return null;
          }
          throw new Error(`Unexpected first() SQL: ${query}`);
        },
        async all() {
          return { results: [] };
        },
        async run() {
          return { meta: { changes: 0 } };
        },
      });
      return {
        bind(...values) {
          return makeBound(values);
        },
        first() {
          return makeBound([]).first();
        },
        all() {
          return makeBound([]).all();
        },
        run() {
          return makeBound([]).run();
        },
      };
    },
    async batch(statements) {
      batchQueries += 1;
      const stmt = statements[0];
      if (stmt._query.startsWith("WITH req(meter, period) AS")) {
        return [{ results: queryRowsForSpend(stmt._values[0]) }];
      }
      if (stmt._query.startsWith("WITH req(meter, period, amount, lim) AS")) {
        const items = JSON.parse(stmt._values[0]);
        for (const item of items) {
          const key = `${item.m}\u0000${item.p}`;
          const used = rows.get(key) ?? 0;
          if (used > item.l - item.a) {
            return [{ results: [] }];
          }
        }
        const updated = [];
        for (const item of items) {
          const key = `${item.m}\u0000${item.p}`;
          const next = (rows.get(key) ?? 0) + item.a;
          rows.set(key, next);
          updated.push({ meter: item.m, period: item.p, used: next });
        }
        return [{ results: updated }];
      }
      throw new Error(`Unexpected batch SQL: ${stmt._query}`);
    },
  };
}

function createMockR2Bucket(sizes) {
  return {
    async list() {
      return {
        objects: sizes.map((size, idx) => ({
          key: `private-user-email-${idx}@example.org/file-${idx}.bin`,
          size,
          etag: `etag-${idx}`,
        })),
        truncated: false,
      };
    },
    async head() {
      return null;
    },
    async get() {
      return null;
    },
    async put() {
      throw new Error("not implemented");
    },
    async delete() {
      throw new Error("not implemented");
    },
  };
}

function createMockDoStorage(counters, databaseSize = 16_384) {
  const map = new Map(counters);
  return {
    sql: {
      databaseSize,
      exec(query, ...bindings) {
        if (query.startsWith("CREATE TABLE")) {
          return { toArray: () => [] };
        }
        if (query.startsWith("SELECT used FROM spend_counters")) {
          const [meter, period] = bindings;
          const key = `${meter}\u0000${period}`;
          return { toArray: () => (map.has(key) ? [{ used: map.get(key) }] : []) };
        }
        throw new Error(`Unexpected DO SQL: ${query}`);
      },
    },
  };
}

function createWaitUntilCollector() {
  const pending = [];
  return {
    ctx: {
      waitUntil(promise) {
        pending.push(promise);
      },
    },
    async flush() {
      await Promise.all(pending);
    },
    get count() {
      return pending.length;
    },
  };
}

test("telemetry constants and presets are deeply frozen and aligned with shipped modules", () => {
  assert.equal(Object.isFrozen(TELEMETRY_SPEND_METERS), true);
  assert.equal(Object.isFrozen(SEVERITY_RANK), true);
  assert.equal(Object.isFrozen(FREE_TIER_METER_PRESETS), true);
  assert.equal(Object.isFrozen(DEFAULT_MIDDLEWARE_REQUEST_METERS), true);
  assert.equal(DEFAULT_WARN_THRESHOLD_PCT, 80);
  assert.equal(DEFAULT_CRITICAL_THRESHOLD_PCT, 90);
  assert.equal(MAX_SNAPSHOT_METERS, 100);
  assert.equal(typeof TELEMETRY_SPEND_COUNTERS_MIGRATION_SQL, "string");

  assert.equal(TELEMETRY_SPEND_METERS.doRequests, DURABLE_OBJECT_SPEND_METERS.requests);
  assert.equal(TELEMETRY_SPEND_METERS.artifactsOps, ARTIFACTS_SPEND_METERS.dailyOps);
  assert.equal(TELEMETRY_SPEND_METERS.kvWrites, PLATFORM_SPEND_METERS.kvWrites);
  assert.equal(
    FREE_TIER_METER_PRESETS.workersAi[0].hardLimit,
    CLOUDFLARE_FREE_TIER_LIMITS.workersAi.neuronsPerDay,
  );
  assert.equal(
    FREE_TIER_METER_PRESETS.resend[0].cap,
    RESEND_FREE_TIER_LIMITS.safeContactCap,
  );

  const defaultMeters = createDefaultFreeTierMeters();
  assert.ok(defaultMeters.every((m) => m.source === "spend_counters"));

  const allMeters = createDefaultFreeTierMeters({
    includeResendContacts: true,
    includeR2Buckets: true,
    includeDurableObjectSql: true,
  });
  const modules = new Set(allMeters.map((m) => m.module));
  assert.deepEqual(
    [...modules].sort(),
    ["artifacts", "backup", "durable-objects", "platform", "resend", "workers-ai"],
  );

  assert.throws(
    () => createDefaultFreeTierMeters({ capOverrides: { neurons: 99_999 } }),
    RangeError,
  );
});

test("evaluateMeterBudget computes exact BigInt threshold transitions and UTC month rollovers", () => {
  const belowWarn = evaluateMeterBudget({
    meter: "neurons",
    period: "2026-12-28",
    periodKind: "day",
    used: 7_199,
    cap: 9_000,
    now: FIXED_NOW,
  });
  assert.equal(belowWarn.severity, "ok");
  assert.equal(belowWarn.utilizationPct, 79.98);
  assert.equal(belowWarn.remaining, 1_801);
  assert.equal(belowWarn.retryAfterSeconds, 0);

  const atWarn = evaluateMeterBudget({
    meter: "neurons",
    period: "2026-12-28",
    periodKind: "day",
    used: 7_200,
    cap: 9_000,
    now: FIXED_NOW,
  });
  assert.equal(atWarn.severity, "warn");
  assert.equal(atWarn.utilizationPct, 80);

  const belowCritical = evaluateMeterBudget({
    meter: "neurons",
    period: "2026-12-28",
    periodKind: "day",
    used: 8_099,
    cap: 9_000,
    now: FIXED_NOW,
  });
  assert.equal(belowCritical.severity, "warn");
  assert.equal(belowCritical.utilizationPct, 89.98);

  const atCritical = evaluateMeterBudget({
    meter: "neurons",
    period: "2026-12-28",
    periodKind: "day",
    used: 8_100,
    cap: 9_000,
    now: FIXED_NOW,
  });
  assert.equal(atCritical.severity, "critical");
  assert.equal(atCritical.utilizationPct, 90);

  const oneLeft = evaluateMeterBudget({
    meter: "neurons",
    period: "2026-12-28",
    periodKind: "day",
    used: 8_999,
    cap: 9_000,
    now: FIXED_NOW,
  });
  assert.equal(oneLeft.severity, "critical");
  assert.equal(oneLeft.remaining, 1);
  assert.ok(oneLeft.utilizationPct < 100);

  const exhausted = evaluateMeterBudget({
    meter: "neurons",
    period: "2026-12-28",
    periodKind: "day",
    used: 9_000,
    cap: 9_000,
    now: FIXED_NOW,
  });
  assert.equal(exhausted.severity, "exhausted");
  assert.equal(exhausted.remaining, 0);
  assert.equal(exhausted.utilizationPct, 100);
  assert.equal(exhausted.retryAfterSeconds, 3_600);

  const zeroCap = evaluateMeterBudget({
    meter: "neurons",
    period: "2026-12-28",
    periodKind: "day",
    used: 0,
    cap: 0,
    now: FIXED_NOW,
  });
  assert.equal(zeroCap.severity, "exhausted");
  assert.equal(zeroCap.remaining, 0);

  // 2026-12-28T23:00:00Z -> 2027-01-01T00:00:00Z = 3 days + 1 hour = 262,800s
  assert.equal(secondsUntilUtcNextMonth(FIXED_NOW), 262_800);
  const monthly = evaluateMeterBudget({
    meter: "r2_class_a_ops",
    period: "2026-12",
    periodKind: "month",
    used: 100_000,
    cap: 100_000,
    now: FIXED_NOW,
  });
  assert.equal(monthly.resetAfterSeconds, 262_800);
  assert.equal(monthly.retryAfterSeconds, 262_800);

  // Custom decimal threshold (avoids float drift where (285 / 1000) * 100 === 28.499999999999996)
  const decimalExact = evaluateMeterBudget({
    meter: "kv_writes",
    period: "2026-12-28",
    periodKind: "day",
    used: 285,
    cap: 1_000,
    warnPct: 28.5,
    criticalPct: 75,
    now: FIXED_NOW,
  });
  assert.equal(decimalExact.severity, "warn");

  // Custom thresholds
  const custom = evaluateMeterBudget({
    meter: "kv_writes",
    period: "2026-12-28",
    periodKind: "day",
    used: 500,
    cap: 1_000,
    warnPct: 50,
    criticalPct: 75,
    now: FIXED_NOW,
  });
  assert.equal(custom.severity, "warn");
});

test("getFreeTierBudgetSnapshot reads all 6 modules + gauges with zero PII and validates fail-closed", async () => {
  const db = createMockD1Database(
    [
      ["neurons", "2026-12-28", 7_200], // 80% warn
      ["artifacts_ops", "2026-12-28", 810], // 90% critical
      ["kv_writes", "2026-12-28", 100], // ok
      ["workflow_steps", "2026-12-28", 2_700], // exhausted
      ["do_requests", "2026-12-28", 9_000], // ok
      ["r2_class_a_ops", "2026-12", 1_000], // ok
    ],
    {
      slotRows: [{ status: "synced" }, { status: "reserving" }],
      suppressionCount: 1,
    },
  );
  const r2Bucket = createMockR2Bucket([1_000, 2_500]);
  const doStorage = createMockDoStorage([], 32_768);

  const meters = [
    ...createDefaultFreeTierMeters({
      includeResendContacts: true,
      includeR2Buckets: true,
      includeDurableObjectSql: true,
    }),
    { meter: "custom_gauge", cap: 100, periodKind: "total", source: "gauge", used: 50 },
  ];

  const snapshot = await getFreeTierBudgetSnapshot(db, meters, {
    now: FIXED_NOW,
    resendSlotMode: "standalone",
    r2Buckets: [r2Bucket],
    durableObjectStorage: doStorage,
  });

  assert.equal(db.batchQueries, 1); // Single batched json_each query for all spend_counters meters
  assert.equal(snapshot.severity, "exhausted");
  assert.equal(snapshot.exhausted, true);
  assert.equal(snapshot.retryAfterSeconds, 3_600);
  assert.equal(snapshot.summary.exhausted, 1);
  assert.equal(snapshot.summary.critical, 1);
  assert.equal(snapshot.summary.warn, 1);

  const byMeter = new Map(snapshot.meters.map((m) => [m.meter, m]));
  assert.equal(byMeter.get("resend_contacts").used, 2);
  assert.equal(byMeter.get("r2_storage_bytes").used, 3_500);
  assert.equal(byMeter.get("do_storage_bytes").used, 32_768);
  assert.equal(byMeter.get("custom_gauge").used, 50);

  // Zero PII check: object key containing email must never appear in snapshot JSON
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes("private-user-email"), false);
  assert.equal(serialized.includes("@example.org"), false);

  // Fail-closed validation checks
  await assert.rejects(() => getFreeTierBudgetSnapshot(db, [], { now: FIXED_NOW }), RangeError);
  await assert.rejects(
    () =>
      getFreeTierBudgetSnapshot(db, [
        { meter: "bad\r\nheader", cap: 10 },
      ]),
    RangeError,
  );
  await assert.rejects(
    () =>
      getFreeTierBudgetSnapshot(db, [
        { meter: "neurons", cap: 10 },
        { meter: "neurons", cap: 10 },
      ]),
    RangeError,
  );
  await assert.rejects(
    () =>
      getFreeTierBudgetSnapshot(db, [
        { meter: "neurons", cap: 10, warnPct: 95, criticalPct: 80 },
      ]),
    RangeError,
  );
  await assert.rejects(
    () =>
      getFreeTierBudgetSnapshot(db, [
        { meter: "neurons", cap: 10_001, hardLimit: 10_000 },
      ]),
    RangeError,
  );
  await assert.rejects(
    () =>
      getFreeTierBudgetSnapshot(null, [{ meter: "neurons", cap: 10 }]),
    RangeError,
  );
  await assert.rejects(
    () =>
      getFreeTierBudgetSnapshot(db, [
        { meter: "r2_storage_bytes", cap: 100, source: "r2_buckets" },
      ]),
    RangeError,
  );
  await assert.rejects(
    () =>
      getFreeTierBudgetSnapshot(db, [
        { meter: "do_storage_bytes", cap: 100, source: "do_sql" },
      ]),
    RangeError,
  );
  const corruptDb = createMockD1Database([["neurons", "2026-12-28", -5]]);
  await assert.rejects(
    () => getFreeTierBudgetSnapshot(corruptDb, [{ meter: "neurons", cap: 10 }], { now: FIXED_NOW }),
    RangeError,
  );
});

test("createFreeTierGuardMiddleware attaches headers, short-circuits 429, and dispatches non-blocking alerts", async () => {
  const db = createMockD1Database([["workers_requests", "2026-12-28", 7]]);
  const events = [];
  let handlerCalls = 0;

  const middleware = createFreeTierGuardMiddleware({
    db,
    now: () => FIXED_NOW,
    requestMeters: [
      { meter: "workers_requests", amount: 1, cap: 10, hardLimit: 100, periodKind: "day" },
    ],
    onlyOnSeverityTransition: true,
    onThreshold: async (event) => {
      events.push(event);
      if (event.severity === "warn") {
        throw new Error("operator webhook transient failure");
      }
    },
  });

  const wrapped = middleware(async () => {
    handlerCalls += 1;
    return new Response("ok", { status: 200 });
  });

  const w1 = createWaitUntilCollector();
  const r1 = await wrapped(
    new Request("https://example.org/chat?email=secret@example.org", {
      headers: { Authorization: "Bearer secret-token" },
    }),
    {},
    w1.ctx,
  );
  await w1.flush();
  assert.equal(r1.status, 200);
  assert.equal(handlerCalls, 1);
  assert.equal(r1.headers.get("Cache-Control"), "no-store");
  assert.equal(r1.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(r1.headers.get("RateLimit-Limit"), "10");
  assert.equal(r1.headers.get("RateLimit-Remaining"), "2");
  assert.equal(r1.headers.get("RateLimit-Reset"), "3600");
  assert.equal(r1.headers.get("Retry-After"), null);
  assert.equal(
    r1.headers.get("X-Free-Tier-Headroom"),
    "meter=workers_requests; remaining=2; cap=10; pct=80; severity=warn",
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].severity, "warn");
  assert.equal(events[0].blocked, false);
  assert.equal(JSON.stringify(events[0]).includes("secret@example.org"), false);
  assert.equal(JSON.stringify(events[0]).includes("secret-token"), false);

  // Next request reaches 9/10 -> critical transition fires
  const w2 = createWaitUntilCollector();
  const r2 = await wrapped(new Request("https://example.org/chat"), {}, w2.ctx);
  await w2.flush();
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("RateLimit-Remaining"), "1");
  assert.equal(events.length, 2);
  assert.equal(events[1].severity, "critical");

  // Next request reaches 10/10 -> exhausted allowed, transition fires, NO Retry-After on 200 OK
  const w3 = createWaitUntilCollector();
  const r3 = await wrapped(new Request("https://example.org/chat"), {}, w3.ctx);
  await w3.flush();
  assert.equal(r3.status, 200);
  assert.equal(r3.headers.get("RateLimit-Remaining"), "0");
  assert.equal(r3.headers.get("Retry-After"), null);
  assert.equal(events.length, 3);
  assert.equal(events[2].severity, "exhausted");
  assert.equal(events[2].blocked, false);

  // Next request exceeds cap -> 429 short-circuit without calling handler, blocked alert fires once
  const w4 = createWaitUntilCollector();
  const r4 = await wrapped(new Request("https://example.org/chat"), {}, w4.ctx);
  await w4.flush();
  assert.equal(r4.status, 429);
  assert.equal(handlerCalls, 3);
  assert.equal(r4.headers.get("Retry-After"), "3600");
  assert.equal(r4.headers.get("Cache-Control"), "no-store");
  assert.equal(events.length, 4);
  assert.equal(events[3].blocked, true);
  assert.equal(events[3].blockedMeter, "workers_requests");

  // Repeated blocked 429 request respects onlyOnSeverityTransition (no alert flood)
  const w5 = createWaitUntilCollector();
  const r5 = await wrapped(new Request("https://example.org/chat"), {}, w5.ctx);
  await w5.flush();
  assert.equal(r5.status, 429);
  assert.equal(events.length, 4);
});

test("middleware enforceAdditionalMeters blocks before charging requestMeters and respects 101", async () => {
  const db = createMockD1Database([
    ["workers_requests", "2026-12-28", 1],
    ["neurons", "2026-12-28", 9_000],
  ]);
  let called = false;
  const wrapped = createFreeTierGuardMiddleware({
    db,
    now: () => FIXED_NOW,
    requestMeters: [{ meter: "workers_requests", amount: 1, cap: 100 }],
    additionalMeters: [{ meter: "neurons", cap: 9_000 }],
    enforceAdditionalMeters: true,
  })(async () => {
    called = true;
    return new Response("ok");
  });

  const denied = await wrapped(new Request("https://example.org/"), {});
  assert.equal(denied.status, 429);
  assert.equal(called, false);
  // workers_requests must stay untouched at 1
  assert.equal(db.rows.get("workers_requests\u00002026-12-28"), 1);

  // Multi-unit request where used < cap but used + amount > cap still gets positive Retry-After
  const partialDb = createMockD1Database([["neurons", "2026-12-28", 8]]);
  const partialWrapped = createFreeTierGuardMiddleware({
    db: partialDb,
    now: () => FIXED_NOW,
    requestMeters: [{ meter: "neurons", amount: 5, cap: 10 }],
  })(async () => new Response("ok"));
  const partialDenied = await partialWrapped(new Request("https://example.org/"), {});
  assert.equal(partialDenied.status, 429);
  assert.equal(partialDenied.headers.get("Retry-After"), "3600");

  // Duplicate meter in requestMeters + additionalMeters keeps tighter cap (Math.min)
  const dupDb = createMockD1Database([["workers_requests", "2026-12-28", 4]]);
  const dupWrapped = createFreeTierGuardMiddleware({
    db: dupDb,
    now: () => FIXED_NOW,
    requestMeters: [{ meter: "workers_requests", amount: 1, cap: 100 }],
    additionalMeters: [{ meter: "workers_requests", cap: 5 }],
  })(async () => new Response("ok"));
  const dupRes = await dupWrapped(new Request("https://example.org/"), {});
  assert.equal(dupRes.status, 200);
  assert.equal(dupRes.headers.get("RateLimit-Limit"), "5");
  assert.equal(dupRes.headers.get("RateLimit-Remaining"), "0");
  assert.equal(dupRes.headers.get("Retry-After"), null);

  // applyBudgetHeaders leaves 101 untouched
  const fakeUpgrade = { status: 101 };
  assert.equal(applyBudgetHeaders(fakeUpgrade, null), fakeUpgrade);

  const best = selectMostConstrainedMeter(
    await getFreeTierBudgetSnapshot(
      createMockD1Database([
        ["neurons", "2026-12-28", 4_500], // 50%
        ["kv_writes", "2026-12-28", 720], // 80%
      ]),
      [
        { meter: "neurons", cap: 9_000 },
        { meter: "kv_writes", cap: 900 },
      ],
      { now: FIXED_NOW },
    ),
  );
  assert.equal(best.meter, "kv_writes");
  assert.equal(
    formatFreeTierHeadroomHeader(best),
    "meter=kv_writes; remaining=180; cap=900; pct=80; severity=warn",
  );
});

test("createBudgetHealthHandler enforces caller auth, returns module rollups, and handles HEAD/405", async () => {
  assert.throws(() => createBudgetHealthHandler({ meters: [] }), RangeError);

  const db = createMockD1Database(
    [
      ["neurons", "2026-12-28", 900],
      ["artifacts_ops", "2026-12-28", 810],
      ["kv_writes", "2026-12-28", 900],
      ["do_requests", "2026-12-28", 0],
      ["r2_class_a_ops", "2026-12", 0],
    ],
    { slotRows: [{ status: "synced" }] },
  );

  const handler = createBudgetHealthHandler({
    db,
    now: () => FIXED_NOW,
    exhaustedStatus: 503,
    authorize: (req) =>
      req.headers.get("authorization") === "Bearer operator-ok"
        ? { ok: true }
        : { ok: false, status: 401, error: "unauthorized" },
    meters: createDefaultFreeTierMeters({
      includeResendContacts: true,
      includeR2Buckets: true,
      includeDurableObjectSql: true,
    }),
    snapshotOptions: {
      resendSlotMode: "standalone",
      r2Buckets: [createMockR2Bucket([512])],
      durableObjectStorage: createMockDoStorage([], 4_096),
    },
  });

  const badMethod = await handler(
    new Request("https://example.org/health", { method: "POST" }),
    {},
  );
  assert.equal(badMethod.status, 405);
  assert.equal(badMethod.headers.get("Allow"), "GET, HEAD");

  const unauth = await handler(new Request("https://example.org/health"), {});
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get("Cache-Control"), "no-store");
  assert.equal(unauth.headers.get("X-Content-Type-Options"), "nosniff");

  const authed = await handler(
    new Request("https://example.org/health", {
      headers: { authorization: "Bearer operator-ok" },
    }),
    {},
  );
  assert.equal(authed.status, 503);
  assert.equal(authed.headers.get("Retry-After"), "3600");
  assert.equal(authed.headers.get("Referrer-Policy"), "no-referrer");
  assert.equal(authed.headers.get("X-Frame-Options"), "DENY");
  const body = await authed.json();
  assert.equal(body.ok, false);
  assert.equal(body.status, "exhausted");
  assert.equal(body.costUsd, 0);
  assert.equal(body.modules.artifacts.severity, "critical");
  assert.equal(body.modules.platform.exhausted, true);
  assert.equal(body.modules.resend.meterCount, 3);
  assert.equal(body.modules.backup.meterCount, 3);
  assert.equal(body.modules["durable-objects"].meterCount, 6);
  assert.equal(body.modules["workers-ai"].meterCount, 1);

  const head = await handler(
    new Request("https://example.org/health", {
      method: "HEAD",
      headers: { authorization: "Bearer operator-ok" },
    }),
    {},
  );
  assert.equal(head.status, 503);
  assert.equal(await head.text(), "");

  // Default exhaustedStatus: 200 must NOT emit Retry-After
  const okStatusHealth = createBudgetHealthHandler({
    db,
    now: () => FIXED_NOW,
    authorize: () => ({ ok: true }),
    meters: [{ meter: "kv_writes", cap: 900 }],
  });
  const okExhausted = await okStatusHealth(new Request("https://example.org/health"), {});
  assert.equal(okExhausted.status, 200);
  assert.equal(okExhausted.headers.get("Retry-After"), null);
});
