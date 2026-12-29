// SPDX-License-Identifier: Apache-2.0
// Zero-dependency fail-closed free-tier guards for SQLite-backed Durable Objects.
// Source limits: developers.cloudflare.com/durable-objects/platform/{limits,pricing}/ (verified 2026-12-26).
// Zero node:* imports: compatible with Cloudflare Workers (workerd) and Node >=24.

import {
  CLOUDFLARE_FREE_TIER_LIMITS,
  createBudgetExceededResponse,
  type BudgetExceededResponseOptions,
} from "../core/limits.js";
import {
  SPEND_COUNTERS_MIGRATION_SQL,
  reserveD1BudgetAll,
  type D1BudgetReservation,
  type D1DatabaseLike,
} from "../workers-ai/d1-budget.js";
import { secondsUntilUtcMidnight, utcDayPeriod } from "../workers-ai/neurons.js";

const DO_LIMITS = CLOUDFLARE_FREE_TIER_LIMITS.durableObjects;
const MS_PER_DAY = 86_400_000;
const MILLI = 1_000;

export const DURABLE_OBJECT_DEFAULT_MEMORY_MB = DO_LIMITS.memoryMb;
export const DURABLE_OBJECT_MIN_ALARM_INTERVAL_MS = DO_LIMITS.minAlarmIntervalMs;
/** Conservative worst-case SQLite row writes per `spend_counters` upsert (row + PK autoindex). */
export const DURABLE_OBJECT_SQL_LEDGER_WRITES_PER_METER = 2;
/** Number of `SELECT` counter lookups performed by `reserveDurableObjectSqlBudget` before writing. */
export const DURABLE_OBJECT_SQL_LEDGER_READS = 5;
/** Conservative worst-case SQLite row reads per `spend_counters` upsert (PK lookup + conflict row). */
export const DURABLE_OBJECT_SQL_LEDGER_READS_PER_UPSERT = 2;
/** Conservative pre-flight SQLite page headroom (2 x 4 KiB pages for table + PK index split) before ledger upserts. */
export const DURABLE_OBJECT_SQL_LEDGER_PAGE_HEADROOM_BYTES = 8_192;

export const DURABLE_OBJECT_SPEND_METERS = Object.freeze({
  requests: "do_requests",
  gbSecondsMilli: "do_gb_ms",
  sqlRowsRead: "do_sql_rows_read",
  sqlRowsWritten: "do_sql_rows_written",
  alarms: "do_alarms",
});

export const DO_SPEND_COUNTERS_MIGRATION_SQL = SPEND_COUNTERS_MIGRATION_SQL;

export interface DurableObjectSqlCursorLike<T = Record<string, unknown>> {
  readonly rowsRead?: number;
  readonly rowsWritten?: number;
  readonly columnNames?: readonly string[];
  toArray(): T[];
}

export interface DurableObjectSqlStorageLike {
  readonly databaseSize?: number;
  exec(query: string, ...bindings: unknown[]): DurableObjectSqlCursorLike<Record<string, unknown>>;
}

export interface DurableObjectSqlOnlyStorageLike {
  readonly sql: DurableObjectSqlStorageLike;
}

export interface DurableObjectStorageLike extends DurableObjectSqlOnlyStorageLike {
  transactionSync<T>(closure: () => T): T;
}

export type DurableObjectDailyMetric =
  | "requests"
  | "gb_seconds"
  | "sql_rows_read"
  | "sql_rows_written";

export type DurableObjectStorageMetric = "storage_bytes" | "classes";

export type DurableObjectAlarmMetric =
  | DurableObjectDailyMetric
  | "alarm_wall_time"
  | "alarm_interval";

export type DurableObjectBudgetMetric =
  | DurableObjectDailyMetric
  | DurableObjectStorageMetric
  | DurableObjectAlarmMetric
  | "alarms";

export interface DurableObjectDurationInput {
  readonly durationMs: number;
  readonly memoryMb?: number | undefined;
}

export interface DurableObjectDailyCaps {
  readonly requestsPerDay?: number | undefined;
  readonly gbSecondsPerDay?: number | undefined;
  readonly sqlRowsReadPerDay?: number | undefined;
  readonly sqlRowsWrittenPerDay?: number | undefined;
}

export interface DurableObjectDailyGuardInput {
  readonly usedRequests: number;
  readonly requestedRequests?: number | undefined;
  readonly usedGbSeconds: number;
  readonly requestedGbSeconds?: number | undefined;
  readonly usedSqlRowsRead: number;
  readonly requestedSqlRowsRead?: number | undefined;
  readonly usedSqlRowsWritten: number;
  readonly requestedSqlRowsWritten?: number | undefined;
  readonly caps?: DurableObjectDailyCaps | undefined;
  readonly now?: Date | undefined;
}

export interface DurableObjectDailyRemaining {
  readonly requests: number;
  readonly gbSeconds: number;
  readonly sqlRowsRead: number;
  readonly sqlRowsWritten: number;
}

export interface DurableObjectDailyGuardResult {
  readonly allowed: boolean;
  readonly status: 200 | 429;
  readonly breachedMetric: DurableObjectDailyMetric | null;
  readonly breachedMetrics: readonly DurableObjectDailyMetric[];
  readonly remaining: DurableObjectDailyRemaining;
  readonly retryAfterSeconds: number;
}

export interface DurableObjectStorageGuardInput {
  readonly accountStoredBytes: number;
  readonly requestedBytes?: number | undefined;
  readonly storageBytesCap?: number | undefined;
  readonly classCount?: number | undefined;
  readonly requestedClasses?: number | undefined;
  readonly classesCap?: number | undefined;
  readonly now?: Date | undefined;
}

export interface DurableObjectStorageRemaining {
  readonly storageBytes: number;
  readonly classes: number | null;
}

export interface DurableObjectStorageGuardResult {
  readonly allowed: boolean;
  readonly status: 200 | 429;
  readonly breachedMetric: DurableObjectStorageMetric | null;
  readonly breachedMetrics: readonly DurableObjectStorageMetric[];
  readonly remaining: DurableObjectStorageRemaining;
  readonly retryAfterSeconds: number;
}

export interface DurableObjectAlarmScheduleInput {
  readonly intervalMs: number;
  readonly activeObjects?: number | undefined;
  readonly estimatedDurationMsPerAlarm: number;
  readonly estimatedSqlRowsReadPerAlarm?: number | undefined;
  readonly estimatedSqlRowsWrittenPerAlarm?: number | undefined;
  readonly memoryMb?: number | undefined;
  readonly minIntervalMs?: number | undefined;
  readonly maxWallTimeMs?: number | undefined;
  readonly usedRequests?: number | undefined;
  readonly usedGbSeconds?: number | undefined;
  readonly usedSqlRowsRead?: number | undefined;
  readonly usedSqlRowsWritten?: number | undefined;
  readonly caps?: DurableObjectDailyCaps | undefined;
  readonly now?: Date | undefined;
}

export interface DurableObjectAlarmScheduleResult {
  readonly allowed: boolean;
  readonly status: 200 | 429;
  readonly breachedMetric: DurableObjectAlarmMetric | null;
  readonly breachedMetrics: readonly DurableObjectAlarmMetric[];
  readonly projectedAlarmsRemainingToday: number;
  readonly projectedAlarmsPerDay: number;
  readonly remaining: DurableObjectDailyRemaining;
  readonly retryAfterSeconds: number;
}

export interface DurableObjectBudgetDecision {
  readonly allowed: boolean;
  readonly status: 200 | 429;
  readonly breachedMetric: DurableObjectBudgetMetric | null;
  readonly retryAfterSeconds: number;
}

export interface DurableObjectUsageCaps extends DurableObjectDailyCaps {
  readonly storageBytesCap?: number | undefined;
  readonly alarmsPerDay?: number | undefined;
}

export interface DurableObjectReservationInput {
  readonly requests?: number | undefined;
  readonly durationMs?: number | undefined;
  readonly memoryMb?: number | undefined;
  readonly gbSeconds?: number | undefined;
  readonly sqlRowsRead?: number | undefined;
  readonly sqlRowsWritten?: number | undefined;
  readonly alarms?: number | undefined;
  readonly requestedStorageBytes?: number | undefined;
  readonly caps?: DurableObjectUsageCaps | undefined;
  readonly now?: Date | undefined;
}

export interface DurableObjectSqlReservationInput extends DurableObjectReservationInput {
  /** Mandatory explicit per-object SQLite storage cap (must be <= 1 GB Workers Free limit). */
  readonly perObjectStorageBytesCap: number;
  /**
   * Optional point-in-time snapshot of storage bytes held by all other Durable Objects
   * in the account. This is NOT a cross-DO distributed hold: for concurrent growth,
   * allocate fixed `perObjectStorageBytesCap` slices summing to <= 4.5 GB or serialize
   * growth externally through a shared account ledger.
   */
  readonly otherObjectsStoredBytes?: number | undefined;
  /**
   * Conservative pre-flight SQLite page headroom reserved before issuing ledger upserts
   * so near-cap denials fail closed with zero billed writes (defaults to 8,192 bytes / 2 pages).
   */
  readonly ledgerPageHeadroomBytes?: number | undefined;
}

export interface DurableObjectD1ReservationInput {
  readonly requests?: number | undefined;
  readonly durationMs?: number | undefined;
  readonly memoryMb?: number | undefined;
  readonly gbSeconds?: number | undefined;
  readonly sqlRowsRead?: number | undefined;
  readonly sqlRowsWritten?: number | undefined;
  readonly alarms?: number | undefined;
  readonly caps?: Omit<DurableObjectUsageCaps, "storageBytesCap"> | undefined;
  readonly now?: Date | undefined;
}

export interface DurableObjectSqlUsage {
  readonly period: string;
  readonly requests: number;
  readonly gbSecondsMilli: number;
  readonly gbSeconds: number;
  readonly sqlRowsRead: number;
  readonly sqlRowsWritten: number;
  readonly alarms: number;
  readonly databaseSizeBytes: number | null;
}

export interface DurableObjectSqlReservationResult {
  readonly allowed: boolean;
  readonly status: 200 | 429;
  readonly breachedMetric: DurableObjectBudgetMetric | null;
  readonly period: string;
  readonly retryAfterSeconds: number;
  readonly used: DurableObjectSqlUsage;
}

export interface DurableObjectD1ReservationResult {
  readonly allowed: boolean;
  readonly status: 200 | 429;
  readonly period: string;
  readonly retryAfterSeconds: number;
}

function assertNonNegativeSafeInteger(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

function assertPositiveSafeInteger(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive safe integer`);
  }
  return value;
}

function assertNonNegativeFinite(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative finite number`);
  }
  return value;
}

function assertPositiveFinite(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive finite number`);
  }
  return value;
}

function assertSafeSum(a: number, b: number, label: string): number {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) {
    throw new RangeError(`${label} exceeds Number.MAX_SAFE_INTEGER`);
  }
  return sum;
}

function assertSafeProduct(a: number, b: number, label: string): number {
  const prod = a * b;
  if (!Number.isSafeInteger(prod)) {
    throw new RangeError(`${label} exceeds Number.MAX_SAFE_INTEGER`);
  }
  return prod;
}

function ceilMilliGbSeconds(value: number, label: string): number {
  assertNonNegativeFinite(value, label);
  const scaled = value * MILLI;
  if (!Number.isFinite(scaled)) {
    throw new RangeError(`${label} exceeds Number.MAX_SAFE_INTEGER`);
  }
  const rounded = Math.ceil(scaled);
  if (!Number.isSafeInteger(rounded)) {
    throw new RangeError(`${label} exceeds Number.MAX_SAFE_INTEGER`);
  }
  return rounded;
}

function floorMilliGbSeconds(value: number, label: string): number {
  assertNonNegativeFinite(value, label);
  const scaled = value * MILLI;
  if (!Number.isFinite(scaled)) {
    throw new RangeError(`${label} exceeds Number.MAX_SAFE_INTEGER`);
  }
  const rounded = Math.floor(scaled);
  if (!Number.isSafeInteger(rounded)) {
    throw new RangeError(`${label} exceeds Number.MAX_SAFE_INTEGER`);
  }
  return rounded;
}

function resolveNow(now?: Date): Date {
  const resolved = now ?? new Date();
  if (!(resolved instanceof Date) || !Number.isFinite(resolved.getTime())) {
    throw new RangeError("now must be a valid Date");
  }
  return resolved;
}

/**
 * Estimates Durable Object compute duration in GB-seconds.
 * Cloudflare bills fixed 128 MB isolates (128 / 1024 = 0.125 GB).
 */
export function estimateDurableObjectGbSeconds(input: DurableObjectDurationInput): number {
  const durationMs = assertNonNegativeFinite(input.durationMs, "durationMs");
  const memoryMb = assertPositiveFinite(
    input.memoryMb ?? DURABLE_OBJECT_DEFAULT_MEMORY_MB,
    "memoryMb",
  );
  const gbSeconds = (durationMs / 1000) * (memoryMb / 1024);
  if (!Number.isFinite(gbSeconds)) {
    throw new RangeError("gbSeconds exceeds finite range");
  }
  return gbSeconds;
}

/**
 * Fail-closed integer milli-GB-seconds estimator (`Math.ceil((durationMs * memoryMb) / 1024)`).
 * Suitable for exact integer `spend_counters` storage without float drift.
 */
export function estimateDurableObjectMilliGbSeconds(input: DurableObjectDurationInput): number {
  const durationMs = assertNonNegativeFinite(input.durationMs, "durationMs");
  const memoryMb = assertPositiveFinite(
    input.memoryMb ?? DURABLE_OBJECT_DEFAULT_MEMORY_MB,
    "memoryMb",
  );
  const numerator = durationMs * memoryMb;
  if (!Number.isFinite(numerator)) {
    throw new RangeError("durationMs * memoryMb exceeds finite range");
  }
  const milli = Math.ceil(numerator / 1024);
  if (!Number.isSafeInteger(milli)) {
    throw new RangeError("milliGbSeconds exceeds Number.MAX_SAFE_INTEGER");
  }
  return milli;
}

function evaluateDailyGuardWithMilli(
  input: Omit<DurableObjectDailyGuardInput, "usedGbSeconds" | "requestedGbSeconds"> & {
    readonly usedGbMilli: number;
    readonly requestedGbMilli: number;
  },
): DurableObjectDailyGuardResult {
  const usedRequests = assertNonNegativeSafeInteger(input.usedRequests, "usedRequests");
  const requestedRequests = assertNonNegativeSafeInteger(
    input.requestedRequests ?? 0,
    "requestedRequests",
  );
  const usedGbMilli = assertNonNegativeSafeInteger(input.usedGbMilli, "usedGbSeconds");
  const requestedGbMilli = assertNonNegativeSafeInteger(
    input.requestedGbMilli,
    "requestedGbSeconds",
  );
  const usedSqlRowsRead = assertNonNegativeSafeInteger(input.usedSqlRowsRead, "usedSqlRowsRead");
  const requestedSqlRowsRead = assertNonNegativeSafeInteger(
    input.requestedSqlRowsRead ?? 0,
    "requestedSqlRowsRead",
  );
  const usedSqlRowsWritten = assertNonNegativeSafeInteger(
    input.usedSqlRowsWritten,
    "usedSqlRowsWritten",
  );
  const requestedSqlRowsWritten = assertNonNegativeSafeInteger(
    input.requestedSqlRowsWritten ?? 0,
    "requestedSqlRowsWritten",
  );

  const requestsCap = assertNonNegativeSafeInteger(
    input.caps?.requestsPerDay ?? DO_LIMITS.requestsPerDaySafeCap,
    "caps.requestsPerDay",
  );
  const gbMilliCap = floorMilliGbSeconds(
    input.caps?.gbSecondsPerDay ?? DO_LIMITS.gbSecondsPerDaySafeCap,
    "caps.gbSecondsPerDay",
  );
  const rowsReadCap = assertNonNegativeSafeInteger(
    input.caps?.sqlRowsReadPerDay ?? DO_LIMITS.sqlRowsReadPerDaySafeCap,
    "caps.sqlRowsReadPerDay",
  );
  const rowsWrittenCap = assertNonNegativeSafeInteger(
    input.caps?.sqlRowsWrittenPerDay ?? DO_LIMITS.sqlRowsWrittenPerDaySafeCap,
    "caps.sqlRowsWrittenPerDay",
  );
  const now = resolveNow(input.now);

  const projectedRequests = assertSafeSum(
    usedRequests,
    requestedRequests,
    "usedRequests + requestedRequests",
  );
  const projectedGbMilli = assertSafeSum(
    usedGbMilli,
    requestedGbMilli,
    "usedGbSeconds + requestedGbSeconds",
  );
  const projectedRowsRead = assertSafeSum(
    usedSqlRowsRead,
    requestedSqlRowsRead,
    "usedSqlRowsRead + requestedSqlRowsRead",
  );
  const projectedRowsWritten = assertSafeSum(
    usedSqlRowsWritten,
    requestedSqlRowsWritten,
    "usedSqlRowsWritten + requestedSqlRowsWritten",
  );

  const breachedMetrics: DurableObjectDailyMetric[] = [];
  if (projectedRequests > requestsCap) breachedMetrics.push("requests");
  if (projectedGbMilli > gbMilliCap) breachedMetrics.push("gb_seconds");
  if (projectedRowsRead > rowsReadCap) breachedMetrics.push("sql_rows_read");
  if (projectedRowsWritten > rowsWrittenCap) breachedMetrics.push("sql_rows_written");

  const allowed = breachedMetrics.length === 0;
  return {
    allowed,
    status: allowed ? 200 : 429,
    breachedMetric: breachedMetrics[0] ?? null,
    breachedMetrics,
    remaining: {
      requests: usedRequests >= requestsCap ? 0 : requestsCap - usedRequests,
      gbSeconds: (usedGbMilli >= gbMilliCap ? 0 : gbMilliCap - usedGbMilli) / MILLI,
      sqlRowsRead: usedSqlRowsRead >= rowsReadCap ? 0 : rowsReadCap - usedSqlRowsRead,
      sqlRowsWritten: usedSqlRowsWritten >= rowsWrittenCap ? 0 : rowsWrittenCap - usedSqlRowsWritten,
    },
    retryAfterSeconds: allowed ? 0 : secondsUntilUtcMidnight(now),
  };
}

/**
 * Evaluates all 4 daily SQLite Durable Object dimensions against safe caps
 * (default 90% of Cloudflare Workers Free limits).
 * Validates every input before short-circuiting so invalid numbers always throw RangeError.
 */
export function evaluateDurableObjectDailyGuard(
  input: DurableObjectDailyGuardInput,
): DurableObjectDailyGuardResult {
  const usedGbMilli = ceilMilliGbSeconds(input.usedGbSeconds, "usedGbSeconds");
  const requestedGbMilli = ceilMilliGbSeconds(
    input.requestedGbSeconds ?? 0,
    "requestedGbSeconds",
  );
  return evaluateDailyGuardWithMilli({
    usedRequests: input.usedRequests,
    requestedRequests: input.requestedRequests,
    usedGbMilli,
    requestedGbMilli,
    usedSqlRowsRead: input.usedSqlRowsRead,
    requestedSqlRowsRead: input.requestedSqlRowsRead,
    usedSqlRowsWritten: input.usedSqlRowsWritten,
    requestedSqlRowsWritten: input.requestedSqlRowsWritten,
    caps: input.caps,
    now: input.now,
  });
}

/**
 * Evaluates account-wide SQLite Durable Object stored bytes (default 4.5 GB safe cap
 * of 5 GB Free limit) and optional Durable Object class count (default 90 of 100 max).
 */
export function evaluateDurableObjectStorageGuard(
  input: DurableObjectStorageGuardInput,
): DurableObjectStorageGuardResult {
  const accountStoredBytes = assertNonNegativeSafeInteger(
    input.accountStoredBytes,
    "accountStoredBytes",
  );
  const requestedBytes = assertNonNegativeSafeInteger(
    input.requestedBytes ?? 0,
    "requestedBytes",
  );
  const storageBytesCap = assertNonNegativeSafeInteger(
    input.storageBytesCap ?? DO_LIMITS.storageBytesSafeCap,
    "storageBytesCap",
  );
  const now = resolveNow(input.now);

  const hasClassCheck =
    input.classCount !== undefined || input.requestedClasses !== undefined;
  const classCount = hasClassCheck
    ? assertNonNegativeSafeInteger(input.classCount ?? 0, "classCount")
    : null;
  const requestedClasses = hasClassCheck
    ? assertNonNegativeSafeInteger(input.requestedClasses ?? 0, "requestedClasses")
    : null;
  const classesCap =
    input.classesCap !== undefined || hasClassCheck
      ? assertNonNegativeSafeInteger(
          input.classesCap ?? DO_LIMITS.safeClassesCap,
          "classesCap",
        )
      : null;

  const projectedBytes = assertSafeSum(
    accountStoredBytes,
    requestedBytes,
    "accountStoredBytes + requestedBytes",
  );
  const projectedClasses =
    classCount !== null && requestedClasses !== null
      ? assertSafeSum(classCount, requestedClasses, "classCount + requestedClasses")
      : null;

  const breachedMetrics: DurableObjectStorageMetric[] = [];
  if (projectedBytes > storageBytesCap) breachedMetrics.push("storage_bytes");
  if (projectedClasses !== null && classesCap !== null && projectedClasses > classesCap) {
    breachedMetrics.push("classes");
  }

  const allowed = breachedMetrics.length === 0;
  return {
    allowed,
    status: allowed ? 200 : 429,
    breachedMetric: breachedMetrics[0] ?? null,
    breachedMetrics,
    remaining: {
      storageBytes:
        accountStoredBytes >= storageBytesCap ? 0 : storageBytesCap - accountStoredBytes,
      classes:
        classCount !== null && classesCap !== null
          ? classCount >= classesCap
            ? 0
            : classesCap - classCount
          : null,
    },
    retryAfterSeconds: allowed ? 0 : secondsUntilUtcMidnight(now),
  };
}

/**
 * Projects Durable Object alarm cadence across active instances and verifies
 * anti-storm interval, 15-minute wall time ceiling, and remaining daily free-tier budget.
 */
export function canScheduleAlarm(
  input: DurableObjectAlarmScheduleInput,
): DurableObjectAlarmScheduleResult {
  const intervalMs = assertPositiveSafeInteger(input.intervalMs, "intervalMs");
  const activeObjects = assertPositiveSafeInteger(input.activeObjects ?? 1, "activeObjects");
  const estimatedDurationMsPerAlarm = assertNonNegativeFinite(
    input.estimatedDurationMsPerAlarm,
    "estimatedDurationMsPerAlarm",
  );
  const estimatedRowsRead = assertNonNegativeSafeInteger(
    input.estimatedSqlRowsReadPerAlarm ?? 0,
    "estimatedSqlRowsReadPerAlarm",
  );
  const estimatedRowsWritten = assertNonNegativeSafeInteger(
    input.estimatedSqlRowsWrittenPerAlarm ?? 0,
    "estimatedSqlRowsWrittenPerAlarm",
  );
  const memoryMb = assertPositiveFinite(
    input.memoryMb ?? DURABLE_OBJECT_DEFAULT_MEMORY_MB,
    "memoryMb",
  );
  const minIntervalMs = assertPositiveSafeInteger(
    input.minIntervalMs ?? DURABLE_OBJECT_MIN_ALARM_INTERVAL_MS,
    "minIntervalMs",
  );
  const platformMaxWallTimeMs = DO_LIMITS.alarmWallTimeSecondsMax * MILLI;
  const maxWallTimeMs = Math.min(
    platformMaxWallTimeMs,
    assertPositiveSafeInteger(input.maxWallTimeMs ?? platformMaxWallTimeMs, "maxWallTimeMs"),
  );
  const now = resolveNow(input.now);

  const msUntilMidnight = secondsUntilUtcMidnight(now) * MILLI;
  const firesRemainingPerObject = Math.max(1, Math.ceil(msUntilMidnight / intervalMs));
  const firesPerDayPerObject = Math.ceil(MS_PER_DAY / intervalMs);
  const projectedAlarmsRemainingToday = assertSafeProduct(
    firesRemainingPerObject,
    activeObjects,
    "projectedAlarmsRemainingToday",
  );
  const projectedAlarmsPerDay = assertSafeProduct(
    firesPerDayPerObject,
    activeObjects,
    "projectedAlarmsPerDay",
  );

  const perAlarmGbMilli = estimateDurableObjectMilliGbSeconds({
    durationMs: estimatedDurationMsPerAlarm,
    memoryMb,
  });
  const projectedGbMilli = assertSafeProduct(
    perAlarmGbMilli,
    projectedAlarmsRemainingToday,
    "projectedGbSeconds",
  );
  const projectedRowsRead = assertSafeProduct(
    estimatedRowsRead,
    projectedAlarmsRemainingToday,
    "projectedSqlRowsRead",
  );
  const projectedRowsWritten = assertSafeProduct(
    estimatedRowsWritten,
    projectedAlarmsRemainingToday,
    "projectedSqlRowsWritten",
  );

  const usedGbMilli = ceilMilliGbSeconds(input.usedGbSeconds ?? 0, "usedGbSeconds");
  const daily = evaluateDailyGuardWithMilli({
    usedRequests: input.usedRequests ?? 0,
    requestedRequests: projectedAlarmsRemainingToday,
    usedGbMilli,
    requestedGbMilli: projectedGbMilli,
    usedSqlRowsRead: input.usedSqlRowsRead ?? 0,
    requestedSqlRowsRead: projectedRowsRead,
    usedSqlRowsWritten: input.usedSqlRowsWritten ?? 0,
    requestedSqlRowsWritten: projectedRowsWritten,
    caps: input.caps,
    now,
  });

  const breachedMetrics: DurableObjectAlarmMetric[] = [];
  if (estimatedDurationMsPerAlarm > maxWallTimeMs) breachedMetrics.push("alarm_wall_time");
  if (intervalMs < minIntervalMs) breachedMetrics.push("alarm_interval");
  for (const metric of daily.breachedMetrics) {
    breachedMetrics.push(metric);
  }

  const allowed = breachedMetrics.length === 0;
  return {
    allowed,
    status: allowed ? 200 : 429,
    breachedMetric: breachedMetrics[0] ?? null,
    breachedMetrics,
    projectedAlarmsRemainingToday,
    projectedAlarmsPerDay,
    remaining: daily.remaining,
    retryAfterSeconds: allowed ? 0 : secondsUntilUtcMidnight(now),
  };
}

/**
 * Returns a hardened HTTP 429 JSON response from any Durable Object guard decision.
 */
export function createDurableObjectBudgetExceededResponse(
  decision: DurableObjectBudgetDecision,
  options: BudgetExceededResponseOptions = {},
): Response {
  const resource = decision.breachedMetric
    ? `durable_objects_${decision.breachedMetric}`
    : "durable_objects";
  const retryAfter = options.retryAfterSeconds ?? decision.retryAfterSeconds;
  return createBudgetExceededResponse(resource, {
    ...options,
    retryAfterSeconds: retryAfter,
  });
}

function readSqlCounter(
  sql: DurableObjectSqlStorageLike,
  meter: string,
  period: string,
): number {
  const rows = sql
    .exec("SELECT used FROM spend_counters WHERE meter = ?1 AND period = ?2", meter, period)
    .toArray();
  const first = rows[0];
  if (!first) return 0;
  const raw = first.used;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
    throw new RangeError(`spend_counters row for ${meter}/${period} is invalid`);
  }
  return raw;
}

function upsertSqlCounter(
  sql: DurableObjectSqlStorageLike,
  meter: string,
  period: string,
  amount: number,
  cap: number,
): number | null {
  const rows = sql
    .exec(
      "INSERT INTO spend_counters (meter, period, used) VALUES (?1, ?2, ?3) " +
        "ON CONFLICT (meter, period) DO UPDATE SET used = used + ?3 WHERE used + ?3 <= ?4 " +
        "RETURNING used",
      meter,
      period,
      amount,
      cap,
    )
    .toArray();
  const first = rows[0];
  if (!first) return null;
  const used = first.used;
  if (typeof used !== "number" || !Number.isSafeInteger(used) || used < 0) {
    return null;
  }
  return used;
}

function readDatabaseSizeBytes(sql: DurableObjectSqlStorageLike): number | null {
  return typeof sql.databaseSize === "number" &&
    Number.isFinite(sql.databaseSize) &&
    sql.databaseSize >= 0
    ? Math.ceil(sql.databaseSize)
    : null;
}

function hasSpendCountersTable(sql: DurableObjectSqlStorageLike): boolean {
  const rows = sql
    .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'spend_counters'")
    .toArray();
  return rows.length > 0;
}

function readSnapshotFromSql(sql: DurableObjectSqlStorageLike, period: string): DurableObjectSqlUsage {
  const requests = readSqlCounter(sql, DURABLE_OBJECT_SPEND_METERS.requests, period);
  const gbSecondsMilli = readSqlCounter(sql, DURABLE_OBJECT_SPEND_METERS.gbSecondsMilli, period);
  const sqlRowsRead = readSqlCounter(sql, DURABLE_OBJECT_SPEND_METERS.sqlRowsRead, period);
  const sqlRowsWritten = readSqlCounter(sql, DURABLE_OBJECT_SPEND_METERS.sqlRowsWritten, period);
  const alarms = readSqlCounter(sql, DURABLE_OBJECT_SPEND_METERS.alarms, period);
  return {
    period,
    requests,
    gbSecondsMilli,
    gbSeconds: gbSecondsMilli / MILLI,
    sqlRowsRead,
    sqlRowsWritten,
    alarms,
    databaseSizeBytes: readDatabaseSizeBytes(sql),
  };
}

/**
 * Ensures the `spend_counters` table exists inside a SQLite Durable Object.
 */
export function ensureDurableObjectSpendCountersTable(storage: DurableObjectSqlOnlyStorageLike): void {
  storage.sql.exec(DO_SPEND_COUNTERS_MIGRATION_SQL);
}

/**
 * Reads today's `spend_counters` usage and `storage.sql.databaseSize` from a SQLite Durable Object.
 */
export function getDurableObjectSqlUsage(
  storage: DurableObjectSqlOnlyStorageLike,
  now?: Date,
): DurableObjectSqlUsage {
  const period = utcDayPeriod(resolveNow(now));
  ensureDurableObjectSpendCountersTable(storage);
  return readSnapshotFromSql(storage.sql, period);
}

interface NormalizedReservation {
  readonly requests: number;
  readonly gbSecondsMilli: number;
  readonly sqlRowsRead: number;
  readonly sqlRowsWritten: number;
  readonly alarms: number;
  readonly requestedStorageBytes: number;
  readonly requestsCap: number;
  readonly gbSecondsMilliCap: number;
  readonly sqlRowsReadCap: number;
  readonly sqlRowsWrittenCap: number;
  readonly alarmsCap: number | null;
  readonly storageBytesCap: number;
  readonly now: Date;
  readonly period: string;
}

function normalizeReservation(input: DurableObjectReservationInput): NormalizedReservation {
  const requests = assertNonNegativeSafeInteger(input.requests ?? 0, "requests");
  const hasDuration = input.durationMs !== undefined;
  const hasGbSeconds = input.gbSeconds !== undefined;
  if (hasDuration && hasGbSeconds) {
    throw new RangeError("Provide either durationMs or gbSeconds, not both");
  }
  const memoryMb =
    input.memoryMb !== undefined
      ? assertPositiveFinite(input.memoryMb, "memoryMb")
      : DURABLE_OBJECT_DEFAULT_MEMORY_MB;
  const gbSecondsMilli = hasDuration
    ? estimateDurableObjectMilliGbSeconds({ durationMs: input.durationMs!, memoryMb })
    : hasGbSeconds
      ? ceilMilliGbSeconds(input.gbSeconds!, "gbSeconds")
      : 0;
  const sqlRowsRead = assertNonNegativeSafeInteger(input.sqlRowsRead ?? 0, "sqlRowsRead");
  const sqlRowsWritten = assertNonNegativeSafeInteger(input.sqlRowsWritten ?? 0, "sqlRowsWritten");
  const alarms = assertNonNegativeSafeInteger(input.alarms ?? 0, "alarms");
  const requestedStorageBytes = assertNonNegativeSafeInteger(
    input.requestedStorageBytes ?? 0,
    "requestedStorageBytes",
  );

  const requestsCap = assertNonNegativeSafeInteger(
    input.caps?.requestsPerDay ?? DO_LIMITS.requestsPerDaySafeCap,
    "caps.requestsPerDay",
  );
  const gbSecondsMilliCap = floorMilliGbSeconds(
    input.caps?.gbSecondsPerDay ?? DO_LIMITS.gbSecondsPerDaySafeCap,
    "caps.gbSecondsPerDay",
  );
  const sqlRowsReadCap = assertNonNegativeSafeInteger(
    input.caps?.sqlRowsReadPerDay ?? DO_LIMITS.sqlRowsReadPerDaySafeCap,
    "caps.sqlRowsReadPerDay",
  );
  const sqlRowsWrittenCap = assertNonNegativeSafeInteger(
    input.caps?.sqlRowsWrittenPerDay ?? DO_LIMITS.sqlRowsWrittenPerDaySafeCap,
    "caps.sqlRowsWrittenPerDay",
  );
  const alarmsCap =
    input.caps?.alarmsPerDay !== undefined
      ? assertNonNegativeSafeInteger(input.caps.alarmsPerDay, "caps.alarmsPerDay")
      : null;
  const storageBytesCap = assertNonNegativeSafeInteger(
    input.caps?.storageBytesCap ?? DO_LIMITS.storageBytesSafeCap,
    "caps.storageBytesCap",
  );
  const now = resolveNow(input.now);

  return {
    requests,
    gbSecondsMilli,
    sqlRowsRead,
    sqlRowsWritten,
    alarms,
    requestedStorageBytes,
    requestsCap,
    gbSecondsMilliCap,
    sqlRowsReadCap,
    sqlRowsWrittenCap,
    alarmsCap,
    storageBytesCap,
    now,
    period: utcDayPeriod(now),
  };
}

class SqlBudgetAbort extends Error {
  constructor(
    readonly metric: DurableObjectBudgetMetric,
    readonly snapshot: DurableObjectSqlUsage,
  ) {
    super(`Durable Object budget exceeded: ${metric}`);
  }
}

/**
 * Atomically checks storage size and reserves daily Durable Object meters inside
 * `storage.sql` (`spend_counters` compatible). Rolls back all mutations if any meter
 * or post-write `databaseSize` breaches.
 *
 * Note: `otherObjectsStoredBytes` is a point-in-time snapshot, not a cross-DO hold.
 * For repeated-429 / high-volume paths, prefer `reserveDurableObjectD1Budget()` so
 * denied requests do not consume metered DO SQLite reads.
 */
export function reserveDurableObjectSqlBudget(
  storage: DurableObjectStorageLike,
  input: DurableObjectSqlReservationInput,
): DurableObjectSqlReservationResult {
  const req = normalizeReservation(input);
  const perObjectStorageBytesCap = assertNonNegativeSafeInteger(
    input.perObjectStorageBytesCap,
    "perObjectStorageBytesCap",
  );
  if (perObjectStorageBytesCap > DO_LIMITS.perObjectStorageBytesLimit) {
    throw new RangeError(
      `perObjectStorageBytesCap must not exceed ${DO_LIMITS.perObjectStorageBytesLimit} bytes`,
    );
  }
  const otherObjectsStoredBytes = assertNonNegativeSafeInteger(
    input.otherObjectsStoredBytes ?? 0,
    "otherObjectsStoredBytes",
  );
  const resolvedLedgerHeadroomBytes = assertNonNegativeSafeInteger(
    input.ledgerPageHeadroomBytes ?? DURABLE_OBJECT_SQL_LEDGER_PAGE_HEADROOM_BYTES,
    "ledgerPageHeadroomBytes",
  );
  if (!storage || typeof storage.transactionSync !== "function") {
    throw new TypeError(
      "reserveDurableObjectSqlBudget requires storage.transactionSync for atomic rollback on cap or post-write databaseSize breaches",
    );
  }

  const hasAnyMeter =
    req.requests > 0 ||
    req.gbSecondsMilli > 0 ||
    req.sqlRowsRead > 0 ||
    req.sqlRowsWritten > 0 ||
    req.alarms > 0;
  const ledgerHeadroomBytes = hasAnyMeter ? resolvedLedgerHeadroomBytes : 0;
  const extraMeters =
    (req.requests > 0 ? 1 : 0) + (req.gbSecondsMilli > 0 ? 1 : 0) + (req.alarms > 0 ? 1 : 0);
  const totalUpserts = hasAnyMeter ? extraMeters + 2 : 0; // +2 for sql_rows_read and sql_rows_written
  const effectiveRowsRead = hasAnyMeter
    ? assertSafeSum(
        req.sqlRowsRead,
        DURABLE_OBJECT_SQL_LEDGER_READS +
          totalUpserts * DURABLE_OBJECT_SQL_LEDGER_READS_PER_UPSERT,
        "sqlRowsRead + ledgerReads",
      )
    : 0;
  const effectiveRowsWritten = hasAnyMeter
    ? assertSafeSum(
        req.sqlRowsWritten,
        totalUpserts * DURABLE_OBJECT_SQL_LEDGER_WRITES_PER_METER,
        "sqlRowsWritten + ledgerWrites",
      )
    : 0;

  const runAttempt = (): DurableObjectSqlUsage => {
    // Check pre-flight storage + ledger page headroom BEFORE DDL or counter reads so
    // cold near-cap DOs never create spend_counters or trigger billed SQLite writes.
    const preWriteDbSize = readDatabaseSizeBytes(storage.sql);
    const baseObjectProjectedBytes = assertSafeSum(
      preWriteDbSize ?? 0,
      req.requestedStorageBytes,
      "databaseSizeBytes + requestedStorageBytes",
    );
    const preWriteObjectProjectedBytes = assertSafeSum(
      baseObjectProjectedBytes,
      ledgerHeadroomBytes,
      "databaseSizeBytes + requestedStorageBytes + ledgerPageHeadroomBytes",
    );
    if (
      preWriteObjectProjectedBytes > perObjectStorageBytesCap ||
      assertSafeSum(
        otherObjectsStoredBytes,
        preWriteObjectProjectedBytes,
        "accountStoredBytes + requestedStorageBytes + ledgerPageHeadroomBytes",
      ) > req.storageBytesCap
    ) {
      const snapshot: DurableObjectSqlUsage = hasSpendCountersTable(storage.sql)
        ? readSnapshotFromSql(storage.sql, req.period)
        : {
            period: req.period,
            requests: 0,
            gbSecondsMilli: 0,
            gbSeconds: 0,
            sqlRowsRead: 0,
            sqlRowsWritten: 0,
            alarms: 0,
            databaseSizeBytes: preWriteDbSize,
          };
      throw new SqlBudgetAbort("storage_bytes", snapshot);
    }

    ensureDurableObjectSpendCountersTable(storage);
    const current = readSnapshotFromSql(storage.sql, req.period);

    // Validate uncapped alarms overflow before any counter mutation.
    assertSafeSum(current.alarms, req.alarms, "alarms");

    const checks: ReadonlyArray<{
      readonly metric: DurableObjectDailyMetric | "alarms";
      readonly meter: string;
      readonly used: number;
      readonly amount: number;
      readonly cap: number;
    }> = [
      {
        metric: "requests",
        meter: DURABLE_OBJECT_SPEND_METERS.requests,
        used: current.requests,
        amount: req.requests,
        cap: req.requestsCap,
      },
      {
        metric: "gb_seconds",
        meter: DURABLE_OBJECT_SPEND_METERS.gbSecondsMilli,
        used: current.gbSecondsMilli,
        amount: req.gbSecondsMilli,
        cap: req.gbSecondsMilliCap,
      },
      {
        metric: "sql_rows_read",
        meter: DURABLE_OBJECT_SPEND_METERS.sqlRowsRead,
        used: current.sqlRowsRead,
        amount: effectiveRowsRead,
        cap: req.sqlRowsReadCap,
      },
      {
        metric: "sql_rows_written",
        meter: DURABLE_OBJECT_SPEND_METERS.sqlRowsWritten,
        used: current.sqlRowsWritten,
        amount: effectiveRowsWritten,
        cap: req.sqlRowsWrittenCap,
      },
      ...(req.alarmsCap !== null
        ? [
            {
              metric: "alarms" as const,
              meter: DURABLE_OBJECT_SPEND_METERS.alarms,
              used: current.alarms,
              amount: req.alarms,
              cap: req.alarmsCap,
            },
          ]
        : []),
    ];

    for (const check of checks) {
      if (assertSafeSum(check.used, check.amount, check.metric) > check.cap) {
        throw new SqlBudgetAbort(check.metric, current);
      }
    }

    // Write only after all checks pass inside storage.transactionSync.
    const nextRequests =
      req.requests > 0
        ? upsertSqlCounter(
            storage.sql,
            DURABLE_OBJECT_SPEND_METERS.requests,
            req.period,
            req.requests,
            req.requestsCap,
          )
        : current.requests;
    if (nextRequests === null) throw new SqlBudgetAbort("requests", current);

    const nextGbMilli =
      req.gbSecondsMilli > 0
        ? upsertSqlCounter(
            storage.sql,
            DURABLE_OBJECT_SPEND_METERS.gbSecondsMilli,
            req.period,
            req.gbSecondsMilli,
            req.gbSecondsMilliCap,
          )
        : current.gbSecondsMilli;
    if (nextGbMilli === null) throw new SqlBudgetAbort("gb_seconds", current);

    const nextRowsRead =
      effectiveRowsRead > 0
        ? upsertSqlCounter(
            storage.sql,
            DURABLE_OBJECT_SPEND_METERS.sqlRowsRead,
            req.period,
            effectiveRowsRead,
            req.sqlRowsReadCap,
          )
        : current.sqlRowsRead;
    if (nextRowsRead === null) throw new SqlBudgetAbort("sql_rows_read", current);

    const nextRowsWritten =
      effectiveRowsWritten > 0
        ? upsertSqlCounter(
            storage.sql,
            DURABLE_OBJECT_SPEND_METERS.sqlRowsWritten,
            req.period,
            effectiveRowsWritten,
            req.sqlRowsWrittenCap,
          )
        : current.sqlRowsWritten;
    if (nextRowsWritten === null) throw new SqlBudgetAbort("sql_rows_written", current);

    const nextAlarms =
      req.alarms > 0
        ? upsertSqlCounter(
            storage.sql,
            DURABLE_OBJECT_SPEND_METERS.alarms,
            req.period,
            req.alarms,
            req.alarmsCap ?? Number.MAX_SAFE_INTEGER,
          )
        : current.alarms;
    if (nextAlarms === null) throw new SqlBudgetAbort("alarms", current);

    // Recheck post-write databaseSize inside transactionSync so ledger page growth cannot breach caps.
    const postWriteDbSize = readDatabaseSizeBytes(storage.sql);
    const postWriteProjected = assertSafeSum(
      postWriteDbSize ?? 0,
      req.requestedStorageBytes,
      "postWriteDatabaseSizeBytes + requestedStorageBytes",
    );
    if (postWriteProjected > perObjectStorageBytesCap) {
      throw new SqlBudgetAbort("storage_bytes", current);
    }
    if (
      assertSafeSum(
        otherObjectsStoredBytes,
        postWriteProjected,
        "accountStoredBytes + requestedStorageBytes",
      ) > req.storageBytesCap
    ) {
      throw new SqlBudgetAbort("storage_bytes", current);
    }

    return {
      period: req.period,
      requests: nextRequests,
      gbSecondsMilli: nextGbMilli,
      gbSeconds: nextGbMilli / MILLI,
      sqlRowsRead: nextRowsRead,
      sqlRowsWritten: nextRowsWritten,
      alarms: nextAlarms,
      databaseSizeBytes: postWriteDbSize,
    };
  };

  try {
    const used = storage.transactionSync(runAttempt);
    return {
      allowed: true,
      status: 200,
      breachedMetric: null,
      period: req.period,
      retryAfterSeconds: 0,
      used,
    };
  } catch (err) {
    if (err instanceof SqlBudgetAbort) {
      return {
        allowed: false,
        status: 429,
        breachedMetric: err.metric,
        period: req.period,
        retryAfterSeconds: secondsUntilUtcMidnight(req.now),
        used: err.snapshot,
      };
    }
    throw err;
  }
}

/**
 * Account-wide atomic multi-meter Durable Object reservation backed by D1 `spend_counters`
 * (single-statement `reserveD1BudgetAll`). Writes zero rows if any meter fails closed.
 */
export async function reserveDurableObjectD1Budget(
  db: D1DatabaseLike,
  input: DurableObjectD1ReservationInput,
): Promise<DurableObjectD1ReservationResult> {
  const req = normalizeReservation(input as DurableObjectReservationInput);
  if (req.requestedStorageBytes > 0) {
    throw new RangeError(
      "reserveDurableObjectD1Budget does not track storage bytes; use evaluateDurableObjectStorageGuard or reserveDurableObjectSqlBudget",
    );
  }
  const items: D1BudgetReservation[] = [];

  if (req.requests > 0) {
    items.push({
      meter: DURABLE_OBJECT_SPEND_METERS.requests,
      period: req.period,
      amount: req.requests,
      limit: req.requestsCap,
    });
  }
  if (req.gbSecondsMilli > 0) {
    items.push({
      meter: DURABLE_OBJECT_SPEND_METERS.gbSecondsMilli,
      period: req.period,
      amount: req.gbSecondsMilli,
      limit: req.gbSecondsMilliCap,
    });
  }
  if (req.sqlRowsRead > 0) {
    items.push({
      meter: DURABLE_OBJECT_SPEND_METERS.sqlRowsRead,
      period: req.period,
      amount: req.sqlRowsRead,
      limit: req.sqlRowsReadCap,
    });
  }
  if (req.sqlRowsWritten > 0) {
    items.push({
      meter: DURABLE_OBJECT_SPEND_METERS.sqlRowsWritten,
      period: req.period,
      amount: req.sqlRowsWritten,
      limit: req.sqlRowsWrittenCap,
    });
  }
  if (req.alarms > 0) {
    items.push({
      meter: DURABLE_OBJECT_SPEND_METERS.alarms,
      period: req.period,
      amount: req.alarms,
      limit: req.alarmsCap ?? Number.MAX_SAFE_INTEGER,
    });
  }

  if (items.length === 0) {
    return {
      allowed: true,
      status: 200,
      period: req.period,
      retryAfterSeconds: 0,
    };
  }

  const allowed = await reserveD1BudgetAll(db, items);
  return {
    allowed,
    status: allowed ? 200 : 429,
    period: req.period,
    retryAfterSeconds: allowed ? 0 : secondsUntilUtcMidnight(req.now),
  };
}
