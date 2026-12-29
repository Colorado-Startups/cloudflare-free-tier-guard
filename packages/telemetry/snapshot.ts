// SPDX-License-Identifier: Apache-2.0
// Unified zero-PII free-tier budget snapshot reader across all shipped modules
// (workers-ai, resend, backup, durable-objects, artifacts, platform) plus custom gauges.
// Zero node:* imports: compatible with Cloudflare Workers (workerd) and Node >=24.

import { ARTIFACTS_SPEND_METERS } from "../artifacts/guard.js";
import { DEFAULT_BACKUP_POLICY } from "../backup/layout.js";
import { measure, type BackupR2BucketLike } from "../backup/r2.js";
import {
  CLOUDFLARE_FREE_TIER_LIMITS,
  RESEND_FREE_TIER_LIMITS,
} from "../core/limits.js";
import {
  DURABLE_OBJECT_SPEND_METERS,
  getDurableObjectSqlUsage,
  type DurableObjectSqlOnlyStorageLike,
  type DurableObjectSqlUsage,
} from "../durable-objects/guard.js";
import { PLATFORM_SPEND_METERS } from "../platform/guards.js";
import {
  getResendCapacitySnapshot,
  type ResendD1DatabaseLike,
  type ResendSlotSyncMode,
} from "../resend/guard.js";
import {
  SPEND_COUNTERS_MIGRATION_SQL,
  getD1BudgetUsed,
  type D1DatabaseLike,
} from "../workers-ai/d1-budget.js";
import {
  DEFAULT_SAFE_DAILY_NEURON_CAP,
  secondsUntilUtcMidnight,
  utcDayPeriod,
  utcMonthPeriod,
} from "../workers-ai/neurons.js";

export type BudgetSeverity = "ok" | "warn" | "critical" | "exhausted";
export type BudgetPeriodKind = "day" | "month" | "total";
export type TelemetryModuleName =
  | "workers-ai"
  | "resend"
  | "backup"
  | "durable-objects"
  | "artifacts"
  | "platform"
  | "custom";
export type BudgetMeterSource =
  | "spend_counters"
  | "resend_contacts"
  | "r2_buckets"
  | "do_sql"
  | "gauge";

export const DEFAULT_WARN_THRESHOLD_PCT = 80;
export const DEFAULT_CRITICAL_THRESHOLD_PCT = 90;
export const MAX_SNAPSHOT_METERS = 100;

export const SEVERITY_RANK: Readonly<Record<BudgetSeverity, number>> = Object.freeze({
  ok: 0,
  warn: 1,
  critical: 2,
  exhausted: 3,
});

export const TELEMETRY_SPEND_COUNTERS_MIGRATION_SQL = SPEND_COUNTERS_MIGRATION_SQL;

export const TELEMETRY_SPEND_METERS = Object.freeze({
  workersAiNeurons: "neurons",
  resendContacts: "resend_contacts",
  resendEmailsDaily: "resend_emails_daily",
  resendEmailsMonthly: "resend_emails_monthly",
  r2StorageBytes: "r2_storage_bytes",
  r2ClassAOps: "r2_class_a_ops",
  r2ClassBOps: "r2_class_b_ops",
  doRequests: DURABLE_OBJECT_SPEND_METERS.requests,
  doGbSecondsMilli: DURABLE_OBJECT_SPEND_METERS.gbSecondsMilli,
  doSqlRowsRead: DURABLE_OBJECT_SPEND_METERS.sqlRowsRead,
  doSqlRowsWritten: DURABLE_OBJECT_SPEND_METERS.sqlRowsWritten,
  doAlarms: DURABLE_OBJECT_SPEND_METERS.alarms,
  doStorageBytes: "do_storage_bytes",
  artifactsOps: ARTIFACTS_SPEND_METERS.dailyOps,
  kvReads: PLATFORM_SPEND_METERS.kvReads,
  kvWrites: PLATFORM_SPEND_METERS.kvWrites,
  kvDeletes: PLATFORM_SPEND_METERS.kvDeletes,
  kvLists: PLATFORM_SPEND_METERS.kvLists,
  d1RowsRead: PLATFORM_SPEND_METERS.d1RowsRead,
  d1RowsWritten: PLATFORM_SPEND_METERS.d1RowsWritten,
  workflowSteps: PLATFORM_SPEND_METERS.workflowSteps,
  workersRequests: PLATFORM_SPEND_METERS.workersRequests,
});

export const SAFE_METER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;
const SAFE_UNIT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,31}$/;
const TOTAL_PERIOD_KEY = "total";
const R2_CLASS_B_SAFE_CAP = 9_000_000;
const DO_ALARMS_SAFE_CAP = CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.requestsPerDaySafeCap;
const DO_ALARMS_HARD_LIMIT = CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.requestsPerDayLimit;
const DO_GB_MS_SAFE_CAP = CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.gbSecondsPerDaySafeCap * 1_000;
const DO_GB_MS_HARD_LIMIT = CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.gbSecondsPerDayLimit * 1_000;

export interface BudgetMeterSpec {
  readonly meter: string;
  readonly cap: number;
  readonly hardLimit?: number | undefined;
  readonly periodKind?: BudgetPeriodKind | undefined;
  readonly module?: TelemetryModuleName | undefined;
  readonly unit?: string | undefined;
  readonly source?: BudgetMeterSource | undefined;
  readonly used?: number | undefined;
  readonly warnPct?: number | undefined;
  readonly criticalPct?: number | undefined;
}

export interface BudgetMeterPreset extends BudgetMeterSpec {
  readonly hardLimit: number;
  readonly periodKind: BudgetPeriodKind;
  readonly module: TelemetryModuleName;
  readonly unit: string;
  readonly source: BudgetMeterSource;
}

function freezePreset(preset: BudgetMeterPreset): BudgetMeterPreset {
  return Object.freeze(preset);
}

export const FREE_TIER_METER_PRESETS = Object.freeze({
  workersAi: Object.freeze([
    freezePreset({
      meter: TELEMETRY_SPEND_METERS.workersAiNeurons,
      cap: DEFAULT_SAFE_DAILY_NEURON_CAP,
      hardLimit: CLOUDFLARE_FREE_TIER_LIMITS.workersAi.neuronsPerDay,
      periodKind: "day",
      module: "workers-ai",
      unit: "neurons",
      source: "spend_counters",
    }),
  ]),
  resend: Object.freeze([
    freezePreset({
      meter: TELEMETRY_SPEND_METERS.resendContacts,
      cap: RESEND_FREE_TIER_LIMITS.safeContactCap,
      hardLimit: RESEND_FREE_TIER_LIMITS.maxContactsLimit,
      periodKind: "total",
      module: "resend",
      unit: "contacts",
      source: "resend_contacts",
    }),
    freezePreset({
      meter: TELEMETRY_SPEND_METERS.resendEmailsDaily,
      cap: RESEND_FREE_TIER_LIMITS.emailsPerDayLimit,
      hardLimit: RESEND_FREE_TIER_LIMITS.emailsPerDayLimit,
      periodKind: "day",
      module: "resend",
      unit: "emails",
      source: "spend_counters",
    }),
    freezePreset({
      meter: TELEMETRY_SPEND_METERS.resendEmailsMonthly,
      cap: RESEND_FREE_TIER_LIMITS.emailsPerMonthLimit,
      hardLimit: RESEND_FREE_TIER_LIMITS.emailsPerMonthLimit,
      periodKind: "month",
      module: "resend",
      unit: "emails",
      source: "spend_counters",
    }),
  ]),
  backup: Object.freeze([
    freezePreset({
      meter: TELEMETRY_SPEND_METERS.r2StorageBytes,
      cap: DEFAULT_BACKUP_POLICY.storageCapBytes,
      hardLimit: CLOUDFLARE_FREE_TIER_LIMITS.r2.storageGbLimit * 1_000_000_000,
      periodKind: "total",
      module: "backup",
      unit: "bytes",
      source: "r2_buckets",
    }),
    freezePreset({
      meter: TELEMETRY_SPEND_METERS.r2ClassAOps,
      cap: CLOUDFLARE_FREE_TIER_LIMITS.r2.classAOpsPerMonthSafeCap,
      hardLimit: CLOUDFLARE_FREE_TIER_LIMITS.r2.classAOpsPerMonthLimit,
      periodKind: "month",
      module: "backup",
      unit: "ops",
      source: "spend_counters",
    }),
    freezePreset({
      meter: TELEMETRY_SPEND_METERS.r2ClassBOps,
      cap: R2_CLASS_B_SAFE_CAP,
      hardLimit: CLOUDFLARE_FREE_TIER_LIMITS.r2.classBOpsPerMonthLimit,
      periodKind: "month",
      module: "backup",
      unit: "ops",
      source: "spend_counters",
    }),
  ]),
  durableObjects: Object.freeze([
    freezePreset({
      meter: TELEMETRY_SPEND_METERS.doRequests,
      cap: CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.requestsPerDaySafeCap,
      hardLimit: CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.requestsPerDayLimit,
      periodKind: "day",
      module: "durable-objects",
      unit: "requests",
      source: "spend_counters",
    }),
    freezePreset({
      meter: TELEMETRY_SPEND_METERS.doGbSecondsMilli,
      cap: DO_GB_MS_SAFE_CAP,
      hardLimit: DO_GB_MS_HARD_LIMIT,
      periodKind: "day",
      module: "durable-objects",
      unit: "gb_ms",
      source: "spend_counters",
    }),
    freezePreset({
      meter: TELEMETRY_SPEND_METERS.doSqlRowsRead,
      cap: CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.sqlRowsReadPerDaySafeCap,
      hardLimit: CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.sqlRowsReadPerDayLimit,
      periodKind: "day",
      module: "durable-objects",
      unit: "rows",
      source: "spend_counters",
    }),
    freezePreset({
      meter: TELEMETRY_SPEND_METERS.doSqlRowsWritten,
      cap: CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.sqlRowsWrittenPerDaySafeCap,
      hardLimit: CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.sqlRowsWrittenPerDayLimit,
      periodKind: "day",
      module: "durable-objects",
      unit: "rows",
      source: "spend_counters",
    }),
    freezePreset({
      meter: TELEMETRY_SPEND_METERS.doAlarms,
      cap: DO_ALARMS_SAFE_CAP,
      hardLimit: DO_ALARMS_HARD_LIMIT,
      periodKind: "day",
      module: "durable-objects",
      unit: "alarms",
      source: "spend_counters",
    }),
    freezePreset({
      meter: TELEMETRY_SPEND_METERS.doStorageBytes,
      cap: CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.storageBytesSafeCap,
      hardLimit: CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.storageBytesLimit,
      periodKind: "total",
      module: "durable-objects",
      unit: "bytes",
      source: "do_sql",
    }),
  ]),
  artifacts: Object.freeze([
    freezePreset({
      meter: TELEMETRY_SPEND_METERS.artifactsOps,
      cap: CLOUDFLARE_FREE_TIER_LIMITS.artifacts.opsPerDaySafeCap,
      hardLimit: CLOUDFLARE_FREE_TIER_LIMITS.artifacts.opsPerDayLimit,
      periodKind: "day",
      module: "artifacts",
      unit: "ops",
      source: "spend_counters",
    }),
  ]),
  platform: Object.freeze([
    freezePreset({
      meter: TELEMETRY_SPEND_METERS.kvReads,
      cap: CLOUDFLARE_FREE_TIER_LIMITS.kv.readsPerDaySafeCap,
      hardLimit: CLOUDFLARE_FREE_TIER_LIMITS.kv.readsPerDayLimit,
      periodKind: "day",
      module: "platform",
      unit: "reads",
      source: "spend_counters",
    }),
    freezePreset({
      meter: TELEMETRY_SPEND_METERS.kvWrites,
      cap: CLOUDFLARE_FREE_TIER_LIMITS.kv.writesPerDaySafeCap,
      hardLimit: CLOUDFLARE_FREE_TIER_LIMITS.kv.writesPerDayLimit,
      periodKind: "day",
      module: "platform",
      unit: "writes",
      source: "spend_counters",
    }),
    freezePreset({
      meter: TELEMETRY_SPEND_METERS.kvDeletes,
      cap: CLOUDFLARE_FREE_TIER_LIMITS.kv.deletesPerDaySafeCap,
      hardLimit: CLOUDFLARE_FREE_TIER_LIMITS.kv.deletesPerDayLimit,
      periodKind: "day",
      module: "platform",
      unit: "deletes",
      source: "spend_counters",
    }),
    freezePreset({
      meter: TELEMETRY_SPEND_METERS.kvLists,
      cap: CLOUDFLARE_FREE_TIER_LIMITS.kv.listsPerDaySafeCap,
      hardLimit: CLOUDFLARE_FREE_TIER_LIMITS.kv.listsPerDayLimit,
      periodKind: "day",
      module: "platform",
      unit: "lists",
      source: "spend_counters",
    }),
    freezePreset({
      meter: TELEMETRY_SPEND_METERS.d1RowsRead,
      cap: CLOUDFLARE_FREE_TIER_LIMITS.d1.rowsReadPerDaySafeCap,
      hardLimit: CLOUDFLARE_FREE_TIER_LIMITS.d1.rowsReadPerDay,
      periodKind: "day",
      module: "platform",
      unit: "rows",
      source: "spend_counters",
    }),
    freezePreset({
      meter: TELEMETRY_SPEND_METERS.d1RowsWritten,
      cap: CLOUDFLARE_FREE_TIER_LIMITS.d1.rowsWrittenPerDaySafeCap,
      hardLimit: CLOUDFLARE_FREE_TIER_LIMITS.d1.rowsWrittenPerDay,
      periodKind: "day",
      module: "platform",
      unit: "rows",
      source: "spend_counters",
    }),
    freezePreset({
      meter: TELEMETRY_SPEND_METERS.workflowSteps,
      cap: CLOUDFLARE_FREE_TIER_LIMITS.workflows.stepsPerDaySafeCap,
      hardLimit: CLOUDFLARE_FREE_TIER_LIMITS.workflows.stepsPerDayLimit,
      periodKind: "day",
      module: "platform",
      unit: "steps",
      source: "spend_counters",
    }),
    freezePreset({
      meter: TELEMETRY_SPEND_METERS.workersRequests,
      cap: CLOUDFLARE_FREE_TIER_LIMITS.workers.requestsPerDaySafeCap,
      hardLimit: CLOUDFLARE_FREE_TIER_LIMITS.workers.requestsPerDay,
      periodKind: "day",
      module: "platform",
      unit: "requests",
      source: "spend_counters",
    }),
  ]),
});

const PRESET_GROUPS: ReadonlyArray<{
  readonly name: Exclude<TelemetryModuleName, "custom">;
  readonly meters: readonly BudgetMeterPreset[];
}> = [
  { name: "workers-ai", meters: FREE_TIER_METER_PRESETS.workersAi },
  { name: "resend", meters: FREE_TIER_METER_PRESETS.resend },
  { name: "backup", meters: FREE_TIER_METER_PRESETS.backup },
  { name: "durable-objects", meters: FREE_TIER_METER_PRESETS.durableObjects },
  { name: "artifacts", meters: FREE_TIER_METER_PRESETS.artifacts },
  { name: "platform", meters: FREE_TIER_METER_PRESETS.platform },
];

export interface DefaultFreeTierMetersOptions {
  readonly modules?: readonly Exclude<TelemetryModuleName, "custom">[] | undefined;
  readonly includeResendContacts?: boolean | undefined;
  readonly includeR2Buckets?: boolean | undefined;
  readonly includeDurableObjectSql?: boolean | undefined;
  readonly capOverrides?: Readonly<Record<string, number>> | undefined;
}

export interface ThresholdConfig {
  readonly warnPct: number;
  readonly criticalPct: number;
}

export interface EvaluateMeterBudgetInput {
  readonly meter: string;
  readonly period: string;
  readonly periodKind: BudgetPeriodKind;
  readonly module?: TelemetryModuleName | undefined;
  readonly unit?: string | undefined;
  readonly source?: BudgetMeterSource | undefined;
  readonly used: number;
  readonly cap: number;
  readonly hardLimit?: number | undefined;
  readonly warnPct?: number | undefined;
  readonly criticalPct?: number | undefined;
  readonly now?: Date | undefined;
}

export interface MeterBudgetSnapshot {
  readonly meter: string;
  readonly module: TelemetryModuleName;
  readonly source: BudgetMeterSource;
  readonly unit: string;
  readonly periodKind: BudgetPeriodKind;
  readonly period: string;
  readonly used: number;
  readonly cap: number;
  readonly hardLimit: number;
  readonly remaining: number;
  readonly utilizationPct: number;
  readonly severity: BudgetSeverity;
  readonly resetAfterSeconds: number;
  readonly retryAfterSeconds: number;
}

export interface BudgetSnapshotSummary {
  readonly totalMeters: number;
  readonly ok: number;
  readonly warn: number;
  readonly critical: number;
  readonly exhausted: number;
}

export interface FreeTierBudgetSnapshot {
  readonly generatedAt: string;
  readonly severity: BudgetSeverity;
  readonly exhausted: boolean;
  readonly retryAfterSeconds: number;
  readonly thresholds: ThresholdConfig;
  readonly summary: BudgetSnapshotSummary;
  readonly meters: readonly MeterBudgetSnapshot[];
}

export interface FreeTierBudgetSnapshotOptions {
  readonly now?: Date | undefined;
  readonly warnPct?: number | undefined;
  readonly criticalPct?: number | undefined;
  readonly resendDb?: ResendD1DatabaseLike | undefined;
  readonly resendSlotMode?: ResendSlotSyncMode | undefined;
  readonly r2Buckets?: readonly BackupR2BucketLike[] | undefined;
  readonly r2PageSize?: number | undefined;
  readonly durableObjectStorage?: DurableObjectSqlOnlyStorageLike | undefined;
}

export interface NormalizedBudgetMeterSpec {
  readonly meter: string;
  readonly cap: number;
  readonly hardLimit: number;
  readonly periodKind: BudgetPeriodKind;
  readonly module: TelemetryModuleName;
  readonly unit: string;
  readonly source: BudgetMeterSource;
  readonly used: number | undefined;
  readonly warnPct: number | undefined;
  readonly criticalPct: number | undefined;
}

const VALID_PERIOD_KINDS = new Set<BudgetPeriodKind>(["day", "month", "total"]);
const VALID_MODULES = new Set<TelemetryModuleName>([
  "workers-ai",
  "resend",
  "backup",
  "durable-objects",
  "artifacts",
  "platform",
  "custom",
]);
const VALID_SOURCES = new Set<BudgetMeterSource>([
  "spend_counters",
  "resend_contacts",
  "r2_buckets",
  "do_sql",
  "gauge",
]);

export function resolveNow(now?: Date): Date {
  const resolved = now ?? new Date();
  if (!(resolved instanceof Date) || !Number.isFinite(resolved.getTime())) {
    throw new RangeError("now must be a valid Date");
  }
  return resolved;
}

export function assertNonNegativeSafeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

export function assertMeterName(meter: unknown, label = "meter"): string {
  if (typeof meter !== "string" || !SAFE_METER_NAME_RE.test(meter)) {
    throw new RangeError(
      `${label} must match ${SAFE_METER_NAME_RE.source} to stay safe for SQL and HTTP headers`,
    );
  }
  return meter;
}

function assertUnitName(unit: unknown, label = "unit"): string {
  if (typeof unit !== "string" || !SAFE_UNIT_RE.test(unit)) {
    throw new RangeError(`${label} must match ${SAFE_UNIT_RE.source}`);
  }
  return unit;
}

export function validateThresholds(
  warnPct?: number,
  criticalPct?: number,
): ThresholdConfig {
  const warn = warnPct ?? DEFAULT_WARN_THRESHOLD_PCT;
  const critical = criticalPct ?? DEFAULT_CRITICAL_THRESHOLD_PCT;
  if (typeof warn !== "number" || !Number.isFinite(warn) || warn < 0 || warn > 100) {
    throw new RangeError("warnPct must be a finite number between 0 and 100");
  }
  if (typeof critical !== "number" || !Number.isFinite(critical) || critical < 0 || critical > 100) {
    throw new RangeError("criticalPct must be a finite number between 0 and 100");
  }
  if (warn > critical) {
    throw new RangeError("warnPct must be less than or equal to criticalPct");
  }
  return { warnPct: warn, criticalPct: critical };
}

export function normalizeBudgetMeterSpec(
  spec: BudgetMeterSpec,
  defaultThresholds: ThresholdConfig,
): NormalizedBudgetMeterSpec {
  if (typeof spec !== "object" || spec === null || Array.isArray(spec)) {
    throw new RangeError("meter spec must be a non-null object");
  }
  const meter = assertMeterName(spec.meter, "meter");
  const cap = assertNonNegativeSafeInteger(spec.cap, `cap(${meter})`);
  const hardLimit =
    spec.hardLimit !== undefined
      ? assertNonNegativeSafeInteger(spec.hardLimit, `hardLimit(${meter})`)
      : cap;
  if (cap > hardLimit) {
    throw new RangeError(`cap(${meter}) must not exceed hardLimit(${hardLimit})`);
  }

  const periodKind = spec.periodKind ?? "day";
  if (!VALID_PERIOD_KINDS.has(periodKind)) {
    throw new RangeError(`periodKind(${meter}) must be "day", "month", or "total"`);
  }

  const moduleName = spec.module ?? "custom";
  if (!VALID_MODULES.has(moduleName)) {
    throw new RangeError(`module(${meter}) is invalid`);
  }

  const unit = assertUnitName(spec.unit ?? "units", `unit(${meter})`);

  const source = spec.source ?? "spend_counters";
  if (!VALID_SOURCES.has(source)) {
    throw new RangeError(`source(${meter}) is invalid`);
  }

  let used: number | undefined;
  if (source === "gauge") {
    used = assertNonNegativeSafeInteger(spec.used, `used(${meter})`);
  } else if (spec.used !== undefined) {
    used = assertNonNegativeSafeInteger(spec.used, `used(${meter})`);
  }

  const hasCustomWarn = spec.warnPct !== undefined;
  const hasCustomCritical = spec.criticalPct !== undefined;
  let warnPct: number | undefined;
  let criticalPct: number | undefined;
  if (hasCustomWarn || hasCustomCritical) {
    const validated = validateThresholds(
      spec.warnPct ?? defaultThresholds.warnPct,
      spec.criticalPct ?? defaultThresholds.criticalPct,
    );
    warnPct = validated.warnPct;
    criticalPct = validated.criticalPct;
  }

  return {
    meter,
    cap,
    hardLimit,
    periodKind,
    module: moduleName,
    unit,
    source,
    used,
    warnPct,
    criticalPct,
  };
}

export function periodKeyForKind(kind: BudgetPeriodKind, now: Date): string {
  if (kind === "day") return utcDayPeriod(now);
  if (kind === "month") return utcMonthPeriod(now);
  return TOTAL_PERIOD_KEY;
}

/**
 * Seconds until the next UTC month boundary (00:00:00Z on day 1 of next month).
 */
export function secondsUntilUtcNextMonth(now: Date = new Date()): number {
  const current = resolveNow(now);
  const nextMonthStart = Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + 1, 1);
  return Math.max(1, Math.ceil((nextMonthStart - current.getTime()) / 1_000));
}

export function resetAfterSecondsForKind(kind: BudgetPeriodKind, now: Date): number {
  if (kind === "day") return secondsUntilUtcMidnight(now);
  if (kind === "month") return secondsUntilUtcNextMonth(now);
  return 0;
}

function parseDecimalToFraction(value: number): { num: bigint; denom: bigint } {
  const str = String(value);
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(str);
  if (!match) {
    throw new RangeError(`Threshold must be a non-negative finite number: ${str}`);
  }
  const intPart = match[1]!;
  const fracPart = match[2] ?? "";
  const exp = match[3] ? Number.parseInt(match[3], 10) : 0;
  const digits = BigInt(intPart + fracPart);
  const scale = exp - fracPart.length;
  if (scale >= 0) {
    return { num: digits * 10n ** BigInt(scale), denom: 1n };
  }
  return { num: digits, denom: 10n ** BigInt(-scale) };
}

function meetsThresholdPct(used: number, cap: number, thresholdPct: number): boolean {
  if (Number.isInteger(thresholdPct)) {
    return BigInt(used) * 100n >= BigInt(thresholdPct) * BigInt(cap);
  }
  const { num, denom } = parseDecimalToFraction(thresholdPct);
  return BigInt(used) * 100n * denom >= num * BigInt(cap);
}

/**
 * Pure exact evaluator computing remaining headroom, floored utilization percent,
 * severity band, and reset/retry-after seconds using BigInt math for zero float drift.
 */
export function evaluateMeterBudget(input: EvaluateMeterBudgetInput): MeterBudgetSnapshot {
  const meter = assertMeterName(input.meter, "meter");
  const used = assertNonNegativeSafeInteger(input.used, `used(${meter})`);
  const cap = assertNonNegativeSafeInteger(input.cap, `cap(${meter})`);
  const hardLimit =
    input.hardLimit !== undefined
      ? assertNonNegativeSafeInteger(input.hardLimit, `hardLimit(${meter})`)
      : cap;
  if (cap > hardLimit) {
    throw new RangeError(`cap(${meter}) must not exceed hardLimit(${hardLimit})`);
  }
  if (!VALID_PERIOD_KINDS.has(input.periodKind)) {
    throw new RangeError(`periodKind(${meter}) must be "day", "month", or "total"`);
  }
  if (typeof input.period !== "string" || input.period.length === 0) {
    throw new RangeError(`period(${meter}) must be a non-empty string`);
  }
  const moduleName = input.module ?? "custom";
  if (!VALID_MODULES.has(moduleName)) {
    throw new RangeError(`module(${meter}) is invalid`);
  }
  const source = input.source ?? "spend_counters";
  if (!VALID_SOURCES.has(source)) {
    throw new RangeError(`source(${meter}) is invalid`);
  }
  const unit = assertUnitName(input.unit ?? "units", `unit(${meter})`);
  const thresholds = validateThresholds(input.warnPct, input.criticalPct);
  const now = resolveNow(input.now);

  const resetAfterSeconds = resetAfterSecondsForKind(input.periodKind, now);
  let remaining: number;
  let utilizationPct: number;
  let severity: BudgetSeverity;

  if (cap === 0 || used >= cap) {
    remaining = 0;
    utilizationPct = 100;
    severity = "exhausted";
  } else {
    remaining = cap - used;
    utilizationPct = Number((BigInt(used) * 10_000n) / BigInt(cap)) / 100;
    if (meetsThresholdPct(used, cap, thresholds.criticalPct)) {
      severity = "critical";
    } else if (meetsThresholdPct(used, cap, thresholds.warnPct)) {
      severity = "warn";
    } else {
      severity = "ok";
    }
  }

  return {
    meter,
    module: moduleName,
    source,
    unit,
    periodKind: input.periodKind,
    period: input.period,
    used,
    cap,
    hardLimit,
    remaining,
    utilizationPct,
    severity,
    resetAfterSeconds,
    retryAfterSeconds: severity === "exhausted" ? resetAfterSeconds : 0,
  };
}

/**
 * Builds the default meter list across shipped modules. By default returns all
 * `spend_counters`-backed meters across selected modules; opt in to live
 * `resend_contacts`, `r2_buckets`, and `do_sql` sources when those bindings are supplied.
 */
export function createDefaultFreeTierMeters(
  options: DefaultFreeTierMetersOptions = {},
): BudgetMeterSpec[] {
  const selectedModules = options.modules ? new Set(options.modules) : null;
  if (selectedModules) {
    for (const mod of selectedModules) {
      if (!VALID_MODULES.has(mod) || (mod as string) === "custom") {
        throw new RangeError(`Unknown module name: ${String(mod)}`);
      }
    }
  }

  const overrides = options.capOverrides ?? {};
  const result: BudgetMeterSpec[] = [];

  for (const group of PRESET_GROUPS) {
    if (selectedModules && !selectedModules.has(group.name)) continue;
    for (const preset of group.meters) {
      if (preset.source === "resend_contacts" && !options.includeResendContacts) continue;
      if (preset.source === "r2_buckets" && !options.includeR2Buckets) continue;
      if (preset.source === "do_sql" && !options.includeDurableObjectSql) continue;

      const hasOverride = Object.hasOwn(overrides, preset.meter);
      const overrideCap = hasOverride ? overrides[preset.meter] : undefined;
      const cap =
        overrideCap !== undefined
          ? assertNonNegativeSafeInteger(overrideCap, `capOverrides.${preset.meter}`)
          : preset.cap;
      if (cap > preset.hardLimit) {
        throw new RangeError(
          `capOverrides.${preset.meter} must not exceed Free Tier limit ${preset.hardLimit}`,
        );
      }

      result.push({
        meter: preset.meter,
        cap,
        hardLimit: preset.hardLimit,
        periodKind: preset.periodKind,
        module: preset.module,
        unit: preset.unit,
        source: preset.source,
      });
    }
  }

  if (result.length === 0) {
    throw new RangeError("createDefaultFreeTierMeters produced an empty meter list");
  }
  return result;
}

export function buildSnapshotFromMeters(
  meters: readonly MeterBudgetSnapshot[],
  thresholds: ThresholdConfig,
  now: Date,
): FreeTierBudgetSnapshot {
  let worstSeverity: BudgetSeverity = "ok";
  let retryAfterSeconds = 0;
  let ok = 0;
  let warn = 0;
  let critical = 0;
  let exhausted = 0;

  for (const entry of meters) {
    if (entry.severity === "ok") ok += 1;
    else if (entry.severity === "warn") warn += 1;
    else if (entry.severity === "critical") critical += 1;
    else exhausted += 1;

    if (SEVERITY_RANK[entry.severity] > SEVERITY_RANK[worstSeverity]) {
      worstSeverity = entry.severity;
    }
    if (entry.severity === "exhausted" && entry.retryAfterSeconds > retryAfterSeconds) {
      retryAfterSeconds = entry.retryAfterSeconds;
    }
  }

  return {
    generatedAt: now.toISOString(),
    severity: worstSeverity,
    exhausted: exhausted > 0,
    retryAfterSeconds,
    thresholds,
    summary: {
      totalMeters: meters.length,
      ok,
      warn,
      critical,
      exhausted,
    },
    meters,
  };
}

function readDoSqlMeterValue(usage: DurableObjectSqlUsage, meter: string): number {
  if (meter === TELEMETRY_SPEND_METERS.doRequests) return usage.requests;
  if (meter === TELEMETRY_SPEND_METERS.doGbSecondsMilli) return usage.gbSecondsMilli;
  if (meter === TELEMETRY_SPEND_METERS.doSqlRowsRead) return usage.sqlRowsRead;
  if (meter === TELEMETRY_SPEND_METERS.doSqlRowsWritten) return usage.sqlRowsWritten;
  if (meter === TELEMETRY_SPEND_METERS.doAlarms) return usage.alarms;
  if (meter === TELEMETRY_SPEND_METERS.doStorageBytes) {
    if (usage.databaseSizeBytes === null) {
      throw new RangeError(
        "do_storage_bytes requires durableObjectStorage.sql.databaseSize to be available",
      );
    }
    return assertNonNegativeSafeInteger(usage.databaseSizeBytes, "do_storage_bytes");
  }
  throw new RangeError(`Unsupported do_sql meter: ${meter}`);
}

interface SpendCounterRow {
  readonly meter: string;
  readonly period: string;
  readonly used: number;
}

async function readSpendCountersBatch(
  db: D1DatabaseLike,
  requests: ReadonlyArray<{ readonly meter: string; readonly period: string }>,
): Promise<Map<string, number>> {
  const values = new Map<string, number>();
  if (requests.length === 0) return values;

  if (requests.length === 1) {
    const req = requests[0]!;
    const used = await getD1BudgetUsed(db, { meter: req.meter, period: req.period });
    values.set(
      JSON.stringify([req.meter, req.period]),
      assertNonNegativeSafeInteger(used, `spend_counters(${req.meter},${req.period})`),
    );
    return values;
  }

  const payload = JSON.stringify(requests.map((r) => ({ m: r.meter, p: r.period })));
  const sql =
    "WITH req(meter, period) AS (" +
    "SELECT CAST(json_extract(value, '$.m') AS TEXT), " +
    "CAST(json_extract(value, '$.p') AS TEXT) " +
    "FROM json_each(?1)" +
    ") " +
    "SELECT s.meter, s.period, s.used FROM req r " +
    "JOIN spend_counters s ON s.meter = r.meter AND s.period = r.period";

  const results = await db.batch<SpendCounterRow>([db.prepare(sql).bind(payload)]);
  const rows = results[0]?.results ?? [];
  for (const row of rows) {
    if (
      !row ||
      typeof row.meter !== "string" ||
      typeof row.period !== "string"
    ) {
      throw new RangeError("spend_counters returned a malformed row");
    }
    values.set(
      JSON.stringify([row.meter, row.period]),
      assertNonNegativeSafeInteger(row.used, `spend_counters(${row.meter},${row.period})`),
    );
  }
  return values;
}

/**
 * Reads a zero-PII budget telemetry snapshot across `spend_counters`, Resend
 * contact capacity, R2 bucket byte totals, Durable Object SQLite storage, and
 * caller-supplied gauges. Validates every meter and binding before any I/O.
 */
export async function getFreeTierBudgetSnapshot(
  db: D1DatabaseLike | null,
  meters: readonly BudgetMeterSpec[],
  options: FreeTierBudgetSnapshotOptions = {},
): Promise<FreeTierBudgetSnapshot> {
  if (!Array.isArray(meters) || meters.length === 0) {
    throw new RangeError("meters must be a non-empty array");
  }
  if (meters.length > MAX_SNAPSHOT_METERS) {
    throw new RangeError(`meters length must not exceed ${MAX_SNAPSHOT_METERS}`);
  }
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new RangeError("options must be a non-null object");
  }

  const now = resolveNow(options.now);
  const thresholds = validateThresholds(options.warnPct, options.criticalPct);

  const normalizedSpecs: NormalizedBudgetMeterSpec[] = [];
  const periods: string[] = [];
  const seenKeys = new Set<string>();
  const spendRequests: Array<{ readonly meter: string; readonly period: string }> = [];
  let needsResend = false;
  let resendCap = RESEND_FREE_TIER_LIMITS.safeContactCap;
  let needsR2 = false;
  let needsDoSql = false;

  for (const spec of meters) {
    const norm = normalizeBudgetMeterSpec(spec, thresholds);
    const period = periodKeyForKind(norm.periodKind, now);
    const key = JSON.stringify([norm.meter, period]);
    if (seenKeys.has(key)) {
      throw new RangeError(`Duplicate meter/period in snapshot request: ${norm.meter} (${period})`);
    }
    seenKeys.add(key);
    normalizedSpecs.push(norm);
    periods.push(period);

    if (norm.source === "spend_counters") {
      spendRequests.push({ meter: norm.meter, period });
    } else if (norm.source === "resend_contacts") {
      needsResend = true;
      resendCap = norm.cap;
    } else if (norm.source === "r2_buckets") {
      needsR2 = true;
    } else if (norm.source === "do_sql") {
      if (
        norm.meter !== TELEMETRY_SPEND_METERS.doRequests &&
        norm.meter !== TELEMETRY_SPEND_METERS.doGbSecondsMilli &&
        norm.meter !== TELEMETRY_SPEND_METERS.doSqlRowsRead &&
        norm.meter !== TELEMETRY_SPEND_METERS.doSqlRowsWritten &&
        norm.meter !== TELEMETRY_SPEND_METERS.doAlarms &&
        norm.meter !== TELEMETRY_SPEND_METERS.doStorageBytes
      ) {
        throw new RangeError(`Unsupported do_sql meter: ${norm.meter}`);
      }
      needsDoSql = true;
    }
  }

  if (spendRequests.length > 0 && !db) {
    throw new RangeError("db is required when reading spend_counters meters");
  }

  const resendDb = options.resendDb ?? (db as unknown as ResendD1DatabaseLike | null);
  if (needsResend && !resendDb) {
    throw new RangeError("db or options.resendDb is required when reading resend_contacts");
  }

  if (needsR2 && (!Array.isArray(options.r2Buckets) || options.r2Buckets.length === 0)) {
    throw new RangeError("options.r2Buckets must be a non-empty array when reading r2_buckets");
  }

  if (needsDoSql && !options.durableObjectStorage) {
    throw new RangeError("options.durableObjectStorage is required when reading do_sql meters");
  }

  const [spendMap, resendUsed, r2TotalBytes, doUsage] = await Promise.all([
    spendRequests.length > 0
      ? readSpendCountersBatch(db!, spendRequests)
      : Promise.resolve(new Map<string, number>()),
    needsResend
      ? getResendCapacitySnapshot(resendDb!, {
          contactCap: resendCap,
          slotMode: options.resendSlotMode,
        }).then((snap) => assertNonNegativeSafeInteger(snap.trackedSlots, "resend_contacts"))
      : Promise.resolve(0),
    needsR2
      ? Promise.all(
          options.r2Buckets!.map((bucket) => measure(bucket, undefined, options.r2PageSize)),
        ).then((results) => {
          let sum = 0;
          for (const entry of results) {
            sum += assertNonNegativeSafeInteger(entry.bytes, "r2_bucket_bytes");
            if (!Number.isSafeInteger(sum)) {
              throw new RangeError("r2_buckets total bytes exceeds Number.MAX_SAFE_INTEGER");
            }
          }
          return sum;
        })
      : Promise.resolve(0),
    needsDoSql
      ? Promise.resolve().then(() => getDurableObjectSqlUsage(options.durableObjectStorage!, now))
      : Promise.resolve(null),
  ]);

  const evaluated: MeterBudgetSnapshot[] = normalizedSpecs.map((spec, index) => {
    const period = periods[index]!;
    let used: number;
    if (spec.source === "spend_counters") {
      used = spendMap.get(JSON.stringify([spec.meter, period])) ?? 0;
    } else if (spec.source === "resend_contacts") {
      used = resendUsed;
    } else if (spec.source === "r2_buckets") {
      used = r2TotalBytes;
    } else if (spec.source === "do_sql") {
      used = readDoSqlMeterValue(doUsage!, spec.meter);
    } else {
      used = spec.used!;
    }

    return evaluateMeterBudget({
      meter: spec.meter,
      period,
      periodKind: spec.periodKind,
      module: spec.module,
      unit: spec.unit,
      source: spec.source,
      used,
      cap: spec.cap,
      hardLimit: spec.hardLimit,
      warnPct: spec.warnPct ?? thresholds.warnPct,
      criticalPct: spec.criticalPct ?? thresholds.criticalPct,
      now,
    });
  });

  return buildSnapshotFromMeters(evaluated, thresholds, now);
}
