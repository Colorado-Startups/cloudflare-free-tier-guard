// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { CLOUDFLARE_FREE_TIER_LIMITS } from "../../dist/packages/core/index.js";
import {
  D1_FREE_TIER_LIMITS,
  KV_FREE_TIER_LIMITS,
  MULTI_WORKER_ROOM_BUDGET_PRESET,
  MULTI_WORKER_ROOM_ROLES,
  PLATFORM_SPEND_COUNTERS_MIGRATION_SQL,
  PLATFORM_SPEND_METERS,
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
} from "../../dist/packages/platform/index.js";

const FIXED_NOW = new Date("2026-12-28T23:00:00.000Z"); // 3600s until UTC midnight

function createMockD1Database() {
  const rows = new Map();
  return {
    rows,
    prepare(query) {
      const normalized = query.trim();
      return {
        bind(...values) {
          return {
            _query: normalized,
            _values: values,
            async first() {
              if (normalized.startsWith("INSERT INTO spend_counters")) {
                const [meter, period, amount, limit] = values;
                const key = `${meter}\u0000${period}`;
                const used = rows.get(key) ?? 0;
                if (used + amount > limit) return null;
                const next = used + amount;
                rows.set(key, next);
                return { used: next };
              }
              if (normalized.startsWith("SELECT used FROM spend_counters")) {
                const [meter, period] = values;
                const key = `${meter}\u0000${period}`;
                if (!rows.has(key)) return null;
                return { used: rows.get(key) };
              }
              throw new Error(`Unexpected first() SQL: ${query}`);
            },
            async run() {
              throw new Error(`Unexpected run() SQL: ${query}`);
            },
          };
        },
        async first() {
          throw new Error(`Unexpected unbound first() SQL: ${query}`);
        },
        async run() {
          throw new Error(`Unexpected unbound run() SQL: ${query}`);
        },
      };
    },
    async batch(statements) {
      if (statements.length !== 1) {
        throw new Error(`Expected single atomic batch statement, got ${statements.length}`);
      }
      const stmt = statements[0];
      if (!stmt._query.startsWith("WITH req(meter, period, amount, lim) AS")) {
        throw new Error(`Unexpected batch SQL: ${stmt._query}`);
      }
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
    },
  };
}

test("platform constants and PLATFORM_SPEND_METERS are frozen and aligned with core limits", () => {
  assert.equal(KV_FREE_TIER_LIMITS, CLOUDFLARE_FREE_TIER_LIMITS.kv);
  assert.equal(D1_FREE_TIER_LIMITS, CLOUDFLARE_FREE_TIER_LIMITS.d1);
  assert.equal(WORKFLOWS_FREE_TIER_LIMITS, CLOUDFLARE_FREE_TIER_LIMITS.workflows);
  assert.equal(WORKERS_FREE_TIER_LIMITS, CLOUDFLARE_FREE_TIER_LIMITS.workers);
  assert.equal(Object.isFrozen(PLATFORM_SPEND_METERS), true);
  assert.ok(PLATFORM_SPEND_COUNTERS_MIGRATION_SQL.includes("CREATE TABLE IF NOT EXISTS spend_counters"));
  assert.deepEqual(PLATFORM_SPEND_METERS, {
    kvReads: "kv_reads",
    kvWrites: "kv_writes",
    kvDeletes: "kv_deletes",
    kvLists: "kv_lists",
    d1RowsRead: "d1_rows_read",
    d1RowsWritten: "d1_rows_written",
    workflowSteps: "workflow_steps",
    workersRequests: "workers_requests",
  });
});

test("evaluateKvDailyGuard checks all 10 metrics, 1s retry-after on hot-key writes, and fails closed", () => {
  const ok = evaluateKvDailyGuard({
    usedReads: 89_999,
    requestedReads: 1,
    usedWrites: 899,
    requestedWrites: 1,
    sameKeyWritesInCurrentSecond: 0,
    requestedSameKeyWrites: 1,
    usedDeletes: 899,
    requestedDeletes: 1,
    usedLists: 899,
    requestedLists: 1,
    storedBytes: 899_999_900,
    requestedStorageBytes: 100,
    namespaceCount: 899,
    requestedNamespaces: 1,
    keyBytes: 512,
    valueBytes: 26_214_400,
    metadataBytes: 1_024,
    now: FIXED_NOW,
  });
  assert.deepEqual(ok, {
    allowed: true,
    status: 200,
    breachedMetric: null,
    breachedMetrics: [],
    remaining: {
      readsPerDay: 1,
      writesPerDay: 1,
      deletesPerDay: 1,
      listsPerDay: 1,
      storageBytes: 100,
      namespaces: 1,
    },
    retryAfterSeconds: 0,
  });

  // Single-unit breach for each of the 10 metrics
  const breachCases = [
    ["reads_per_day", { usedReads: 90_000, requestedReads: 1 }, 3_600],
    ["writes_per_day", { usedWrites: 900, requestedWrites: 1 }, 3_600],
    [
      "writes_per_second_per_key",
      { sameKeyWritesInCurrentSecond: 1, requestedSameKeyWrites: 1 },
      1,
    ],
    ["deletes_per_day", { usedDeletes: 900, requestedDeletes: 1 }, 3_600],
    ["lists_per_day", { usedLists: 900, requestedLists: 1 }, 3_600],
    ["storage_bytes", { storedBytes: 900_000_000, requestedStorageBytes: 1 }, 3_600],
    ["namespaces", { namespaceCount: 900, requestedNamespaces: 1 }, 3_600],
    ["key_bytes", { keyBytes: 513 }, 3_600],
    ["value_bytes", { valueBytes: 26_214_401 }, 3_600],
    ["metadata_bytes", { metadataBytes: 1_025 }, 3_600],
  ];
  for (const [metric, input, expectedRetry] of breachCases) {
    const res = evaluateKvDailyGuard({ ...input, now: FIXED_NOW });
    assert.equal(res.allowed, false, metric);
    assert.equal(res.status, 429, metric);
    assert.equal(res.breachedMetric, metric);
    assert.deepEqual(res.breachedMetrics, [metric]);
    assert.equal(res.retryAfterSeconds, expectedRetry, metric);
  }

  // Deterministic multi-breach ordering + daily retry-after takes precedence over 1s
  const multi = evaluateKvDailyGuard({
    usedReads: 90_001,
    usedWrites: 901,
    sameKeyWritesInCurrentSecond: 1,
    requestedSameKeyWrites: 1,
    usedDeletes: 901,
    usedLists: 901,
    storedBytes: 900_000_001,
    namespaceCount: 901,
    keyBytes: 513,
    valueBytes: 26_214_401,
    metadataBytes: 1_025,
    now: FIXED_NOW,
  });
  assert.deepEqual(multi.breachedMetrics, [
    "reads_per_day",
    "writes_per_day",
    "writes_per_second_per_key",
    "deletes_per_day",
    "lists_per_day",
    "storage_bytes",
    "namespaces",
    "key_bytes",
    "value_bytes",
    "metadata_bytes",
  ]);
  assert.equal(multi.retryAfterSeconds, 3_600);
  assert.equal(multi.remaining.writesPerDay, 0);
  assert.equal(multi.remaining.storageBytes, 0);
  assert.equal(multi.remaining.namespaces, 0);

  // Custom caps up to hard limits allowed
  const hardOk = evaluateKvDailyGuard({
    usedReads: 100_000,
    usedWrites: 1_000,
    usedDeletes: 1_000,
    usedLists: 1_000,
    storedBytes: 1_000_000_000,
    namespaceCount: 1_000,
    caps: {
      readsPerDay: 100_000,
      writesPerDay: 1_000,
      deletesPerDay: 1_000,
      listsPerDay: 1_000,
      storageBytes: 1_000_000_000,
      namespaces: 1_000,
    },
  });
  assert.equal(hardOk.allowed, true);

  // Caps above Free Tier hard limits throw RangeError
  for (const badCap of [
    { readsPerDay: 100_001 },
    { writesPerDay: 1_001 },
    { writesPerSecondPerKey: 2 },
    { deletesPerDay: 1_001 },
    { listsPerDay: 1_001 },
    { storageBytes: 1_000_000_001 },
    { namespaces: 1_001 },
    { maxKeyBytes: 513 },
    { maxValueBytes: 26_214_401 },
    { maxMetadataBytes: 1_025 },
  ]) {
    assert.throws(() => evaluateKvDailyGuard({ caps: badCap }), RangeError, JSON.stringify(badCap));
  }

  // Malformed inputs throw RangeError even when an earlier metric breaches
  assert.throws(() => evaluateKvDailyGuard({ usedReads: 99_999, metadataBytes: -1 }), RangeError);
  assert.throws(
    () => evaluateKvDailyGuard({ usedWrites: Number.MAX_SAFE_INTEGER, requestedWrites: 1 }),
    RangeError,
  );
  assert.throws(() => evaluateKvDailyGuard({ now: new Date("invalid") }), RangeError);
  assert.throws(() => evaluateKvDailyGuard(null), RangeError);
});

test("evaluateD1Guard checks all 8 metrics including 500 MB single-DB and 5 GB account caps", () => {
  const ok = evaluateD1Guard({
    usedRowsRead: 4_499_999,
    requestedRowsRead: 1,
    usedRowsWritten: 89_999,
    requestedRowsWritten: 1,
    databaseBytes: 449_999_000,
    accountStorageBytes: 4_499_999_000,
    requestedStorageBytes: 1_000,
    databaseCount: 8,
    requestedDatabases: 1,
    queriesInInvocation: 999,
    requestedQueries: 1,
    boundParamsInQuery: 100,
    rowBytes: 2_000_000,
    now: FIXED_NOW,
  });
  assert.deepEqual(ok, {
    allowed: true,
    status: 200,
    breachedMetric: null,
    breachedMetrics: [],
    remaining: {
      rowsReadPerDay: 1,
      rowsWrittenPerDay: 1,
      databaseBytes: 1_000,
      accountStorageBytes: 1_000,
      databases: 1,
      queriesInInvocation: 1,
    },
    retryAfterSeconds: 0,
  });

  // requestedStorageBytes alone checks single-DB size (not accountStorageBytes)
  const reqOnly = evaluateD1Guard({
    requestedStorageBytes: 450_000_001,
    now: FIXED_NOW,
  });
  assert.equal(reqOnly.allowed, false);
  assert.deepEqual(reqOnly.breachedMetrics, ["database_bytes"]);
  assert.equal(reqOnly.remaining.accountStorageBytes, null);

  // requestedStorageBytes with accountStorageBytes only checks account cap (not single-DB)
  const acctOnly = evaluateD1Guard({
    accountStorageBytes: 4_500_000_000,
    requestedStorageBytes: 1,
    now: FIXED_NOW,
  });
  assert.equal(acctOnly.allowed, false);
  assert.deepEqual(acctOnly.breachedMetrics, ["account_storage_bytes"]);
  assert.equal(acctOnly.remaining.databaseBytes, null);

  // Single-unit breach for all 8 metrics
  const breachCases = [
    ["rows_read_per_day", { usedRowsRead: 4_500_000, requestedRowsRead: 1 }],
    ["rows_written_per_day", { usedRowsWritten: 90_000, requestedRowsWritten: 1 }],
    ["database_bytes", { databaseBytes: 450_000_000, requestedStorageBytes: 1 }],
    ["account_storage_bytes", { accountStorageBytes: 4_500_000_000, requestedStorageBytes: 1 }],
    ["databases_per_account", { databaseCount: 9, requestedDatabases: 1 }],
    ["queries_per_invocation", { queriesInInvocation: 1_000, requestedQueries: 1 }],
    ["bound_params_per_query", { boundParamsInQuery: 101 }],
    ["row_bytes", { rowBytes: 2_000_001 }],
  ];
  for (const [metric, input] of breachCases) {
    const res = evaluateD1Guard({ ...input, now: FIXED_NOW });
    assert.equal(res.allowed, false, metric);
    assert.equal(res.status, 429, metric);
    assert.equal(res.breachedMetric, metric);
    assert.equal(res.retryAfterSeconds, 3_600, metric);
  }

  // Custom caps up to hard limits pass
  const hardOk = evaluateD1Guard({
    usedRowsRead: 5_000_000,
    usedRowsWritten: 100_000,
    databaseBytes: 500_000_000,
    accountStorageBytes: 5_000_000_000,
    databaseCount: 10,
    caps: {
      rowsReadPerDay: 5_000_000,
      rowsWrittenPerDay: 100_000,
      databaseBytes: 500_000_000,
      accountStorageBytes: 5_000_000_000,
      databasesPerAccount: 10,
    },
  });
  assert.equal(hardOk.allowed, true);

  // Caps above Free Tier hard limits throw RangeError
  for (const badCap of [
    { rowsReadPerDay: 5_000_001 },
    { rowsWrittenPerDay: 100_001 },
    { databaseBytes: 500_000_001 },
    { accountStorageBytes: 5_000_000_001 },
    { databasesPerAccount: 11 },
    { queriesPerInvocation: 1_001 },
    { boundParamsPerQuery: 101 },
    { maxRowBytes: 2_000_001 },
  ]) {
    assert.throws(() => evaluateD1Guard({ caps: badCap }), RangeError, JSON.stringify(badCap));
  }

  assert.throws(() => evaluateD1Guard({ usedRowsRead: 5_000_000, rowBytes: -1 }), RangeError);
  assert.throws(
    () => evaluateD1Guard({ databaseBytes: Number.MAX_SAFE_INTEGER, requestedStorageBytes: 1 }),
    RangeError,
  );
  assert.throws(() => evaluateD1Guard([]), RangeError);
});

test("evaluateWorkflowGuard checks all 5 metrics and shares requestedSteps with instanceSteps", () => {
  const ok = evaluateWorkflowGuard({
    usedStepsToday: 2_690,
    requestedSteps: 10,
    instanceSteps: 910,
    instancePersistedStateBytes: 89_000_000,
    requestedPersistedStateBytes: 1_000_000,
    concurrentInstances: 89,
    requestedConcurrentInstances: 1,
    instanceSubrequests: 44,
    requestedSubrequests: 1,
    now: FIXED_NOW,
  });
  assert.deepEqual(ok, {
    allowed: true,
    status: 200,
    breachedMetric: null,
    breachedMetrics: [],
    remaining: {
      stepsPerDay: 10,
      stepsPerInstance: 10,
      persistedStateBytes: 1_000_000,
      concurrentInstances: 1,
      subrequestsPerInstance: 1,
    },
    retryAfterSeconds: 0,
  });

  // requestedSteps triggers steps_per_instance even when daily steps fit
  const instBreach = evaluateWorkflowGuard({
    usedStepsToday: 10,
    requestedSteps: 5,
    instanceSteps: 916,
    now: FIXED_NOW,
  });
  assert.equal(instBreach.allowed, false);
  assert.deepEqual(instBreach.breachedMetrics, ["steps_per_instance"]);
  assert.equal(instBreach.retryAfterSeconds, 3_600);

  // step.sleep counts toward daily steps but not per-instance step limit
  const sleepAtInstanceCap = evaluateWorkflowGuard({
    usedStepsToday: 1_000,
    requestedSteps: 1,
    instanceSteps: 920,
    requestedInstanceSteps: 0,
    now: FIXED_NOW,
  });
  assert.equal(sleepAtInstanceCap.allowed, true);
  assert.equal(sleepAtInstanceCap.status, 200);
  assert.equal(sleepAtInstanceCap.remaining.stepsPerDay, 1_700);
  assert.equal(sleepAtInstanceCap.remaining.stepsPerInstance, 0);

  const sleepAtDailyCap = evaluateWorkflowGuard({
    usedStepsToday: 2_700,
    requestedSteps: 1,
    instanceSteps: 920,
    requestedInstanceSteps: 0,
    now: FIXED_NOW,
  });
  assert.equal(sleepAtDailyCap.allowed, false);
  assert.deepEqual(sleepAtDailyCap.breachedMetrics, ["steps_per_day"]);
  assert.equal(sleepAtDailyCap.retryAfterSeconds, 3_600);

  // Invalid requestedInstanceSteps throws RangeError even when instanceSteps is omitted
  assert.throws(
    () => evaluateWorkflowGuard({ requestedInstanceSteps: -1 }),
    RangeError,
  );

  const breachCases = [
    ["steps_per_day", { usedStepsToday: 2_700, requestedSteps: 1 }],
    ["steps_per_instance", { instanceSteps: 920, requestedSteps: 1 }],
    [
      "persisted_state_bytes",
      { instancePersistedStateBytes: 90_000_000, requestedPersistedStateBytes: 1 },
    ],
    ["concurrent_instances", { concurrentInstances: 90, requestedConcurrentInstances: 1 }],
    ["subrequests_per_instance", { instanceSubrequests: 45, requestedSubrequests: 1 }],
  ];
  for (const [metric, input] of breachCases) {
    const res = evaluateWorkflowGuard({ ...input, now: FIXED_NOW });
    assert.equal(res.allowed, false, metric);
    assert.equal(res.status, 429, metric);
    assert.equal(res.breachedMetric, metric);
  }

  // Hard caps allowed
  assert.equal(
    evaluateWorkflowGuard({
      usedStepsToday: 3_000,
      instanceSteps: 1_024,
      instancePersistedStateBytes: 100_000_000,
      concurrentInstances: 100,
      instanceSubrequests: 50,
      caps: {
        stepsPerDay: 3_000,
        stepsPerInstance: 1_024,
        persistedStateBytes: 100_000_000,
        concurrentInstances: 100,
        subrequestsPerInstance: 50,
      },
    }).allowed,
    true,
  );

  // Caps above Free Tier hard limits throw RangeError
  for (const badCap of [
    { stepsPerDay: 3_001 },
    { stepsPerInstance: 1_025 },
    { persistedStateBytes: 100_000_001 },
    { concurrentInstances: 101 },
    { subrequestsPerInstance: 51 },
  ]) {
    assert.throws(
      () => evaluateWorkflowGuard({ caps: badCap }),
      RangeError,
      JSON.stringify(badCap),
    );
  }

  assert.throws(
    () => evaluateWorkflowGuard({ usedStepsToday: 3_000, instanceSubrequests: 1.5 }),
    RangeError,
  );
  assert.throws(
    () => evaluateWorkflowGuard({ instanceSteps: Number.MAX_SAFE_INTEGER, requestedSteps: 1 }),
    RangeError,
  );
});

test("evaluateWorkersAccountGuard enforces 5 Cron Triggers/account, Workers, Static Assets, and requests", () => {
  assert.deepEqual(evaluateWorkersAccountGuard({}), {
    allowed: true,
    status: 200,
    breachedMetric: null,
    breachedMetrics: [],
    remaining: {
      cronTriggers: null,
      workers: null,
      staticAssets: null,
      requestsPerDay: null,
    },
    retryAfterSeconds: 0,
  });

  // Safe cap: 4 of 5 Cron Triggers
  assert.equal(
    evaluateWorkersAccountGuard({ cronTriggers: 3, requestedCronTriggers: 1 }).allowed,
    true,
  );
  const safeCronBreach = evaluateWorkersAccountGuard({
    cronTriggers: 4,
    requestedCronTriggers: 1,
    now: FIXED_NOW,
  });
  assert.equal(safeCronBreach.allowed, false);
  assert.equal(safeCronBreach.breachedMetric, "cron_triggers_per_account");
  assert.equal(safeCronBreach.retryAfterSeconds, 3_600);

  // Hard cap: 5 of 5 allowed; 6 denied
  assert.equal(
    evaluateWorkersAccountGuard({
      cronTriggers: 4,
      requestedCronTriggers: 1,
      caps: { cronTriggersPerAccount: 5 },
    }).allowed,
    true,
  );
  assert.equal(
    evaluateWorkersAccountGuard({
      cronTriggers: 5,
      requestedCronTriggers: 1,
      caps: { cronTriggersPerAccount: 5 },
    }).allowed,
    false,
  );

  // All 4 metrics breach cleanly
  const multi = evaluateWorkersAccountGuard({
    cronTriggers: 5,
    workersCount: 91,
    staticAssetFiles: 18_001,
    usedRequestsToday: 90_001,
    now: FIXED_NOW,
  });
  assert.deepEqual(multi.breachedMetrics, [
    "cron_triggers_per_account",
    "workers_per_account",
    "static_assets_per_version",
    "requests_per_day",
  ]);
  assert.deepEqual(multi.remaining, {
    cronTriggers: 0,
    workers: 0,
    staticAssets: 0,
    requestsPerDay: 0,
  });

  // Caps above Free Tier hard limits throw RangeError
  for (const badCap of [
    { cronTriggersPerAccount: 6 },
    { workersPerAccount: 101 },
    { staticAssetsPerVersion: 20_001 },
    { requestsPerDay: 100_001 },
  ]) {
    assert.throws(
      () => evaluateWorkersAccountGuard({ caps: badCap }),
      RangeError,
      JSON.stringify(badCap),
    );
  }
  assert.throws(
    () => evaluateWorkersAccountGuard({ cronTriggers: 5, staticAssetFiles: -1 }),
    RangeError,
  );
});

test("createPlatformBudgetExceededResponse produces hardened 429 JSON responses", async () => {
  const res = createPlatformBudgetExceededResponse({
    allowed: false,
    status: 429,
    breachedMetric: "cron_triggers_per_account",
    retryAfterSeconds: 3_600,
  });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("Content-Type"), "application/json; charset=utf-8");
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(res.headers.get("Retry-After"), "3600");
  const body = await res.json();
  assert.equal(body.error, "free_tier_cap_exceeded");
  assert.equal(body.resource, "platform_cron_triggers_per_account");

  const fallback = createPlatformBudgetExceededResponse(
    { allowed: false, status: 429, breachedMetric: null, retryAfterSeconds: 30 },
    { retryAfterSeconds: 10, message: "Custom cap message" },
  );
  assert.equal(fallback.headers.get("Retry-After"), "10");
  const fallbackBody = await fallback.json();
  assert.equal(fallbackBody.resource, "platform");
  assert.equal(fallbackBody.message, "Custom cap message");

  assert.throws(
    () =>
      createPlatformBudgetExceededResponse({
        allowed: false,
        status: 429,
        breachedMetric: "writes_per_day",
        retryAfterSeconds: -1,
      }),
    RangeError,
  );
});

test("reserveKvD1DailyOps and getKvD1DailyUsage enforce atomic multi-meter D1 reservations", async () => {
  const db = createMockD1Database();

  assert.deepEqual(await getKvD1DailyUsage(db, { now: FIXED_NOW }), {
    period: "2026-12-28",
    reads: 0,
    writes: 0,
    deletes: 0,
    lists: 0,
  });

  // Zero-op check passes under cap
  assert.deepEqual(
    await reserveKvD1DailyOps(db, { caps: { writesPerDay: 5 }, now: FIXED_NOW }),
    {
      allowed: true,
      status: 200,
      breachedMetric: null,
      breachedMetrics: [],
      period: "2026-12-28",
      retryAfterSeconds: 0,
    },
  );

  // Multi-meter success
  const ok = await reserveKvD1DailyOps(db, {
    reads: 10,
    writes: 4,
    deletes: 2,
    lists: 1,
    caps: { readsPerDay: 100, writesPerDay: 5, deletesPerDay: 5, listsPerDay: 5 },
    now: FIXED_NOW,
  });
  assert.equal(ok.allowed, true);
  assert.deepEqual(await getKvD1DailyUsage(db, { now: FIXED_NOW }), {
    period: "2026-12-28",
    reads: 10,
    writes: 4,
    deletes: 2,
    lists: 1,
  });

  // Atomic rollback when writes breach even though reads/deletes fit
  const denied = await reserveKvD1DailyOps(db, {
    reads: 5,
    writes: 2,
    deletes: 1,
    caps: { readsPerDay: 100, writesPerDay: 5, deletesPerDay: 5, listsPerDay: 5 },
    now: FIXED_NOW,
  });
  assert.deepEqual(denied, {
    allowed: false,
    status: 429,
    breachedMetric: "writes_per_day",
    breachedMetrics: ["writes_per_day"],
    period: "2026-12-28",
    retryAfterSeconds: 3_600,
  });
  // Unchanged after rollback
  assert.deepEqual(await getKvD1DailyUsage(db, { now: FIXED_NOW }), {
    period: "2026-12-28",
    reads: 10,
    writes: 4,
    deletes: 2,
    lists: 1,
  });

  // Single-meter path
  const singleDeny = await reserveKvD1DailyOps(db, {
    writes: 2,
    caps: { writesPerDay: 5 },
    now: FIXED_NOW,
  });
  assert.equal(singleDeny.allowed, false);
  assert.equal(singleDeny.breachedMetric, "writes_per_day");

  // Validation errors
  await assert.rejects(
    () => reserveKvD1DailyOps(db, { writes: 1, caps: { writesPerDay: 1_001 } }),
    RangeError,
  );
  await assert.rejects(
    () => reserveKvD1DailyOps(db, { reads: -1 }),
    RangeError,
  );
  await assert.rejects(
    () => reserveKvD1DailyOps(db, { meters: { writes: " bad" } }),
    RangeError,
  );
  await assert.rejects(
    () => getKvD1DailyUsage(db, { meters: { lists: "" } }),
    RangeError,
  );
});

test("reserveWorkflowD1Steps and getWorkflowD1StepsUsed enforce atomic daily step caps", async () => {
  const db = createMockD1Database();

  assert.deepEqual(await getWorkflowD1StepsUsed(db, { now: FIXED_NOW }), {
    period: "2026-12-28",
    usedSteps: 0,
  });

  assert.deepEqual(
    await reserveWorkflowD1Steps(db, { steps: 0, dailyStepsCap: 10, now: FIXED_NOW }),
    {
      allowed: true,
      status: 200,
      breachedMetric: null,
      period: "2026-12-28",
      steps: 0,
      retryAfterSeconds: 0,
    },
  );

  const ok = await reserveWorkflowD1Steps(db, { steps: 7, dailyStepsCap: 10, now: FIXED_NOW });
  assert.deepEqual(ok, {
    allowed: true,
    status: 200,
    breachedMetric: null,
    period: "2026-12-28",
    steps: 7,
    retryAfterSeconds: 0,
  });
  assert.deepEqual(await getWorkflowD1StepsUsed(db, { now: FIXED_NOW }), {
    period: "2026-12-28",
    usedSteps: 7,
  });

  const denied = await reserveWorkflowD1Steps(db, { steps: 4, dailyStepsCap: 10, now: FIXED_NOW });
  assert.deepEqual(denied, {
    allowed: false,
    status: 429,
    breachedMetric: "steps_per_day",
    period: "2026-12-28",
    steps: 4,
    retryAfterSeconds: 3_600,
  });
  assert.equal((await getWorkflowD1StepsUsed(db, { now: FIXED_NOW })).usedSteps, 7);

  // Zero-op check over cap denies
  assert.equal(
    (await reserveWorkflowD1Steps(db, { steps: 0, dailyStepsCap: 6, now: FIXED_NOW })).allowed,
    false,
  );

  await assert.rejects(
    () => reserveWorkflowD1Steps(db, { steps: 1, dailyStepsCap: 3_001 }),
    RangeError,
  );
  await assert.rejects(
    () => reserveWorkflowD1Steps(db, { steps: 1, meter: " " }),
    RangeError,
  );
  await assert.rejects(
    () => getWorkflowD1StepsUsed(db, { meter: "bad " }),
    RangeError,
  );
});

test("MULTI_WORKER_ROOM_BUDGET_PRESET is frozen and aligned with Free Tier safe caps (CFG-13)", () => {
  assert.equal(Object.isFrozen(MULTI_WORKER_ROOM_ROLES), true);
  assert.deepEqual(MULTI_WORKER_ROOM_ROLES, ["web", "mcp", "backup"]);
  assert.equal(Object.isFrozen(MULTI_WORKER_ROOM_BUDGET_PRESET), true);
  assert.equal(Object.isFrozen(MULTI_WORKER_ROOM_BUDGET_PRESET.backupAlarm), true);
  assert.equal(MULTI_WORKER_ROOM_BUDGET_PRESET.workerCount, 3);
  assert.equal(MULTI_WORKER_ROOM_BUDGET_PRESET.maxCronTriggers, 0);
  assert.equal(
    MULTI_WORKER_ROOM_BUDGET_PRESET.workersPerAccountCap,
    CLOUDFLARE_FREE_TIER_LIMITS.workers.workersPerAccountSafeCap,
  );
  assert.equal(
    MULTI_WORKER_ROOM_BUDGET_PRESET.d1SingleDatabaseBytesCap,
    CLOUDFLARE_FREE_TIER_LIMITS.d1.maxDatabaseBytesSafeCap,
  );
  assert.equal(
    MULTI_WORKER_ROOM_BUDGET_PRESET.r2StorageBytesCap,
    CLOUDFLARE_FREE_TIER_LIMITS.r2.storageGbSafeCap * 1_000_000_000,
  );
  assert.equal(
    MULTI_WORKER_ROOM_BUDGET_PRESET.r2ClassAOpsPerMonthCap,
    CLOUDFLARE_FREE_TIER_LIMITS.r2.classAOpsPerMonthSafeCap,
  );
  assert.equal(MULTI_WORKER_ROOM_BUDGET_PRESET.r2ClassBOpsPerMonthCap, 9_000_000);
  assert.equal(
    MULTI_WORKER_ROOM_BUDGET_PRESET.kvWritesPerDayCap,
    CLOUDFLARE_FREE_TIER_LIMITS.kv.writesPerDaySafeCap,
  );
  assert.equal(
    MULTI_WORKER_ROOM_BUDGET_PRESET.doRequestsPerDayCap,
    CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.requestsPerDaySafeCap,
  );
});

test("evaluateMultiWorkerRoomPreflight passes a valid web + mcp + DO-alarm backup deployment (CFG-13)", () => {
  const result = evaluateMultiWorkerRoomPreflight({
    workers: [
      { role: "web", name: "room-web", staticAssetFiles: 500, projectedRequestsPerDay: 20_000 },
      { role: "mcp", name: "room-mcp", projectedRequestsPerDay: 15_000 },
      { role: "backup", name: "room-backup", triggers: { crons: [] }, projectedRequestsPerDay: 100 },
    ],
    existingWorkersCount: 10,
    existingAccountCronTriggers: 0,
    usedWorkersRequestsToday: 5_000,
    requiredRoles: MULTI_WORKER_ROOM_ROLES,
    d1: {
      usedRowsRead: 100_000,
      requestedRowsRead: 50_000,
      usedRowsWritten: 1_000,
      requestedRowsWritten: 500,
      databaseBytes: 10_000_000,
      accountStorageBytes: 50_000_000,
      databaseCount: 3,
      requestedDatabases: 1,
    },
    r2: {
      storedBytes: 100_000_000,
      requestedStorageBytes: 50_000_000,
      usedClassAOpsMonth: 1_000,
      requestedClassAOps: 500,
      usedClassBOpsMonth: 10_000,
      requestedClassBOps: 5_000,
    },
    kv: {
      usedReads: 1_000,
      requestedReads: 100,
      usedWrites: 50,
      requestedWrites: 10,
    },
    durableObjects: {
      usedRequests: 1_000,
      requestedRequests: 500,
      usedGbSeconds: 10,
      requestedGbSeconds: 5,
      usedSqlRowsRead: 10_000,
      requestedSqlRowsRead: 2_000,
      usedSqlRowsWritten: 500,
      requestedSqlRowsWritten: 100,
      accountStoredBytes: 5_000_000,
      requestedStorageBytes: 1_000_000,
      classCount: 2,
      requestedClasses: 1,
    },
    backupAlarm: {
      intervalMs: 86_400_000,
      activeObjects: 1,
      estimatedDurationMsPerAlarm: 10_000,
      estimatedSqlRowsReadPerAlarm: 5_000,
      estimatedSqlRowsWrittenPerAlarm: 500,
    },
    now: FIXED_NOW,
  });

  assert.equal(result.allowed, true);
  assert.equal(result.status, 200);
  assert.equal(result.zeroCronCompliant, true);
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.breachedDomains, []);
  assert.equal(result.retryAfterSeconds, 0);
  assert.deepEqual(result.summary, {
    workerCount: 3,
    newWorkers: 3,
    roomCronTriggers: 0,
    maxStaticAssetFiles: 500,
    projectedDailyRequests: 35_100,
  });
});

test("evaluateMultiWorkerRoomPreflight detects topology, zero-cron, workers, d1, r2, kv, DO, and alarm breaches (CFG-13)", async () => {
  // Zero-cron violation via triggers.crons and cronTriggers, duplicate name, missing role
  const topo = evaluateMultiWorkerRoomPreflight({
    workers: [
      { role: "web", name: "App-Web", triggers: { crons: ["0 * * * *"] } },
      { role: "mcp", name: "app-web", cronTriggers: 1 },
    ],
    requiredRoles: MULTI_WORKER_ROOM_ROLES,
    now: FIXED_NOW,
  });
  assert.equal(topo.allowed, false);
  assert.equal(topo.status, 429);
  assert.equal(topo.zeroCronCompliant, false);
  assert.ok(topo.findings.some((f) => f.metric === "duplicate_worker_name"));
  assert.ok(topo.findings.some((f) => f.metric === "missing_required_role"));
  assert.ok(topo.findings.some((f) => f.metric === "zero_cron_violation"));
  assert.equal(topo.retryAfterSeconds, 3_600);

  // requireZeroCrons: false allows crons within account cap, still enforces 4/5 cap
  const cronOk = evaluateMultiWorkerRoomPreflight({
    workers: [{ role: "backup", triggers: { crons: ["0 0 * * *"] } }],
    existingAccountCronTriggers: 3,
    requireZeroCrons: false,
    now: FIXED_NOW,
  });
  assert.equal(cronOk.allowed, true);
  assert.equal(cronOk.zeroCronCompliant, false);

  const cronOver = evaluateMultiWorkerRoomPreflight({
    workers: [{ role: "backup", triggers: { crons: ["0 0 * * *"] } }],
    existingAccountCronTriggers: 4,
    requireZeroCrons: false,
    now: FIXED_NOW,
  });
  assert.equal(cronOver.allowed, false);
  assert.ok(cronOver.findings.some((f) => f.domain === "workers" && f.metric === "cron_triggers_per_account"));

  // Workers count (isNew: false excluded), static assets, and combined daily requests
  const workersBreach = evaluateMultiWorkerRoomPreflight({
    workers: [
      { role: "web", isNew: false, staticAssetFiles: 18_001, projectedRequestsPerDay: 50_000 },
      { role: "mcp", isNew: true, projectedRequestsPerDay: 40_001 },
    ],
    existingWorkersCount: 90,
    now: FIXED_NOW,
  });
  assert.equal(workersBreach.allowed, false);
  assert.equal(workersBreach.summary.newWorkers, 1);
  assert.ok(workersBreach.findings.some((f) => f.metric === "workers_per_account"));
  assert.ok(workersBreach.findings.some((f) => f.metric === "static_assets_per_version"));
  assert.ok(workersBreach.findings.some((f) => f.metric === "requests_per_day"));

  // R2 monthly breach sets Retry-After to next UTC month (2026-12-28T23:00Z -> 2027-01-01T00:00Z = 262,800s)
  const r2Breach = evaluateMultiWorkerRoomPreflight({
    workers: [{ role: "web" }],
    r2: {
      storedBytes: 9_000_000_000,
      requestedStorageBytes: 1,
      usedClassAOpsMonth: 100_000,
      requestedClassAOps: 1,
      usedClassBOpsMonth: 9_000_000,
      requestedClassBOps: 1,
    },
    now: FIXED_NOW,
  });
  assert.equal(r2Breach.allowed, false);
  assert.deepEqual(r2Breach.checks.r2?.breachedMetrics, [
    "storage_bytes",
    "class_a_ops_per_month",
    "class_b_ops_per_month",
  ]);
  assert.equal(r2Breach.retryAfterSeconds, 262_800);

  // KV hot-key-only breach keeps 1s Retry-After
  const kvHotKey = evaluateMultiWorkerRoomPreflight({
    workers: [{ role: "web" }],
    kv: { sameKeyWritesInCurrentSecond: 1, requestedSameKeyWrites: 1 },
    now: FIXED_NOW,
  });
  assert.equal(kvHotKey.allowed, false);
  assert.equal(kvHotKey.retryAfterSeconds, 1);

  // Combined DO traffic + backupAlarm breaches when each alone would fit
  const combinedAlarm = evaluateMultiWorkerRoomPreflight({
    workers: [{ role: "backup" }],
    durableObjects: {
      usedRequests: 89_999,
      requestedRequests: 0,
      accountStoredBytes: 4_500_000_000,
      requestedStorageBytes: 1,
      classCount: 90,
      requestedClasses: 1,
    },
    backupAlarm: {
      intervalMs: 3_600_000,
      activeObjects: 2,
      estimatedDurationMsPerAlarm: 1_000,
    },
    now: FIXED_NOW,
  });
  assert.equal(combinedAlarm.allowed, false);
  assert.equal(combinedAlarm.checks.durableObjectsDaily?.allowed, true);
  assert.equal(combinedAlarm.checks.durableObjectsStorage?.allowed, false);
  assert.equal(combinedAlarm.checks.backupAlarm?.allowed, false);
  assert.ok(combinedAlarm.findings.some((f) => f.domain === "backup_alarm" && f.metric === "requests"));
  assert.ok(combinedAlarm.findings.some((f) => f.domain === "durable_objects" && f.metric === "storage_bytes"));
  assert.ok(combinedAlarm.findings.some((f) => f.domain === "durable_objects" && f.metric === "classes"));

  // Alarm interval and wall-time limits
  const badAlarm = evaluateMultiWorkerRoomPreflight({
    workers: [{ role: "backup" }],
    backupAlarm: {
      intervalMs: 1_000,
      estimatedDurationMsPerAlarm: 900_001,
    },
    now: FIXED_NOW,
  });
  assert.equal(badAlarm.allowed, false);
  assert.ok(badAlarm.findings.some((f) => f.domain === "backup_alarm" && f.metric === "alarm_interval"));
  assert.ok(badAlarm.findings.some((f) => f.domain === "backup_alarm" && f.metric === "alarm_wall_time"));

  // Per-term GB-seconds ceiling matches evaluateDurableObjectDailyGuard before adding backupAlarm
  const gbCeil = evaluateMultiWorkerRoomPreflight({
    workers: [{ role: "backup" }],
    durableObjects: {
      usedGbSeconds: 0.0004,
      requestedGbSeconds: 0.0004,
      caps: { gbSecondsPerDay: 0.001 },
    },
    backupAlarm: {
      intervalMs: 86_400_000,
      estimatedDurationMsPerAlarm: 0,
    },
    now: FIXED_NOW,
  });
  assert.equal(gbCeil.checks.durableObjectsDaily?.allowed, false);
  assert.equal(gbCeil.checks.backupAlarm?.allowed, false);
  assert.ok(gbCeil.findings.some((f) => f.domain === "backup_alarm" && f.metric === "gb_seconds"));

  // Late-day preflight still catches full-day recurring alarm overruns (e.g. 1/min * 100 writes = 144k/day)
  const lateDayOverrun = evaluateMultiWorkerRoomPreflight({
    workers: [{ role: "backup" }],
    backupAlarm: {
      intervalMs: 60_000,
      activeObjects: 1,
      estimatedDurationMsPerAlarm: 100,
      estimatedSqlRowsWrittenPerAlarm: 100,
    },
    now: FIXED_NOW,
  });
  assert.equal(lateDayOverrun.allowed, false);
  assert.equal(lateDayOverrun.checks.backupAlarm?.allowed, false);
  assert.ok(
    lateDayOverrun.findings.some(
      (f) => f.domain === "backup_alarm" && f.metric === "sql_rows_written",
    ),
  );
  assert.equal(lateDayOverrun.retryAfterSeconds, 3_600);

  // Low memoryMb override cannot understate billed 128 MB Durable Object compute
  const lowMemOverride = evaluateMultiWorkerRoomPreflight({
    workers: [{ role: "backup" }],
    backupAlarm: {
      intervalMs: 60_000,
      activeObjects: 2,
      estimatedDurationMsPerAlarm: 40_000,
      memoryMb: 64,
    },
    now: new Date("2026-12-28T00:00:00.000Z"),
  });
  assert.equal(lowMemOverride.allowed, false);
  assert.ok(
    lowMemOverride.findings.some((f) => f.domain === "backup_alarm" && f.metric === "gb_seconds"),
  );

  // Unchanged cron schedules on redeploy subtract workers[].existingCronTriggers cleanly
  const unchangedCronRedeploy = evaluateMultiWorkerRoomPreflight({
    workers: [
      {
        role: "web",
        isNew: false,
        triggers: { crons: ["0 * * * *", "0 6 * * *", "0 12 * * *"] },
        existingCronTriggers: 3,
      },
    ],
    existingAccountCronTriggers: 3,
    requireZeroCrons: false,
    now: FIXED_NOW,
  });
  assert.equal(unchangedCronRedeploy.allowed, true);
  assert.equal(unchangedCronRedeploy.checks.workers.remaining.cronTriggers, 4);

  const addedCronRedeploy = evaluateMultiWorkerRoomPreflight({
    workers: [
      {
        role: "web",
        isNew: false,
        triggers: { crons: ["0 * * * *", "0 6 * * *", "0 12 * * *", "0 18 * * *", "0 22 * * *"] },
        existingCronTriggers: 3,
      },
    ],
    existingAccountCronTriggers: 3,
    requireZeroCrons: false,
    now: FIXED_NOW,
  });
  assert.equal(addedCronRedeploy.allowed, false);
  assert.ok(
    addedCronRedeploy.findings.some(
      (f) => f.domain === "workers" && f.metric === "cron_triggers_per_account",
    ),
  );

  assert.throws(
    () =>
      evaluateMultiWorkerRoomPreflight({
        workers: [{ role: "web", isNew: false, existingCronTriggers: 4 }],
        existingAccountCronTriggers: 3,
        requireZeroCrons: false,
      }),
    RangeError,
  );

  // Hardened HTTP 429 response helper
  const resp = createMultiWorkerPreflightExceededResponse(badAlarm);
  assert.equal(resp.status, 429);
  assert.equal(resp.headers.get("Cache-Control"), "no-store");
  assert.equal(resp.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(resp.headers.get("Retry-After"), "3600");
  const json = await resp.json();
  assert.equal(json.error, "free_tier_cap_exceeded");
  assert.equal(json.resource, "multi_worker_backup_alarm");
});

test("evaluateMultiWorkerRoomPreflight fails closed on malformed inputs and caps above Free Tier limits (CFG-13)", () => {
  assert.throws(() => evaluateMultiWorkerRoomPreflight({ workers: [] }), RangeError);
  assert.throws(
    () =>
      evaluateMultiWorkerRoomPreflight({
        workers: [{ role: "web", triggers: { crons: ["0 0 * * *"] }, cronTriggers: 0 }],
      }),
    RangeError,
  );
  assert.throws(
    () => evaluateMultiWorkerRoomPreflight({ workers: [{ role: " " }] }),
    RangeError,
  );
  assert.throws(
    () =>
      evaluateMultiWorkerRoomPreflight({
        workers: [{ role: "web" }],
        r2: { caps: { storageBytes: 10_000_000_001 } },
      }),
    RangeError,
  );
  assert.throws(
    () =>
      evaluateMultiWorkerRoomPreflight({
        workers: [{ role: "web" }],
        r2: { caps: { classAOpsPerMonth: 1_000_001 } },
      }),
    RangeError,
  );
  assert.throws(
    () =>
      evaluateMultiWorkerRoomPreflight({
        workers: [{ role: "web" }],
        r2: { caps: { classBOpsPerMonth: 10_000_001 } },
      }),
    RangeError,
  );
  assert.throws(
    () =>
      evaluateMultiWorkerRoomPreflight({
        workers: [{ role: "backup" }],
        durableObjects: { caps: { requestsPerDay: 100_001 } },
      }),
    RangeError,
  );
  assert.throws(
    () =>
      evaluateMultiWorkerRoomPreflight({
        workers: [{ role: "backup" }],
        durableObjects: { caps: { gbSecondsPerDay: 13_001 } },
      }),
    RangeError,
  );
  assert.throws(
    () =>
      evaluateMultiWorkerRoomPreflight({
        workers: [{ role: "backup" }],
        durableObjects: { caps: { storageBytes: 5_000_000_001 } },
      }),
    RangeError,
  );
  assert.throws(
    () =>
      evaluateMultiWorkerRoomPreflight({
        workers: [{ role: "backup" }],
        durableObjects: { caps: { classes: 101 } },
      }),
    RangeError,
  );
});
