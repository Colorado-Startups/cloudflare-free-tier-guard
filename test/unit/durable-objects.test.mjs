// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { CLOUDFLARE_FREE_TIER_LIMITS } from "../../dist/packages/core/index.js";
import {
  DURABLE_OBJECT_DEFAULT_MEMORY_MB,
  DURABLE_OBJECT_MIN_ALARM_INTERVAL_MS,
  DURABLE_OBJECT_SPEND_METERS,
  DURABLE_OBJECT_SQL_LEDGER_PAGE_HEADROOM_BYTES,
  DURABLE_OBJECT_SQL_LEDGER_READS,
  DURABLE_OBJECT_SQL_LEDGER_READS_PER_UPSERT,
  DURABLE_OBJECT_SQL_LEDGER_WRITES_PER_METER,
  canScheduleAlarm,
  createDurableObjectBudgetExceededResponse,
  ensureDurableObjectSpendCountersTable,
  estimateDurableObjectGbSeconds,
  estimateDurableObjectMilliGbSeconds,
  evaluateDurableObjectDailyGuard,
  evaluateDurableObjectStorageGuard,
  getDurableObjectSqlUsage,
  reserveDurableObjectD1Budget,
  reserveDurableObjectSqlBudget,
} from "../../dist/packages/durable-objects/index.js";

const FIXED_NOW = new Date("2026-12-28T23:00:00.000Z"); // 3600s until UTC midnight

function createMockSqlStorage(options = {}) {
  const rows = new Map();
  let dbSize = options.databaseSize;
  let tableCreated = false;

  const exec = (query, ...bindings) => {
    const trimmed = query.trim();
    if (trimmed.startsWith("CREATE TABLE IF NOT EXISTS spend_counters")) {
      tableCreated = true;
      return { toArray: () => [] };
    }
    if (trimmed.startsWith("SELECT 1 FROM sqlite_master")) {
      return { toArray: () => (tableCreated ? [{ 1: 1 }] : []) };
    }
    if (trimmed.startsWith("SELECT used FROM spend_counters")) {
      const [meter, period] = bindings;
      const key = `${meter}\u0000${period}`;
      if (!rows.has(key)) return { toArray: () => [] };
      return { toArray: () => [{ used: rows.get(key) }] };
    }
    if (trimmed.startsWith("INSERT INTO spend_counters")) {
      const [meter, period, amount, cap] = bindings;
      const key = `${meter}\u0000${period}`;
      const current = rows.get(key) ?? 0;
      if (current + amount > cap) return { toArray: () => [] };
      const next = current + amount;
      rows.set(key, next);
      return { toArray: () => [{ used: next }] };
    }
    throw new Error(`Unexpected SQL: ${query}`);
  };

  const sql = {
    exec,
    get databaseSize() {
      return dbSize;
    },
    set databaseSize(val) {
      dbSize = val;
    },
  };

  const storage = {
    sql,
    rows,
    ...(options.withTransactions !== false
      ? {
          transactionSync(closure) {
            const backup = new Map(rows);
            try {
              return closure();
            } catch (err) {
              rows.clear();
              for (const [k, v] of backup.entries()) {
                rows.set(k, v);
              }
              throw err;
            }
          },
        }
      : {}),
  };

  return storage;
}

test("CLOUDFLARE_FREE_TIER_LIMITS.durableObjects is deeply frozen with verified Free limits", () => {
  const limits = CLOUDFLARE_FREE_TIER_LIMITS.durableObjects;
  assert.equal(Object.isFrozen(limits), true);
  assert.equal(limits.requestsPerDayLimit, 100_000);
  assert.equal(limits.requestsPerDaySafeCap, 90_000);
  assert.equal(limits.gbSecondsPerDayLimit, 13_000);
  assert.equal(limits.gbSecondsPerDaySafeCap, 11_700);
  assert.equal(limits.sqlRowsReadPerDayLimit, 5_000_000);
  assert.equal(limits.sqlRowsReadPerDaySafeCap, 4_500_000);
  assert.equal(limits.sqlRowsWrittenPerDayLimit, 100_000);
  assert.equal(limits.sqlRowsWrittenPerDaySafeCap, 90_000);
  assert.equal(limits.storageGbLimit, 5);
  assert.equal(limits.storageGbSafeCap, 4.5);
  assert.equal(limits.storageBytesLimit, 5_000_000_000);
  assert.equal(limits.storageBytesSafeCap, 4_500_000_000);
  assert.equal(limits.perObjectStorageGbLimit, 1);
  assert.equal(limits.perObjectStorageGbSafeCap, 0.9);
  assert.equal(limits.perObjectStorageBytesLimit, 1_000_000_000);
  assert.equal(limits.perObjectStorageBytesSafeCap, 900_000_000);
  assert.equal(limits.maxClassesPerAccount, 100);
  assert.equal(limits.safeClassesCap, 90);
  assert.equal(limits.alarmWallTimeSecondsMax, 900);
  assert.equal(limits.memoryMb, 128);
  assert.equal(limits.minAlarmIntervalMs, 60_000);
  assert.equal(limits.resetUtc, "00:00");
  assert.equal(limits.quotaExceededStatus, 429);
  assert.equal(limits.costUsd, 0);

  assert.equal(DURABLE_OBJECT_DEFAULT_MEMORY_MB, 128);
  assert.equal(DURABLE_OBJECT_MIN_ALARM_INTERVAL_MS, 60_000);
  assert.equal(DURABLE_OBJECT_SQL_LEDGER_READS, 5);
  assert.equal(DURABLE_OBJECT_SQL_LEDGER_PAGE_HEADROOM_BYTES, 8_192);
  assert.equal(DURABLE_OBJECT_SQL_LEDGER_READS_PER_UPSERT, 2);
  assert.equal(DURABLE_OBJECT_SQL_LEDGER_WRITES_PER_METER, 2);
  assert.equal(Object.isFrozen(DURABLE_OBJECT_SPEND_METERS), true);

  assert.throws(() => {
    limits.requestsPerDayLimit = 1;
  }, TypeError);
});

test("estimateDurableObjectGbSeconds and MilliGbSeconds use fixed 128 MB formula", () => {
  assert.equal(estimateDurableObjectGbSeconds({ durationMs: 0 }), 0);
  assert.equal(estimateDurableObjectGbSeconds({ durationMs: 1_000 }), 0.125);
  assert.equal(estimateDurableObjectGbSeconds({ durationMs: 8_000 }), 1);
  assert.equal(estimateDurableObjectGbSeconds({ durationMs: 1_000, memoryMb: 256 }), 0.25);

  assert.equal(estimateDurableObjectMilliGbSeconds({ durationMs: 0 }), 0);
  assert.equal(estimateDurableObjectMilliGbSeconds({ durationMs: 1_000 }), 125);
  assert.equal(estimateDurableObjectMilliGbSeconds({ durationMs: 1 }), 1);
  assert.equal(estimateDurableObjectMilliGbSeconds({ durationMs: 8_000 }), 1_000);

  assert.throws(() => estimateDurableObjectGbSeconds({ durationMs: -1 }), RangeError);
  assert.throws(() => estimateDurableObjectGbSeconds({ durationMs: Number.NaN }), RangeError);
  assert.throws(() => estimateDurableObjectGbSeconds({ durationMs: 1_000, memoryMb: 0 }), RangeError);
  assert.throws(() => estimateDurableObjectMilliGbSeconds({ durationMs: Number.POSITIVE_INFINITY }), RangeError);
});

test("evaluateDurableObjectDailyGuard checks all 4 dimensions and validates before short-circuit", () => {
  const ok = evaluateDurableObjectDailyGuard({
    usedRequests: 89_999,
    requestedRequests: 1,
    usedGbSeconds: 11_699.875,
    requestedGbSeconds: 0.125,
    usedSqlRowsRead: 4_499_999,
    requestedSqlRowsRead: 1,
    usedSqlRowsWritten: 89_999,
    requestedSqlRowsWritten: 1,
    now: FIXED_NOW,
  });
  assert.equal(ok.allowed, true);
  assert.equal(ok.status, 200);
  assert.equal(ok.breachedMetric, null);
  assert.deepEqual(ok.breachedMetrics, []);
  assert.equal(ok.retryAfterSeconds, 0);

  const reqFail = evaluateDurableObjectDailyGuard({
    usedRequests: 90_000,
    requestedRequests: 1,
    usedGbSeconds: 0,
    usedSqlRowsRead: 0,
    usedSqlRowsWritten: 0,
    now: FIXED_NOW,
  });
  assert.equal(reqFail.allowed, false);
  assert.equal(reqFail.status, 429);
  assert.equal(reqFail.breachedMetric, "requests");
  assert.equal(reqFail.retryAfterSeconds, 3_600);

  const gbFail = evaluateDurableObjectDailyGuard({
    usedRequests: 0,
    usedGbSeconds: 11_700,
    requestedGbSeconds: 0.001,
    usedSqlRowsRead: 0,
    usedSqlRowsWritten: 0,
    now: FIXED_NOW,
  });
  assert.equal(gbFail.breachedMetric, "gb_seconds");
  assert.equal(gbFail.status, 429);

  const readFail = evaluateDurableObjectDailyGuard({
    usedRequests: 0,
    usedGbSeconds: 0,
    usedSqlRowsRead: 4_500_000,
    requestedSqlRowsRead: 1,
    usedSqlRowsWritten: 0,
    now: FIXED_NOW,
  });
  assert.equal(readFail.breachedMetric, "sql_rows_read");

  const writeFail = evaluateDurableObjectDailyGuard({
    usedRequests: 0,
    usedGbSeconds: 0,
    usedSqlRowsRead: 0,
    usedSqlRowsWritten: 90_000,
    requestedSqlRowsWritten: 1,
    now: FIXED_NOW,
  });
  assert.equal(writeFail.breachedMetric, "sql_rows_written");

  // Validate later fields even when earlier fields already breach.
  assert.throws(
    () =>
      evaluateDurableObjectDailyGuard({
        usedRequests: 999_999,
        usedGbSeconds: 0,
        usedSqlRowsRead: -5,
        usedSqlRowsWritten: 0,
      }),
    RangeError,
  );
  assert.throws(
    () =>
      evaluateDurableObjectDailyGuard({
        usedRequests: Number.MAX_SAFE_INTEGER,
        requestedRequests: 1,
        usedGbSeconds: 0,
        usedSqlRowsRead: 0,
        usedSqlRowsWritten: 0,
      }),
    RangeError,
  );
  assert.throws(
    () =>
      evaluateDurableObjectDailyGuard({
        usedRequests: 0,
        usedGbSeconds: 1.5,
        usedSqlRowsRead: 1.5,
        usedSqlRowsWritten: 0,
      }),
    RangeError,
  );
});

test("evaluateDurableObjectStorageGuard enforces byte and class caps", () => {
  const ok = evaluateDurableObjectStorageGuard({
    accountStoredBytes: 4_499_999_999,
    requestedBytes: 1,
    classCount: 89,
    requestedClasses: 1,
    now: FIXED_NOW,
  });
  assert.equal(ok.allowed, true);
  assert.equal(ok.status, 200);
  assert.equal(ok.remaining.storageBytes, 1);
  assert.equal(ok.remaining.classes, 1);

  const bytesOver = evaluateDurableObjectStorageGuard({
    accountStoredBytes: 4_500_000_000,
    requestedBytes: 1,
    now: FIXED_NOW,
  });
  assert.equal(bytesOver.allowed, false);
  assert.equal(bytesOver.status, 429);
  assert.equal(bytesOver.breachedMetric, "storage_bytes");
  assert.equal(bytesOver.remaining.classes, null);
  assert.equal(bytesOver.retryAfterSeconds, 3_600);

  const classesOver = evaluateDurableObjectStorageGuard({
    accountStoredBytes: 100,
    classCount: 90,
    requestedClasses: 1,
    now: FIXED_NOW,
  });
  assert.equal(classesOver.allowed, false);
  assert.equal(classesOver.breachedMetric, "classes");

  assert.throws(
    () =>
      evaluateDurableObjectStorageGuard({
        accountStoredBytes: -1,
        requestedBytes: 0,
      }),
    RangeError,
  );
});

test("canScheduleAlarm guards wall time (clamped to 15 min), anti-storm interval, and daily cadence projections", () => {
  const ok = canScheduleAlarm({
    intervalMs: 3_600_000,
    activeObjects: 10,
    estimatedDurationMsPerAlarm: 1_000,
    estimatedSqlRowsReadPerAlarm: 50,
    estimatedSqlRowsWrittenPerAlarm: 10,
    now: FIXED_NOW,
  });
  assert.equal(ok.allowed, true);
  assert.equal(ok.status, 200);
  assert.equal(ok.projectedAlarmsRemainingToday, 10);
  assert.equal(ok.projectedAlarmsPerDay, 240);

  const wallOver = canScheduleAlarm({
    intervalMs: 3_600_000,
    estimatedDurationMsPerAlarm: 900_001,
    now: FIXED_NOW,
  });
  assert.equal(wallOver.allowed, false);
  assert.equal(wallOver.breachedMetric, "alarm_wall_time");

  // Caller override above 15 minutes is clamped to Cloudflare's hard platform timeout.
  const clampedWallOver = canScheduleAlarm({
    intervalMs: 3_600_000,
    estimatedDurationMsPerAlarm: 900_001,
    maxWallTimeMs: 1_800_000,
    now: FIXED_NOW,
  });
  assert.equal(clampedWallOver.allowed, false);
  assert.equal(clampedWallOver.status, 429);
  assert.equal(clampedWallOver.breachedMetric, "alarm_wall_time");

  const storm = canScheduleAlarm({
    intervalMs: 30_000,
    estimatedDurationMsPerAlarm: 100,
    now: FIXED_NOW,
  });
  assert.equal(storm.allowed, false);
  assert.equal(storm.breachedMetric, "alarm_interval");

  const writesOver = canScheduleAlarm({
    intervalMs: 60_000,
    activeObjects: 100,
    estimatedDurationMsPerAlarm: 100,
    estimatedSqlRowsWrittenPerAlarm: 20,
    now: FIXED_NOW,
  });
  assert.equal(writesOver.allowed, false);
  assert.equal(writesOver.breachedMetric, "sql_rows_written");
  assert.equal(writesOver.retryAfterSeconds, 3_600);

  assert.throws(
    () => canScheduleAlarm({ intervalMs: 0, estimatedDurationMsPerAlarm: 100 }),
    RangeError,
  );
  assert.throws(
    () => canScheduleAlarm({ intervalMs: 60_000, activeObjects: 0, estimatedDurationMsPerAlarm: 100 }),
    RangeError,
  );
});

test("createDurableObjectBudgetExceededResponse emits hardened 429 JSON with Retry-After", async () => {
  const decision = evaluateDurableObjectDailyGuard({
    usedRequests: 90_000,
    requestedRequests: 1,
    usedGbSeconds: 0,
    usedSqlRowsRead: 0,
    usedSqlRowsWritten: 0,
    now: FIXED_NOW,
  });
  const res = createDurableObjectBudgetExceededResponse(decision);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(res.headers.get("Retry-After"), "3600");
  const body = await res.json();
  assert.equal(body.error, "free_tier_cap_exceeded");
  assert.equal(body.resource, "durable_objects_requests");
});

test("reserveDurableObjectSqlBudget counts ledger reads/writes, rolls back on breach, and enforces per-object + account caps", () => {
  const storage = createMockSqlStorage({ databaseSize: 1_000 });
  ensureDurableObjectSpendCountersTable(storage);

  // 5 positive meters (requests, gbSeconds, rowsRead, rowsWritten, alarms) ->
  // ledger reads = 5, ledger writes = 5 * 2 = 10, pre-flight ledger headroom = 8,192 bytes.
  const ok = reserveDurableObjectSqlBudget(storage, {
    requests: 1,
    durationMs: 1_000, // 125 milli-GB-s
    sqlRowsRead: 50,
    sqlRowsWritten: 5,
    alarms: 1,
    perObjectStorageBytesCap: 20_000,
    caps: {
      requestsPerDay: 10,
      sqlRowsWrittenPerDay: 20, // 15 used on first call
      alarmsPerDay: 2,
      storageBytesCap: 20_000,
    },
    now: FIXED_NOW,
  });
  assert.equal(ok.allowed, true);
  assert.equal(ok.status, 200);
  assert.equal(ok.used.requests, 1);
  assert.equal(ok.used.gbSecondsMilli, 125);
  assert.equal(ok.used.gbSeconds, 0.125);
  assert.equal(ok.used.sqlRowsRead, 65); // 50 + 5 snapshot reads + 5 * 2 upsert reads
  assert.equal(ok.used.sqlRowsWritten, 15); // 5 + 10 ledger writes
  assert.equal(ok.used.alarms, 1);
  assert.equal(ok.used.databaseSizeBytes, 1_000);

  // Second call needs 12 writes (2 app + 10 ledger): 15 + 12 = 27 > 20 -> rolled back.
  const denied = reserveDurableObjectSqlBudget(storage, {
    requests: 1,
    durationMs: 1_000,
    sqlRowsRead: 10,
    sqlRowsWritten: 2,
    alarms: 1,
    perObjectStorageBytesCap: 20_000,
    caps: {
      requestsPerDay: 10,
      sqlRowsWrittenPerDay: 20,
      alarmsPerDay: 2,
      storageBytesCap: 20_000,
    },
    now: FIXED_NOW,
  });
  assert.equal(denied.allowed, false);
  assert.equal(denied.status, 429);
  assert.equal(denied.breachedMetric, "sql_rows_written");
  assert.equal(denied.retryAfterSeconds, 3_600);
  assert.deepEqual(denied.used, ok.used);

  // Breach perObjectStorageBytesCap via databaseSize + requestedStorageBytes + headroom.
  const storageDenied = reserveDurableObjectSqlBudget(storage, {
    requests: 1,
    requestedStorageBytes: 11_001, // 1000 + 11001 + 8192 = 20193 > 20000
    perObjectStorageBytesCap: 20_000,
    caps: { storageBytesCap: 4_500_000_000 },
    now: FIXED_NOW,
  });
  assert.equal(storageDenied.allowed, false);
  assert.equal(storageDenied.breachedMetric, "storage_bytes");
  assert.deepEqual(storageDenied.used, ok.used);
  assert.deepEqual(getDurableObjectSqlUsage(storage, FIXED_NOW), ok.used);

  // Multi-object account-wide storage check: two 2 GB objects + third growing 400 MB -> 600 MB blocked.
  const thirdDo = createMockSqlStorage({ databaseSize: 400_000_000 });
  const accountDenied = reserveDurableObjectSqlBudget(thirdDo, {
    requests: 1,
    requestedStorageBytes: 200_000_000,
    perObjectStorageBytesCap: 900_000_000, // fits <= 1 GB Free per-object limit
    otherObjectsStoredBytes: 4_000_000_000, // 4.0 + 0.4 + 0.2 = 4.6 GB > 4.5 GB account cap
    now: FIXED_NOW,
  });
  assert.equal(accountDenied.allowed, false);
  assert.equal(accountDenied.breachedMetric, "storage_bytes");
  assert.equal(getDurableObjectSqlUsage(thirdDo, FIXED_NOW).requests, 0);

  // Missing or > 1 GB Workers Free per-object cap fails closed with RangeError.
  assert.throws(
    () => reserveDurableObjectSqlBudget(storage, { requests: 1, now: FIXED_NOW }),
    RangeError,
  );
  assert.throws(
    () =>
      reserveDurableObjectSqlBudget(storage, {
        requests: 1,
        perObjectStorageBytesCap:
          CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.perObjectStorageBytesLimit + 1,
        now: FIXED_NOW,
      }),
    RangeError,
  );

  // Missing transactionSync throws TypeError before issuing any SQL statements.
  let noTxQueries = 0;
  const noTx = {
    sql: {
      databaseSize: 1_000,
      exec() {
        noTxQueries += 1;
        return { toArray: () => [] };
      },
    },
  };
  assert.throws(
    () =>
      reserveDurableObjectSqlBudget(noTx, {
        requests: 1,
        sqlRowsWritten: 1,
        perObjectStorageBytesCap: 45_000_000,
        caps: { sqlRowsWrittenPerDay: 5 },
        now: FIXED_NOW,
      }),
    TypeError,
  );
  assert.equal(noTxQueries, 0);

  // Negative ledgerPageHeadroomBytes fails closed with RangeError.
  assert.throws(
    () =>
      reserveDurableObjectSqlBudget(storage, {
        requests: 1,
        perObjectStorageBytesCap: 45_000_000,
        ledgerPageHeadroomBytes: -1,
        now: FIXED_NOW,
      }),
    RangeError,
  );

  // Zero-meter storage-only check charges 0 ledger headroom.
  const storageOnlyStorage = createMockSqlStorage({ databaseSize: 1_000 });
  const storageOnlyOk = reserveDurableObjectSqlBudget(storageOnlyStorage, {
    requestedStorageBytes: 500,
    perObjectStorageBytesCap: 1_500,
    now: FIXED_NOW,
  });
  assert.equal(storageOnlyOk.allowed, true);
  assert.equal(storageOnlyOk.status, 200);

  // Mutually exclusive durationMs and gbSeconds.
  assert.throws(
    () =>
      reserveDurableObjectSqlBudget(storage, {
        durationMs: 100,
        gbSeconds: 0.1,
        perObjectStorageBytesCap: 45_000_000,
      }),
    RangeError,
  );
});

test("regression guards: milli-GB-s exact roundtrip, missing databaseSize cap, uncapped alarm overflow, and D1 alarm/storage checks", async () => {
  // 2007 milli-GB-s exact boundary (avoids float roundtrip drift to 2008).
  const exactAlarm = canScheduleAlarm({
    intervalMs: 3_600_000,
    activeObjects: 1,
    estimatedDurationMsPerAlarm: 16_056, // 16056 * 128 / 1024 = 2007 milli-GB-s exact
    caps: { gbSecondsPerDay: 2.007 },
    now: FIXED_NOW,
  });
  assert.equal(exactAlarm.allowed, true);
  assert.equal(exactAlarm.status, 200);

  // Missing databaseSize still enforces perObjectStorageBytesCap against requestedStorageBytes.
  const noSizeStorage = createMockSqlStorage({ databaseSize: undefined });
  const sizeDenied = reserveDurableObjectSqlBudget(noSizeStorage, {
    requests: 1,
    requestedStorageBytes: 1_001,
    perObjectStorageBytesCap: 1_000,
    now: FIXED_NOW,
  });
  assert.equal(sizeDenied.allowed, false);
  assert.equal(sizeDenied.breachedMetric, "storage_bytes");
  assert.equal(getDurableObjectSqlUsage(noSizeStorage, FIXED_NOW).requests, 0);

  // Uncapped alarms overflow throws RangeError BEFORE mutating requests.
  const alarmOverflowStorage = createMockSqlStorage();
  alarmOverflowStorage.rows.set(
    `${DURABLE_OBJECT_SPEND_METERS.alarms}\u00002026-12-28`,
    Number.MAX_SAFE_INTEGER,
  );
  assert.throws(
    () =>
      reserveDurableObjectSqlBudget(alarmOverflowStorage, {
        requests: 1,
        alarms: 1,
        perObjectStorageBytesCap: 45_000_000,
        now: FIXED_NOW,
      }),
    RangeError,
  );
  assert.equal(getDurableObjectSqlUsage(alarmOverflowStorage, FIXED_NOW).requests, 0);

  // reserveDurableObjectD1Budget rejects requestedStorageBytes > 0 and records uncapped alarms.
  const captured = [];
  const mockDb = {
    prepare(query) {
      return {
        bind(...values) {
          captured.push({ query, values });
          return this;
        },
        async first() {
          return { used: 1 };
        },
        async run() {
          return { results: [] };
        },
      };
    },
    async batch() {
      return [];
    },
  };
  await assert.rejects(
    () => reserveDurableObjectD1Budget(mockDb, { requestedStorageBytes: 10, now: FIXED_NOW }),
    RangeError,
  );
  const alarmRes = await reserveDurableObjectD1Budget(mockDb, {
    alarms: 2,
    now: FIXED_NOW,
  });
  assert.equal(alarmRes.allowed, true);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].values[0], DURABLE_OBJECT_SPEND_METERS.alarms);
  assert.equal(captured[0].values[1], "2026-12-28");
  assert.equal(captured[0].values[2], 2);
  assert.equal(captured[0].values[3], Number.MAX_SAFE_INTEGER);

  // Pre-flight ledger-page headroom check fails closed with zero DDL/SELECT/INSERT near storage cap.
  let headroomCreates = 0;
  let headroomInserts = 0;
  let headroomSelects = 0;
  const headroomStorage = {
    sql: {
      databaseSize: 1_000,
      exec(query) {
        const trimmed = query.trim();
        if (trimmed.startsWith("SELECT 1 FROM sqlite_master")) {
          return { toArray: () => [] };
        }
        if (trimmed.startsWith("CREATE TABLE")) {
          headroomCreates += 1;
          return { toArray: () => [] };
        }
        if (trimmed.startsWith("SELECT used")) {
          headroomSelects += 1;
          return { toArray: () => [] };
        }
        if (trimmed.startsWith("INSERT INTO spend_counters")) {
          headroomInserts += 1;
          return { toArray: () => [{ used: 1 }] };
        }
        throw new Error(`Unexpected SQL: ${query}`);
      },
    },
    transactionSync(closure) {
      return closure();
    },
  };
  const headroomDenied = reserveDurableObjectSqlBudget(headroomStorage, {
    requests: 1,
    perObjectStorageBytesCap: 8_000, // 1,000 + 8,192 headroom > 8,000
    now: FIXED_NOW,
  });
  assert.equal(headroomDenied.allowed, false);
  assert.equal(headroomDenied.status, 429);
  assert.equal(headroomDenied.breachedMetric, "storage_bytes");
  assert.equal(headroomCreates, 0);
  assert.equal(headroomInserts, 0);
  assert.equal(headroomSelects, 0);

  // Post-write databaseSize growth beyond pre-flight headroom (3 pages) rolls back the transaction.
  let selectCount = 0;
  let dbSizeNow = 1_000;
  const rows = new Map();
  const growingStorage = {
    sql: {
      get databaseSize() {
        return dbSizeNow;
      },
      exec(query, ...bindings) {
        const trimmed = query.trim();
        if (trimmed.startsWith("CREATE TABLE")) return { toArray: () => [] };
        if (trimmed.startsWith("SELECT used")) {
          selectCount += 1;
          const key = `${bindings[0]}\u0000${bindings[1]}`;
          return rows.has(key) ? { toArray: () => [{ used: rows.get(key) }] } : { toArray: () => [] };
        }
        if (trimmed.startsWith("INSERT INTO spend_counters")) {
          const key = `${bindings[0]}\u0000${bindings[1]}`;
          const next = (rows.get(key) ?? 0) + bindings[2];
          rows.set(key, next);
          dbSizeNow = 1_000 + 12_288; // simulates multi-page SQLite growth past 8,192-byte headroom
          return { toArray: () => [{ used: next }] };
        }
        throw new Error(`Unexpected SQL: ${query}`);
      },
    },
    transactionSync(closure) {
      const backup = new Map(rows);
      try {
        return closure();
      } catch (err) {
        rows.clear();
        for (const [k, v] of backup.entries()) rows.set(k, v);
        dbSizeNow = 1_000;
        throw err;
      }
    },
  };
  const grownDenied = reserveDurableObjectSqlBudget(growingStorage, {
    requests: 1,
    perObjectStorageBytesCap: 12_000, // passes pre-flight (1,000 + 8,192 <= 12,000), fails post-write (13,288 > 12,000)
    now: FIXED_NOW,
  });
  assert.equal(grownDenied.allowed, false);
  assert.equal(grownDenied.breachedMetric, "storage_bytes");
  assert.equal(grownDenied.used.requests, 0);
  // Denial returns cached pre-write snapshot instead of reading a second snapshot (5 SELECTs, not 10).
  assert.equal(selectCount, 5);
  assert.equal(rows.size, 0);
});
