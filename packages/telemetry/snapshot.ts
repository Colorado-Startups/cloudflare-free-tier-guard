// SPDX-License-Identifier: Apache-2.0
// Zero-PII unified budget telemetry snapshot reader across spend_counters.
// Zero node:* imports: compatible with Cloudflare Workers (workerd) and Node >=24.

import { ARTIFACTS_SPEND_METERS } from "../artifacts/guard.js";
import { CLOUDFLARE_FREE_TIER_LIMITS, RESEND_FREE_TIER_LIMITS } from "../core/limits.js";
import { DURABLE_OBJECT_SPEND_METERS } from "../durable-objects/guard.js";
import { PLATFORM_SPEND_METERS } from "../platform/guards.js";
import {
  SPEND_COUNTERS_MIGRATION_SQL,
  type D1DatabaseLike,
} from "../workers-ai/d1-budget.js";
import {
  DEFAULT_SAFE_DAILY_NEURON_CAP,
  secondsUntilUtcMidnight,
  utcDayPeriod,
  utcMonthPeriod,
} from "../workers-ai/neurons.js";

export const TELEMETRY_SPEND_COUNTERS_MIGRATION_SQL = SPEND_COUNTERS_MIGRATION_SQL;
export const DEFAULT_BUDGET_WARN_PCT = 80;
export const DEFAULT_BUDGET_CRITICAL_PCT = 90;
export const MAX_SNAPSHOT_QUERY_METERS = 100;

const METER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/;
const MAX_METER_NAME_LENGTH = 128;
const DAILY_PERIOD_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTHLY_PERIOD_RE = /^\d{4}-\d{2}$/;

export type BudgetMeterWindow = "daily" | "monthly";
export type BudgetSeverity = "ok" | "warn" | "critical" | "exhausted";

export interface BudgetThresholds {
  readonly warnPct?: number | undefined;
  readonly criticalPct?: number | undefined;
}

export interface BudgetMeterSpec {
  readonly meter: string;
  readonly cap: number;
  readonly window?: BudgetMeterWindow | undefined;
  readonly period?: string | undefined;
  readonly thresholds?: BudgetThresholds | undefined;
  readonly usedOverride?: number | undefined;
}

export interface BudgetMeterPreset {
  readonly meter: string;
  readonly window: BudgetMeterWindow;
  readonly cap: number;
}

export interface BudgetMeterSnapshot {
  readonly meter: string;
  readonly window: BudgetMeterWindow;
  readonly period: string;
  readonly used: number;
  readonly cap: number;
  readonly remaining: number;
  readonly utilizationPct: number;
  readonly severity: BudgetSeverity;
  readonly retryAfterSeconds: number;
}

export interface BudgetSnapshotOptions {
  readonly thresholds?: BudgetThresholds | undefined;
  readonly now?: Date | undefined;
}

export interface FreeTierBudgetSnapshot {
  readonly generatedAt: string;
  readonly overallSeverity: BudgetSeverity;
  readonly worstMeter: string | null;
  readonly meters: readonly BudgetMeterSnapshot[];
}

export const SEVERITY_RANK: Readonly<Record<BudgetSeverity, number>> = Object.freeze({
  ok: 0,
  warn: 1,
  critical: 2,
  exhausted: 3,
});

function freezePreset(meter: string, window: BudgetMeterWindow, cap: number): BudgetMeterPreset {
  return Object.freeze({ meter, window, cap });
}

export const TELEMETRY_METER_PRESETS = Object.freeze({
  workersAiNeurons: freezePreset("neurons", "daily", DEFAULT_SAFE_DAILY_NEURON_CAP),
  workersRequests: freezePreset(
    PLATFORM_SPEND_METERS.workersRequests,
    "daily",
    CLOUDFLARE_FREE_TIER_LIMITS.workers.requestsPerDaySafeCap,
  ),
  d1RowsRead: freezePreset(
    PLATFORM_SPEND_METERS.d1RowsRead,
    "daily",
    CLOUDFLARE_FREE_TIER_LIMITS.d1.rowsReadPerDaySafeCap,
  ),
  d1RowsWritten: freezePreset(
    PLATFORM_SPEND_METERS.d1RowsWritten,
    "daily",
    CLOUDFLARE_FREE_TIER_LIMITS.d1.rowsWrittenPerDaySafeCap,
  ),
  kvReads: freezePreset(
    PLATFORM_SPEND_METERS.kvReads,
    "daily",
    CLOUDFLARE_FREE_TIER_LIMITS.kv.readsPerDaySafeCap,
  ),
  kvWrites: freezePreset(
    PLATFORM_SPEND_METERS.kvWrites,
    "daily",
    CLOUDFLARE_FREE_TIER_LIMITS.kv.writesPerDaySafeCap,
  ),
  kvDeletes: freezePreset(
    PLATFORM_SPEND_METERS.kvDeletes,
    "daily",
    CLOUDFLARE_FREE_TIER_LIMITS.kv.deletesPerDaySafeCap,
  ),
  kvLists: freezePreset(
    PLATFORM_SPEND_METERS.kvLists,
    "daily",
    CLOUDFLARE_FREE_TIER_LIMITS.kv.listsPerDaySafeCap,
  ),
  workflowSteps: freezePreset(
    PLATFORM_SPEND_METERS.workflowSteps,
    "daily",
    CLOUDFLARE_FREE_TIER_LIMITS.workflows.stepsPerDaySafeCap,
  ),
  doRequests: freezePreset(
    DURABLE_OBJECT_SPEND_METERS.requests,
    "daily",
    CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.requestsPerDaySafeCap,
  ),
  doGbSecondsMilli: freezePreset(
    DURABLE_OBJECT_SPEND_METERS.gbSecondsMilli,
    "daily",
    CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.gbSecondsPerDaySafeCap * 1_000,
  ),
  doSqlRowsRead: freezePreset(
    DURABLE_OBJECT_SPEND_METERS.sqlRowsRead,
    "daily",
    CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.sqlRowsReadPerDaySafeCap,
  ),
  doSqlRowsWritten: freezePreset(
    DURABLE_OBJECT_SPEND_METERS.sqlRowsWritten,
    "daily",
    CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.sqlRowsWrittenPerDaySafeCap,
  ),
  artifactsOps: freezePreset(
    ARTIFACTS_SPEND_METERS.dailyOps,
    "daily",
    CLOUDFLARE_FREE_TIER_LIMITS.artifacts.opsPerDaySafeCap,
  ),
  r2ClassAOps: freezePreset(
    "r2_class_a_ops",
    "monthly",
    CLOUDFLARE_FREE_TIER_LIMITS.r2.classAOpsPerMonthSafeCap,
  ),
  r2ClassBOps: freezePreset(
    "r2_class_b_ops",
    "monthly",
    Math.floor(CLOUDFLARE_FREE_TIER_LIMITS.r2.classBOpsPerMonthLimit * 0.9),
  ),
  resendEmailsDaily: freezePreset(
    "resend_emails_daily",
    "daily",
    Math.floor(RESEND_FREE_TIER_LIMITS.emailsPerDayLimit * 0.9),
  ),
  resendEmailsMonthly: freezePreset(
    "resend_emails_monthly",
    "monthly",
    Math.floor(RESEND_FREE_TIER_LIMITS.emailsPerMonthLimit * 0.9),
  ),
});

export const DEFAULT_FREE_TIER_METERS: readonly BudgetMeterSpec[] = Object.freeze([
  TELEMETRY_METER_PRESETS.workersAiNeurons,
  TELEMETRY_METER_PRESETS.workersRequests,
  TELEMETRY_METER_PRESETS.d1RowsRead,
  TELEMETRY_METER_PRESETS.d1RowsWritten,
  TELEMETRY_METER_PRESETS.kvReads,
  TELEMETRY_METER_PRESETS.kvWrites,
  TELEMETRY_METER_PRESETS.kvDeletes,
  TELEMETRY_METER_PRESETS.kvLists,
  TELEMETRY_METER_PRESETS.workflowSteps,
  TELEMETRY_METER_PRESETS.doRequests,
  TELEMETRY_METER_PRESETS.doGbSecondsMilli,
  TELEMETRY_METER_PRESETS.doSqlRowsRead,
  TELEMETRY_METER_PRESETS.doSqlRowsWritten,
  TELEMETRY_METER_PRESETS.artifactsOps,
  TELEMETRY_METER_PRESETS.r2ClassAOps,
  TELEMETRY_METER_PRESETS.r2ClassBOps,
  TELEMETRY_METER_PRESETS.resendEmailsDaily,
  TELEMETRY_METER_PRESETS.resendEmailsMonthly,
]);

export const MULTI_WORKER_ROOM_TELEMETRY_METERS: readonly BudgetMeterSpec[] = Object.freeze([
  TELEMETRY_METER_PRESETS.workersRequests,
  TELEMETRY_METER_PRESETS.d1RowsRead,
  TELEMETRY_METER_PRESETS.d1RowsWritten,
  TELEMETRY_METER_PRESETS.kvReads,
  TELEMETRY_METER_PRESETS.kvWrites,
  TELEMETRY_METER_PRESETS.kvDeletes,
  TELEMETRY_METER_PRESETS.kvLists,
  TELEMETRY_METER_PRESETS.doRequests,
  TELEMETRY_METER_PRESETS.doGbSecondsMilli,
  TELEMETRY_METER_PRESETS.doSqlRowsRead,
  TELEMETRY_METER_PRESETS.doSqlRowsWritten,
  TELEMETRY_METER_PRESETS.r2ClassAOps,
  TELEMETRY_METER_PRESETS.r2ClassBOps,
]);

function assertObjectInput(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RangeError(`${label} must be a non-null object`);
  }
  return value as Record<string, unknown>;
}

function assertNonNegativeSafeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

export function resolveTelemetryNow(now?: Date): Date {
  const resolved = now ?? new Date();
  if (!(resolved instanceof Date) || !Number.isFinite(resolved.getTime())) {
    throw new RangeError("now must be a valid Date");
  }
  return resolved;
}

/**
 * Returns positive seconds until 00:00 UTC on the first day of the next month.
 */
export function secondsUntilUtcNextMonth(now: Date = new Date()): number {
  const resolved = resolveTelemetryNow(now);
  const nextMonth = Date.UTC(resolved.getUTCFullYear(), resolved.getUTCMonth() + 1, 1);
  return Math.max(1, Math.ceil((nextMonth - resolved.getTime()) / 1000));
}

/**
 * Returns retry-after seconds for the active window reset boundary.
 */
export function retryAfterSecondsForWindow(window: BudgetMeterWindow, now: Date): number {
  return window === "monthly" ? secondsUntilUtcNextMonth(now) : secondsUntilUtcMidnight(now);
}

/**
 * Validates a meter identifier to prevent header injection, whitespace, or accidental PII (e.g. emails).
 */
export function validateTelemetryMeterName(meter: unknown, label = "meter"): string {
  if (typeof meter !== "string" || meter.length === 0 || meter.length > MAX_METER_NAME_LENGTH) {
    throw new RangeError(`${label} must be a non-empty string up to ${MAX_METER_NAME_LENGTH} characters`);
  }
  if (!METER_NAME_RE.test(meter)) {
    throw new RangeError(`${label} must match ${METER_NAME_RE.source}`);
  }
  return meter;
}

export function resolveMeterWindow(window: unknown, label = "window"): BudgetMeterWindow {
  if (window === undefined) {
    return "daily";
  }
  if (window !== "daily" && window !== "monthly") {
    throw new RangeError(`${label} must be "daily" or "monthly"`);
  }
  return window;
}

export function resolveMeterPeriod(
  window: BudgetMeterWindow,
  period: unknown,
  now: Date,
  label = "period",
): string {
  if (period === undefined) {
    return window === "monthly" ? utcMonthPeriod(now) : utcDayPeriod(now);
  }
  if (typeof period !== "string" || period.length === 0) {
    throw new RangeError(`${label} must be a non-empty string`);
  }
  const re = window === "monthly" ? MONTHLY_PERIOD_RE : DAILY_PERIOD_RE;
  if (!re.test(period)) {
    throw new RangeError(
      `${label} must match ${window === "monthly" ? "YYYY-MM" : "YYYY-MM-DD"} format`,
    );
  }
  return period;
}

/**
 * Validates and normalizes warn/critical utilization percentage thresholds.
 */
export function normalizeBudgetThresholds(
  thresholds?: BudgetThresholds,
): { readonly warnPct: number; readonly criticalPct: number } {
  if (thresholds !== undefined) {
    assertObjectInput(thresholds, "thresholds");
  }
  const warnPct = thresholds?.warnPct ?? DEFAULT_BUDGET_WARN_PCT;
  const criticalPct = thresholds?.criticalPct ?? DEFAULT_BUDGET_CRITICAL_PCT;
  if (typeof warnPct !== "number" || !Number.isFinite(warnPct) || warnPct <= 0) {
    throw new RangeError("thresholds.warnPct must be a finite number greater than 0");
  }
  if (typeof criticalPct !== "number" || !Number.isFinite(criticalPct) || criticalPct > 100) {
    throw new RangeError("thresholds.criticalPct must be a finite number <= 100");
  }
  if (warnPct >= criticalPct) {
    throw new RangeError("thresholds.warnPct must be strictly less than thresholds.criticalPct");
  }
  return { warnPct, criticalPct };
}

function decimalToRational(value: number): { numerator: bigint; denominator: bigint } {
  const str = String(value).toLowerCase();
  const [mantissa = "", expPart] = str.split("e");
  const exponent = expPart ? Number.parseInt(expPart, 10) : 0;
  const [intPart = "0", fracPart = ""] = mantissa.split(".");
  const digits = `${intPart}${fracPart}`.replace(/^0+/, "") || "0";
  const netExp = exponent - fracPart.length;
  if (netExp >= 0) {
    return { numerator: BigInt(digits) * 10n ** BigInt(netExp), denominator: 1n };
  }
  return { numerator: BigInt(digits), denominator: 10n ** BigInt(-netExp) };
}

function meetsPercentThreshold(used: number, cap: number, thresholdPct: number): boolean {
  if (Number.isSafeInteger(thresholdPct)) {
    return BigInt(used) * 100n >= BigInt(cap) * BigInt(thresholdPct);
  }
  const { numerator, denominator } = decimalToRational(thresholdPct);
  return BigInt(used) * 100n * denominator >= BigInt(cap) * numerator;
}

/**
 * Exact, float-drift-free budget severity classifier.
 */
export function classifyBudgetSeverity(
  used: number,
  cap: number,
  thresholds?: BudgetThresholds,
): BudgetSeverity {
  const safeUsed = assertNonNegativeSafeInteger(used, "used");
  const safeCap = assertNonNegativeSafeInteger(cap, "cap");
  const { warnPct, criticalPct } = normalizeBudgetThresholds(thresholds);

  if (safeCap === 0 || safeUsed >= safeCap) {
    return "exhausted";
  }
  if (meetsPercentThreshold(safeUsed, safeCap, criticalPct)) {
    return "critical";
  }
  if (meetsPercentThreshold(safeUsed, safeCap, warnPct)) {
    return "warn";
  }
  return "ok";
}

/**
 * Computes utilization percentage floored to 2 decimal places via BigInt so
 * near-threshold counts (e.g. 899_999/1_000_000) never falsely display 90% or 100%.
 */
export function computeUtilizationPct(used: number, cap: number): number {
  const safeUsed = assertNonNegativeSafeInteger(used, "used");
  const safeCap = assertNonNegativeSafeInteger(cap, "cap");
  if (safeCap === 0) {
    return 100;
  }
  return Number((BigInt(safeUsed) * 10_000n) / BigInt(safeCap)) / 100;
}

/**
 * Builds a `BudgetMeterSpec` for Resend tracked contact slots without storing contact emails.
 */
export function createResendContactsMeterSpec(
  trackedSlots: number,
  cap: number = RESEND_FREE_TIER_LIMITS.safeContactCap,
): BudgetMeterSpec {
  const safeSlots = assertNonNegativeSafeInteger(trackedSlots, "trackedSlots");
  const safeCap = assertNonNegativeSafeInteger(cap, "cap");
  if (safeCap > RESEND_FREE_TIER_LIMITS.maxContactsLimit) {
    throw new RangeError(
      `cap must not exceed Resend Free Tier limit ${RESEND_FREE_TIER_LIMITS.maxContactsLimit}`,
    );
  }
  return {
    meter: "resend_contacts",
    window: "monthly",
    cap: safeCap,
    usedOverride: safeSlots,
  };
}

export interface EvaluateBudgetMeterInput {
  readonly meter: string;
  readonly used: number;
  readonly cap: number;
  readonly window?: BudgetMeterWindow | undefined;
  readonly period?: string | undefined;
  readonly thresholds?: BudgetThresholds | undefined;
  readonly now?: Date | undefined;
}

/**
 * Pure synchronous normalizer producing a zero-PII `BudgetMeterSnapshot`.
 */
export function evaluateBudgetMeterSnapshot(input: EvaluateBudgetMeterInput): BudgetMeterSnapshot {
  const raw = assertObjectInput(input, "input");
  const meter = validateTelemetryMeterName(raw.meter);
  const used = assertNonNegativeSafeInteger(raw.used, "used");
  const cap = assertNonNegativeSafeInteger(raw.cap, "cap");
  const window = resolveMeterWindow(raw.window);
  const now = resolveTelemetryNow(raw.now as Date | undefined);
  const period = resolveMeterPeriod(window, raw.period, now);
  const thresholds = normalizeBudgetThresholds(raw.thresholds as BudgetThresholds | undefined);

  const remaining = used >= cap ? 0 : cap - used;
  const utilizationPct = computeUtilizationPct(used, cap);
  const severity = classifyBudgetSeverity(used, cap, thresholds);
  const retryAfterSeconds = retryAfterSecondsForWindow(window, now);

  return {
    meter,
    window,
    period,
    used,
    cap,
    remaining,
    utilizationPct,
    severity,
    retryAfterSeconds,
  };
}

/**
 * Picks the tightest meter by highest severity, then highest utilizationPct,
 * then lowest remaining, then earliest index in `meters`.
 */
export function selectTightestBudgetMeter(
  meters: readonly BudgetMeterSnapshot[],
): BudgetMeterSnapshot | null {
  let best: BudgetMeterSnapshot | null = null;
  for (const current of meters) {
    if (best === null) {
      best = current;
      continue;
    }
    const rankDiff = SEVERITY_RANK[current.severity] - SEVERITY_RANK[best.severity];
    if (rankDiff > 0) {
      best = current;
      continue;
    }
    if (rankDiff === 0) {
      if (current.utilizationPct > best.utilizationPct) {
        best = current;
      } else if (
        current.utilizationPct === best.utilizationPct &&
        current.remaining < best.remaining
      ) {
        best = current;
      }
    }
  }
  return best;
}

/**
 * Formats a compact, zero-PII `X-Free-Tier-Headroom` header value.
 */
export function formatHeadroomHeader(meter: BudgetMeterSnapshot): string {
  return (
    `meter=${meter.meter}; severity=${meter.severity}; ` +
    `remaining=${meter.remaining}; cap=${meter.cap}; utilization=${meter.utilizationPct}`
  );
}

interface NormalizedMeterQuery {
  readonly meter: string;
  readonly cap: number;
  readonly window: BudgetMeterWindow;
  readonly period: string;
  readonly thresholds: { readonly warnPct: number; readonly criticalPct: number };
  readonly usedOverride: number | undefined;
}

const SNAPSHOT_QUERY_SQL =
  "WITH req(meter, period) AS (" +
  "SELECT CAST(json_extract(value, '$.m') AS TEXT), " +
  "CAST(json_extract(value, '$.p') AS TEXT) " +
  "FROM json_each(?1)" +
  ") " +
  "SELECT r.meter AS meter, r.period AS period, COALESCE(s.used, 0) AS used " +
  "FROM req r " +
  "LEFT JOIN spend_counters s " +
  "ON s.meter = r.meter AND s.period = r.period";

function meterPeriodKey(meter: string, period: string): string {
  return JSON.stringify([meter, period]);
}

/**
 * Reads `spend_counters` for the active UTC day/month across all configured meters
 * using batched single-statement `json_each(?1)` queries and returns a normalized,
 * strictly zero-PII `FreeTierBudgetSnapshot`.
 */
export async function getFreeTierBudgetSnapshot(
  db: D1DatabaseLike,
  meters: readonly BudgetMeterSpec[],
  options: BudgetSnapshotOptions = {},
): Promise<FreeTierBudgetSnapshot> {
  if (!Array.isArray(meters)) {
    throw new RangeError("meters must be an array");
  }
  const rawOptions = assertObjectInput(options, "options");
  const now = resolveTelemetryNow(rawOptions.now as Date | undefined);
  const defaultThresholds = normalizeBudgetThresholds(
    rawOptions.thresholds as BudgetThresholds | undefined,
  );

  const normalized: NormalizedMeterQuery[] = [];
  const toQuery = new Map<string, { meter: string; period: string }>();

  for (let i = 0; i < meters.length; i += 1) {
    const rawSpec = assertObjectInput(meters[i], `meters[${i}]`);
    const meter = validateTelemetryMeterName(rawSpec.meter, `meters[${i}].meter`);
    const cap = assertNonNegativeSafeInteger(rawSpec.cap, `meters[${i}].cap`);
    const window = resolveMeterWindow(rawSpec.window, `meters[${i}].window`);
    const period = resolveMeterPeriod(window, rawSpec.period, now, `meters[${i}].period`);
    const thresholds =
      rawSpec.thresholds !== undefined
        ? normalizeBudgetThresholds(rawSpec.thresholds as BudgetThresholds)
        : defaultThresholds;
    const usedOverride =
      rawSpec.usedOverride !== undefined
        ? assertNonNegativeSafeInteger(rawSpec.usedOverride, `meters[${i}].usedOverride`)
        : undefined;

    normalized.push({ meter, cap, window, period, thresholds, usedOverride });
    if (usedOverride === undefined) {
      const key = meterPeriodKey(meter, period);
      if (!toQuery.has(key)) {
        toQuery.set(key, { meter, period });
      }
    }
  }

  const counterValues = new Map<string, number>();
  const queryEntries = [...toQuery.values()];

  for (let i = 0; i < queryEntries.length; i += MAX_SNAPSHOT_QUERY_METERS) {
    const chunk = queryEntries.slice(i, i + MAX_SNAPSHOT_QUERY_METERS);
    const payload = JSON.stringify(chunk.map((entry) => ({ m: entry.meter, p: entry.period })));
    const batchResults = await db.batch<{ meter: string; period: string; used: number }>([
      db.prepare(SNAPSHOT_QUERY_SQL).bind(payload),
    ]);
    const rows = batchResults[0]?.results ?? [];
    for (const row of rows) {
      if (typeof row.meter !== "string" || typeof row.period !== "string") {
        throw new RangeError("spend_counters returned invalid meter/period row");
      }
      const used = assertNonNegativeSafeInteger(
        row.used,
        `spend_counters.${row.meter}.${row.period}`,
      );
      counterValues.set(meterPeriodKey(row.meter, row.period), used);
    }
  }

  const snapshots: BudgetMeterSnapshot[] = normalized.map((spec) => {
    const used =
      spec.usedOverride !== undefined
        ? spec.usedOverride
        : (counterValues.get(meterPeriodKey(spec.meter, spec.period)) ?? 0);
    return evaluateBudgetMeterSnapshot({
      meter: spec.meter,
      used,
      cap: spec.cap,
      window: spec.window,
      period: spec.period,
      thresholds: spec.thresholds,
      now,
    });
  });

  const tightest = selectTightestBudgetMeter(snapshots);
  const overallSeverity: BudgetSeverity = tightest ? tightest.severity : "ok";
  const worstMeter = tightest && overallSeverity !== "ok" ? tightest.meter : null;

  return {
    generatedAt: now.toISOString(),
    overallSeverity,
    worstMeter,
    meters: snapshots,
  };
}
