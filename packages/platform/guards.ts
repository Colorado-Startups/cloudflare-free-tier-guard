// SPDX-License-Identifier: Apache-2.0
// Zero-dependency fail-closed free-tier guards for Workers KV, D1, Workflows, and Workers account limits.
// Source limits: developers.cloudflare.com/{kv,d1,workflows,workers}/platform/limits/ (verified 2026-12-28).
// Zero node:* imports: compatible with Cloudflare Workers (workerd) and Node >=24.

import {
  CLOUDFLARE_FREE_TIER_LIMITS,
  createBudgetExceededResponse,
  type BudgetExceededResponseOptions,
  type D1FreeTierLimits,
  type KvFreeTierLimits,
  type WorkersFreeTierLimits,
  type WorkflowsFreeTierLimits,
} from "../core/limits.js";
import {
  SPEND_COUNTERS_MIGRATION_SQL,
  getD1BudgetUsed,
  reserveD1Budget,
  reserveD1BudgetAll,
  type D1BudgetReservation,
  type D1DatabaseLike,
} from "../workers-ai/d1-budget.js";
import { secondsUntilUtcMidnight, utcDayPeriod } from "../workers-ai/neurons.js";

export const KV_FREE_TIER_LIMITS: KvFreeTierLimits = CLOUDFLARE_FREE_TIER_LIMITS.kv;
export const D1_FREE_TIER_LIMITS: D1FreeTierLimits = CLOUDFLARE_FREE_TIER_LIMITS.d1;
export const WORKFLOWS_FREE_TIER_LIMITS: WorkflowsFreeTierLimits =
  CLOUDFLARE_FREE_TIER_LIMITS.workflows;
export const WORKERS_FREE_TIER_LIMITS: WorkersFreeTierLimits =
  CLOUDFLARE_FREE_TIER_LIMITS.workers;

export const PLATFORM_SPEND_COUNTERS_MIGRATION_SQL = SPEND_COUNTERS_MIGRATION_SQL;

export const PLATFORM_SPEND_METERS = Object.freeze({
  kvReads: "kv_reads",
  kvWrites: "kv_writes",
  kvDeletes: "kv_deletes",
  kvLists: "kv_lists",
  d1RowsRead: "d1_rows_read",
  d1RowsWritten: "d1_rows_written",
  workflowSteps: "workflow_steps",
  workersRequests: "workers_requests",
});

export type KvBudgetMetric =
  | "reads_per_day"
  | "writes_per_day"
  | "writes_per_second_per_key"
  | "deletes_per_day"
  | "lists_per_day"
  | "storage_bytes"
  | "namespaces"
  | "key_bytes"
  | "value_bytes"
  | "metadata_bytes";

export type D1BudgetMetric =
  | "rows_read_per_day"
  | "rows_written_per_day"
  | "database_bytes"
  | "account_storage_bytes"
  | "databases_per_account"
  | "queries_per_invocation"
  | "bound_params_per_query"
  | "row_bytes";

export type WorkflowBudgetMetric =
  | "steps_per_day"
  | "steps_per_instance"
  | "persisted_state_bytes"
  | "concurrent_instances"
  | "subrequests_per_instance";

export type WorkersAccountBudgetMetric =
  | "cron_triggers_per_account"
  | "workers_per_account"
  | "static_assets_per_version"
  | "requests_per_day";

export type PlatformBudgetMetric =
  | KvBudgetMetric
  | D1BudgetMetric
  | WorkflowBudgetMetric
  | WorkersAccountBudgetMetric;

export interface PlatformBudgetDecision<TMetric extends string = PlatformBudgetMetric> {
  readonly allowed: boolean;
  readonly status: 200 | 429;
  readonly breachedMetric: TMetric | null;
  readonly retryAfterSeconds: number;
}

export interface KvDailyGuardCaps {
  readonly readsPerDay?: number | undefined;
  readonly writesPerDay?: number | undefined;
  readonly writesPerSecondPerKey?: number | undefined;
  readonly deletesPerDay?: number | undefined;
  readonly listsPerDay?: number | undefined;
  readonly storageBytes?: number | undefined;
  readonly namespaces?: number | undefined;
  readonly maxKeyBytes?: number | undefined;
  readonly maxValueBytes?: number | undefined;
  readonly maxMetadataBytes?: number | undefined;
}

export interface KvDailyGuardInput {
  readonly usedReads?: number | undefined;
  readonly requestedReads?: number | undefined;
  readonly usedWrites?: number | undefined;
  readonly requestedWrites?: number | undefined;
  readonly sameKeyWritesInCurrentSecond?: number | undefined;
  readonly requestedSameKeyWrites?: number | undefined;
  readonly usedDeletes?: number | undefined;
  readonly requestedDeletes?: number | undefined;
  readonly usedLists?: number | undefined;
  readonly requestedLists?: number | undefined;
  readonly storedBytes?: number | undefined;
  readonly requestedStorageBytes?: number | undefined;
  readonly namespaceCount?: number | undefined;
  readonly requestedNamespaces?: number | undefined;
  readonly keyBytes?: number | undefined;
  readonly valueBytes?: number | undefined;
  readonly metadataBytes?: number | undefined;
  readonly caps?: KvDailyGuardCaps | undefined;
  readonly now?: Date | undefined;
}

export interface KvDailyGuardRemaining {
  readonly readsPerDay: number;
  readonly writesPerDay: number;
  readonly deletesPerDay: number;
  readonly listsPerDay: number;
  readonly storageBytes: number | null;
  readonly namespaces: number | null;
}

export interface KvDailyGuardResult extends PlatformBudgetDecision<KvBudgetMetric> {
  readonly breachedMetrics: readonly KvBudgetMetric[];
  readonly remaining: KvDailyGuardRemaining;
}

export interface D1GuardCaps {
  readonly rowsReadPerDay?: number | undefined;
  readonly rowsWrittenPerDay?: number | undefined;
  readonly databaseBytes?: number | undefined;
  readonly accountStorageBytes?: number | undefined;
  readonly databasesPerAccount?: number | undefined;
  readonly queriesPerInvocation?: number | undefined;
  readonly boundParamsPerQuery?: number | undefined;
  readonly maxRowBytes?: number | undefined;
}

export interface D1GuardInput {
  readonly usedRowsRead?: number | undefined;
  readonly requestedRowsRead?: number | undefined;
  readonly usedRowsWritten?: number | undefined;
  readonly requestedRowsWritten?: number | undefined;
  readonly databaseBytes?: number | undefined;
  readonly accountStorageBytes?: number | undefined;
  readonly requestedStorageBytes?: number | undefined;
  readonly databaseCount?: number | undefined;
  readonly requestedDatabases?: number | undefined;
  readonly queriesInInvocation?: number | undefined;
  readonly requestedQueries?: number | undefined;
  readonly boundParamsInQuery?: number | undefined;
  readonly rowBytes?: number | undefined;
  readonly caps?: D1GuardCaps | undefined;
  readonly now?: Date | undefined;
}

export interface D1GuardRemaining {
  readonly rowsReadPerDay: number;
  readonly rowsWrittenPerDay: number;
  readonly databaseBytes: number | null;
  readonly accountStorageBytes: number | null;
  readonly databases: number | null;
  readonly queriesInInvocation: number | null;
}

export interface D1GuardResult extends PlatformBudgetDecision<D1BudgetMetric> {
  readonly breachedMetrics: readonly D1BudgetMetric[];
  readonly remaining: D1GuardRemaining;
}

export interface WorkflowGuardCaps {
  readonly stepsPerDay?: number | undefined;
  readonly stepsPerInstance?: number | undefined;
  readonly persistedStateBytes?: number | undefined;
  readonly concurrentInstances?: number | undefined;
  readonly subrequestsPerInstance?: number | undefined;
}

export interface WorkflowGuardInput {
  readonly usedStepsToday?: number | undefined;
  readonly requestedSteps?: number | undefined;
  readonly instanceSteps?: number | undefined;
  /**
   * Optional per-instance step delta when an operation counts differently against the
   * daily quota vs the per-instance limit (for example `step.sleep`, which counts
   * toward daily billed steps but not the per-instance limit). Defaults to `requestedSteps`.
   */
  readonly requestedInstanceSteps?: number | undefined;
  readonly instancePersistedStateBytes?: number | undefined;
  readonly requestedPersistedStateBytes?: number | undefined;
  readonly concurrentInstances?: number | undefined;
  readonly requestedConcurrentInstances?: number | undefined;
  readonly instanceSubrequests?: number | undefined;
  readonly requestedSubrequests?: number | undefined;
  readonly caps?: WorkflowGuardCaps | undefined;
  readonly now?: Date | undefined;
}

export interface WorkflowGuardRemaining {
  readonly stepsPerDay: number;
  readonly stepsPerInstance: number | null;
  readonly persistedStateBytes: number | null;
  readonly concurrentInstances: number | null;
  readonly subrequestsPerInstance: number | null;
}

export interface WorkflowGuardResult extends PlatformBudgetDecision<WorkflowBudgetMetric> {
  readonly breachedMetrics: readonly WorkflowBudgetMetric[];
  readonly remaining: WorkflowGuardRemaining;
}

export interface WorkersAccountGuardCaps {
  readonly cronTriggersPerAccount?: number | undefined;
  readonly workersPerAccount?: number | undefined;
  readonly staticAssetsPerVersion?: number | undefined;
  readonly requestsPerDay?: number | undefined;
}

export interface WorkersAccountGuardInput {
  readonly cronTriggers?: number | undefined;
  readonly requestedCronTriggers?: number | undefined;
  readonly workersCount?: number | undefined;
  readonly requestedWorkers?: number | undefined;
  readonly staticAssetFiles?: number | undefined;
  readonly requestedStaticAssetFiles?: number | undefined;
  readonly usedRequestsToday?: number | undefined;
  readonly requestedRequests?: number | undefined;
  readonly caps?: WorkersAccountGuardCaps | undefined;
  readonly now?: Date | undefined;
}

export interface WorkersAccountGuardRemaining {
  readonly cronTriggers: number | null;
  readonly workers: number | null;
  readonly staticAssets: number | null;
  readonly requestsPerDay: number | null;
}

export interface WorkersAccountGuardResult
  extends PlatformBudgetDecision<WorkersAccountBudgetMetric> {
  readonly breachedMetrics: readonly WorkersAccountBudgetMetric[];
  readonly remaining: WorkersAccountGuardRemaining;
}

export interface KvD1DailyOpsCaps {
  readonly readsPerDay?: number | undefined;
  readonly writesPerDay?: number | undefined;
  readonly deletesPerDay?: number | undefined;
  readonly listsPerDay?: number | undefined;
}

export interface KvD1DailyOpsMeters {
  readonly reads?: string | undefined;
  readonly writes?: string | undefined;
  readonly deletes?: string | undefined;
  readonly lists?: string | undefined;
}

export interface KvD1DailyOpsReservationInput {
  readonly reads?: number | undefined;
  readonly writes?: number | undefined;
  readonly deletes?: number | undefined;
  readonly lists?: number | undefined;
  readonly caps?: KvD1DailyOpsCaps | undefined;
  readonly meters?: KvD1DailyOpsMeters | undefined;
  readonly now?: Date | undefined;
}

export type KvDailyOpsMetric =
  | "reads_per_day"
  | "writes_per_day"
  | "deletes_per_day"
  | "lists_per_day";

export interface KvD1DailyOpsReservationResult
  extends PlatformBudgetDecision<KvDailyOpsMetric> {
  readonly breachedMetrics: readonly KvDailyOpsMetric[];
  readonly period: string;
}

export interface KvD1DailyUsageOptions {
  readonly meters?: KvD1DailyOpsMeters | undefined;
  readonly now?: Date | undefined;
}

export interface KvD1DailyUsage {
  readonly period: string;
  readonly reads: number;
  readonly writes: number;
  readonly deletes: number;
  readonly lists: number;
}

export interface WorkflowD1StepsReservationInput {
  readonly steps: number;
  readonly dailyStepsCap?: number | undefined;
  readonly meter?: string | undefined;
  readonly now?: Date | undefined;
}

export interface WorkflowD1StepsReservationResult
  extends PlatformBudgetDecision<"steps_per_day"> {
  readonly period: string;
  readonly steps: number;
}

export interface WorkflowD1StepsUsageOptions {
  readonly meter?: string | undefined;
  readonly now?: Date | undefined;
}

export interface WorkflowD1StepsUsage {
  readonly period: string;
  readonly usedSteps: number;
}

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

function assertSafeSum(a: number, b: number, label: string): number {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) {
    throw new RangeError(`${label} exceeds Number.MAX_SAFE_INTEGER`);
  }
  return sum;
}

function assertBoundedCap(value: unknown, maxHardLimit: number, label: string): number {
  const n = assertNonNegativeSafeInteger(value, label);
  if (n > maxHardLimit) {
    throw new RangeError(`${label} must not exceed Free Tier limit ${maxHardLimit}`);
  }
  return n;
}

function resolveNow(now?: Date): Date {
  const resolved = now ?? new Date();
  if (!(resolved instanceof Date) || !Number.isFinite(resolved.getTime())) {
    throw new RangeError("now must be a valid Date");
  }
  return resolved;
}

function resolveMeter(meter: unknown, fallback: string, label = "meter"): string {
  if (meter === undefined) {
    return fallback;
  }
  if (typeof meter !== "string" || meter.length === 0 || meter.trim() !== meter) {
    throw new RangeError(`${label} must be a non-empty string without leading or trailing whitespace`);
  }
  return meter;
}

function remainingBeforeRequest(used: number, cap: number): number {
  return used >= cap ? 0 : cap - used;
}

/**
 * Fail-closed evaluator for Workers KV Free limits and safe caps.
 * Validates all supplied inputs and caps before checking so malformed values always throw RangeError.
 * Rejects any caller-supplied cap above Cloudflare Free Tier hard limits.
 */
export function evaluateKvDailyGuard(input: KvDailyGuardInput): KvDailyGuardResult {
  const raw = assertObjectInput(input, "input");

  const usedReads = assertNonNegativeSafeInteger(raw.usedReads ?? 0, "usedReads");
  const requestedReads = assertNonNegativeSafeInteger(raw.requestedReads ?? 0, "requestedReads");
  const usedWrites = assertNonNegativeSafeInteger(raw.usedWrites ?? 0, "usedWrites");
  const requestedWrites = assertNonNegativeSafeInteger(raw.requestedWrites ?? 0, "requestedWrites");

  const hasSameKeyCheck =
    raw.sameKeyWritesInCurrentSecond !== undefined || raw.requestedSameKeyWrites !== undefined;
  const sameKeyWritesInCurrentSecond = hasSameKeyCheck
    ? assertNonNegativeSafeInteger(
        raw.sameKeyWritesInCurrentSecond ?? 0,
        "sameKeyWritesInCurrentSecond",
      )
    : null;
  const requestedSameKeyWrites = hasSameKeyCheck
    ? assertNonNegativeSafeInteger(
        raw.requestedSameKeyWrites ?? 0,
        "requestedSameKeyWrites",
      )
    : null;

  const usedDeletes = assertNonNegativeSafeInteger(raw.usedDeletes ?? 0, "usedDeletes");
  const requestedDeletes = assertNonNegativeSafeInteger(
    raw.requestedDeletes ?? 0,
    "requestedDeletes",
  );
  const usedLists = assertNonNegativeSafeInteger(raw.usedLists ?? 0, "usedLists");
  const requestedLists = assertNonNegativeSafeInteger(raw.requestedLists ?? 0, "requestedLists");

  const hasStorageCheck =
    raw.storedBytes !== undefined || raw.requestedStorageBytes !== undefined;
  const storedBytes = hasStorageCheck
    ? assertNonNegativeSafeInteger(raw.storedBytes ?? 0, "storedBytes")
    : null;
  const requestedStorageBytes = hasStorageCheck
    ? assertNonNegativeSafeInteger(raw.requestedStorageBytes ?? 0, "requestedStorageBytes")
    : null;

  const hasNamespaceCheck =
    raw.namespaceCount !== undefined || raw.requestedNamespaces !== undefined;
  const namespaceCount = hasNamespaceCheck
    ? assertNonNegativeSafeInteger(raw.namespaceCount ?? 0, "namespaceCount")
    : null;
  const requestedNamespaces = hasNamespaceCheck
    ? assertNonNegativeSafeInteger(raw.requestedNamespaces ?? 0, "requestedNamespaces")
    : null;

  const keyBytes =
    raw.keyBytes !== undefined ? assertNonNegativeSafeInteger(raw.keyBytes, "keyBytes") : null;
  const valueBytes =
    raw.valueBytes !== undefined
      ? assertNonNegativeSafeInteger(raw.valueBytes, "valueBytes")
      : null;
  const metadataBytes =
    raw.metadataBytes !== undefined
      ? assertNonNegativeSafeInteger(raw.metadataBytes, "metadataBytes")
      : null;

  if (raw.caps !== undefined) {
    assertObjectInput(raw.caps, "caps");
  }
  const rawCaps = (raw.caps ?? {}) as Record<string, unknown>;

  const readsCap = assertBoundedCap(
    rawCaps.readsPerDay ?? KV_FREE_TIER_LIMITS.readsPerDaySafeCap,
    KV_FREE_TIER_LIMITS.readsPerDayLimit,
    "caps.readsPerDay",
  );
  const writesCap = assertBoundedCap(
    rawCaps.writesPerDay ?? KV_FREE_TIER_LIMITS.writesPerDaySafeCap,
    KV_FREE_TIER_LIMITS.writesPerDayLimit,
    "caps.writesPerDay",
  );
  const writesPerSecondCap = assertBoundedCap(
    rawCaps.writesPerSecondPerKey ?? KV_FREE_TIER_LIMITS.writesPerSecondPerKeyLimit,
    KV_FREE_TIER_LIMITS.writesPerSecondPerKeyLimit,
    "caps.writesPerSecondPerKey",
  );
  const deletesCap = assertBoundedCap(
    rawCaps.deletesPerDay ?? KV_FREE_TIER_LIMITS.deletesPerDaySafeCap,
    KV_FREE_TIER_LIMITS.deletesPerDayLimit,
    "caps.deletesPerDay",
  );
  const listsCap = assertBoundedCap(
    rawCaps.listsPerDay ?? KV_FREE_TIER_LIMITS.listsPerDaySafeCap,
    KV_FREE_TIER_LIMITS.listsPerDayLimit,
    "caps.listsPerDay",
  );
  const storageCap = assertBoundedCap(
    rawCaps.storageBytes ?? KV_FREE_TIER_LIMITS.storageBytesSafeCap,
    KV_FREE_TIER_LIMITS.storageBytesLimit,
    "caps.storageBytes",
  );
  const namespacesCap = assertBoundedCap(
    rawCaps.namespaces ?? KV_FREE_TIER_LIMITS.safeNamespacesCap,
    KV_FREE_TIER_LIMITS.maxNamespacesPerAccount,
    "caps.namespaces",
  );
  const maxKeyCap = assertBoundedCap(
    rawCaps.maxKeyBytes ?? KV_FREE_TIER_LIMITS.maxKeyBytes,
    KV_FREE_TIER_LIMITS.maxKeyBytes,
    "caps.maxKeyBytes",
  );
  const maxValueCap = assertBoundedCap(
    rawCaps.maxValueBytes ?? KV_FREE_TIER_LIMITS.maxValueBytes,
    KV_FREE_TIER_LIMITS.maxValueBytes,
    "caps.maxValueBytes",
  );
  const maxMetadataCap = assertBoundedCap(
    rawCaps.maxMetadataBytes ?? KV_FREE_TIER_LIMITS.maxMetadataBytes,
    KV_FREE_TIER_LIMITS.maxMetadataBytes,
    "caps.maxMetadataBytes",
  );

  const now = resolveNow(raw.now as Date | undefined);

  const projectedReads = assertSafeSum(usedReads, requestedReads, "usedReads + requestedReads");
  const projectedWrites = assertSafeSum(usedWrites, requestedWrites, "usedWrites + requestedWrites");
  const projectedSameKeyWrites =
    sameKeyWritesInCurrentSecond !== null && requestedSameKeyWrites !== null
      ? assertSafeSum(
          sameKeyWritesInCurrentSecond,
          requestedSameKeyWrites,
          "sameKeyWritesInCurrentSecond + requestedSameKeyWrites",
        )
      : null;
  const projectedDeletes = assertSafeSum(
    usedDeletes,
    requestedDeletes,
    "usedDeletes + requestedDeletes",
  );
  const projectedLists = assertSafeSum(usedLists, requestedLists, "usedLists + requestedLists");
  const projectedStorageBytes =
    storedBytes !== null && requestedStorageBytes !== null
      ? assertSafeSum(storedBytes, requestedStorageBytes, "storedBytes + requestedStorageBytes")
      : null;
  const projectedNamespaces =
    namespaceCount !== null && requestedNamespaces !== null
      ? assertSafeSum(
          namespaceCount,
          requestedNamespaces,
          "namespaceCount + requestedNamespaces",
        )
      : null;

  const breachedMetrics: KvBudgetMetric[] = [];
  if (projectedReads > readsCap) breachedMetrics.push("reads_per_day");
  if (projectedWrites > writesCap) breachedMetrics.push("writes_per_day");
  if (projectedSameKeyWrites !== null && projectedSameKeyWrites > writesPerSecondCap) {
    breachedMetrics.push("writes_per_second_per_key");
  }
  if (projectedDeletes > deletesCap) breachedMetrics.push("deletes_per_day");
  if (projectedLists > listsCap) breachedMetrics.push("lists_per_day");
  if (projectedStorageBytes !== null && projectedStorageBytes > storageCap) {
    breachedMetrics.push("storage_bytes");
  }
  if (projectedNamespaces !== null && projectedNamespaces > namespacesCap) {
    breachedMetrics.push("namespaces");
  }
  if (keyBytes !== null && keyBytes > maxKeyCap) breachedMetrics.push("key_bytes");
  if (valueBytes !== null && valueBytes > maxValueCap) breachedMetrics.push("value_bytes");
  if (metadataBytes !== null && metadataBytes > maxMetadataCap) {
    breachedMetrics.push("metadata_bytes");
  }

  const allowed = breachedMetrics.length === 0;
  const onlyPerSecondWriteBreach =
    breachedMetrics.length === 1 && breachedMetrics[0] === "writes_per_second_per_key";

  return {
    allowed,
    status: allowed ? 200 : 429,
    breachedMetric: breachedMetrics[0] ?? null,
    breachedMetrics,
    remaining: {
      readsPerDay: remainingBeforeRequest(usedReads, readsCap),
      writesPerDay: remainingBeforeRequest(usedWrites, writesCap),
      deletesPerDay: remainingBeforeRequest(usedDeletes, deletesCap),
      listsPerDay: remainingBeforeRequest(usedLists, listsCap),
      storageBytes:
        storedBytes !== null ? remainingBeforeRequest(storedBytes, storageCap) : null,
      namespaces:
        namespaceCount !== null ? remainingBeforeRequest(namespaceCount, namespacesCap) : null,
    },
    retryAfterSeconds: allowed ? 0 : onlyPerSecondWriteBreach ? 1 : secondsUntilUtcMidnight(now),
  };
}

/**
 * Fail-closed evaluator for Cloudflare D1 Free limits and safe caps.
 * Covers daily rows read/written, single-DB 500 MB and account 5 GB storage,
 * database count (10/account), queries/invocation (1,000), bound params (100), and row size (2 MB).
 */
export function evaluateD1Guard(input: D1GuardInput): D1GuardResult {
  const raw = assertObjectInput(input, "input");

  const usedRowsRead = assertNonNegativeSafeInteger(raw.usedRowsRead ?? 0, "usedRowsRead");
  const requestedRowsRead = assertNonNegativeSafeInteger(
    raw.requestedRowsRead ?? 0,
    "requestedRowsRead",
  );
  const usedRowsWritten = assertNonNegativeSafeInteger(
    raw.usedRowsWritten ?? 0,
    "usedRowsWritten",
  );
  const requestedRowsWritten = assertNonNegativeSafeInteger(
    raw.requestedRowsWritten ?? 0,
    "requestedRowsWritten",
  );

  const hasDatabaseBytesCheck =
    raw.databaseBytes !== undefined ||
    (raw.requestedStorageBytes !== undefined && raw.accountStorageBytes === undefined);
  const hasAccountStorageCheck = raw.accountStorageBytes !== undefined;

  const databaseBytes =
    raw.databaseBytes !== undefined
      ? assertNonNegativeSafeInteger(raw.databaseBytes, "databaseBytes")
      : hasDatabaseBytesCheck
        ? 0
        : null;
  const accountStorageBytes = hasAccountStorageCheck
    ? assertNonNegativeSafeInteger(raw.accountStorageBytes, "accountStorageBytes")
    : null;
  const requestedStorageBytes =
    raw.requestedStorageBytes !== undefined
      ? assertNonNegativeSafeInteger(raw.requestedStorageBytes, "requestedStorageBytes")
      : hasDatabaseBytesCheck || hasAccountStorageCheck
        ? 0
        : null;

  const hasDatabaseCountCheck =
    raw.databaseCount !== undefined || raw.requestedDatabases !== undefined;
  const databaseCount = hasDatabaseCountCheck
    ? assertNonNegativeSafeInteger(raw.databaseCount ?? 0, "databaseCount")
    : null;
  const requestedDatabases = hasDatabaseCountCheck
    ? assertNonNegativeSafeInteger(raw.requestedDatabases ?? 0, "requestedDatabases")
    : null;

  const hasQueriesCheck =
    raw.queriesInInvocation !== undefined || raw.requestedQueries !== undefined;
  const queriesInInvocation = hasQueriesCheck
    ? assertNonNegativeSafeInteger(raw.queriesInInvocation ?? 0, "queriesInInvocation")
    : null;
  const requestedQueries = hasQueriesCheck
    ? assertNonNegativeSafeInteger(raw.requestedQueries ?? 0, "requestedQueries")
    : null;

  const boundParamsInQuery =
    raw.boundParamsInQuery !== undefined
      ? assertNonNegativeSafeInteger(raw.boundParamsInQuery, "boundParamsInQuery")
      : null;
  const rowBytes =
    raw.rowBytes !== undefined ? assertNonNegativeSafeInteger(raw.rowBytes, "rowBytes") : null;

  if (raw.caps !== undefined) {
    assertObjectInput(raw.caps, "caps");
  }
  const rawCaps = (raw.caps ?? {}) as Record<string, unknown>;

  const rowsReadCap = assertBoundedCap(
    rawCaps.rowsReadPerDay ?? D1_FREE_TIER_LIMITS.rowsReadPerDaySafeCap,
    D1_FREE_TIER_LIMITS.rowsReadPerDay,
    "caps.rowsReadPerDay",
  );
  const rowsWrittenCap = assertBoundedCap(
    rawCaps.rowsWrittenPerDay ?? D1_FREE_TIER_LIMITS.rowsWrittenPerDaySafeCap,
    D1_FREE_TIER_LIMITS.rowsWrittenPerDay,
    "caps.rowsWrittenPerDay",
  );
  const databaseBytesCap = assertBoundedCap(
    rawCaps.databaseBytes ?? D1_FREE_TIER_LIMITS.maxDatabaseBytesSafeCap,
    D1_FREE_TIER_LIMITS.maxDatabaseBytesLimit,
    "caps.databaseBytes",
  );
  const accountStorageBytesCap = assertBoundedCap(
    rawCaps.accountStorageBytes ?? D1_FREE_TIER_LIMITS.accountStorageBytesSafeCap,
    D1_FREE_TIER_LIMITS.accountStorageBytesLimit,
    "caps.accountStorageBytes",
  );
  const databasesCap = assertBoundedCap(
    rawCaps.databasesPerAccount ?? D1_FREE_TIER_LIMITS.databasesPerAccountSafeCap,
    D1_FREE_TIER_LIMITS.databasesPerAccountLimit,
    "caps.databasesPerAccount",
  );
  const queriesCap = assertBoundedCap(
    rawCaps.queriesPerInvocation ?? D1_FREE_TIER_LIMITS.queriesPerInvocationLimit,
    D1_FREE_TIER_LIMITS.queriesPerInvocationLimit,
    "caps.queriesPerInvocation",
  );
  const boundParamsCap = assertBoundedCap(
    rawCaps.boundParamsPerQuery ?? D1_FREE_TIER_LIMITS.boundParamsPerQueryLimit,
    D1_FREE_TIER_LIMITS.boundParamsPerQueryLimit,
    "caps.boundParamsPerQuery",
  );
  const maxRowBytesCap = assertBoundedCap(
    rawCaps.maxRowBytes ?? D1_FREE_TIER_LIMITS.maxRowBytesLimit,
    D1_FREE_TIER_LIMITS.maxRowBytesLimit,
    "caps.maxRowBytes",
  );

  const now = resolveNow(raw.now as Date | undefined);

  const projectedRowsRead = assertSafeSum(
    usedRowsRead,
    requestedRowsRead,
    "usedRowsRead + requestedRowsRead",
  );
  const projectedRowsWritten = assertSafeSum(
    usedRowsWritten,
    requestedRowsWritten,
    "usedRowsWritten + requestedRowsWritten",
  );
  const projectedDatabaseBytes =
    databaseBytes !== null && requestedStorageBytes !== null
      ? assertSafeSum(
          databaseBytes,
          requestedStorageBytes,
          "databaseBytes + requestedStorageBytes",
        )
      : null;
  const projectedAccountStorageBytes =
    accountStorageBytes !== null && requestedStorageBytes !== null
      ? assertSafeSum(
          accountStorageBytes,
          requestedStorageBytes,
          "accountStorageBytes + requestedStorageBytes",
        )
      : null;
  const projectedDatabases =
    databaseCount !== null && requestedDatabases !== null
      ? assertSafeSum(
          databaseCount,
          requestedDatabases,
          "databaseCount + requestedDatabases",
        )
      : null;
  const projectedQueries =
    queriesInInvocation !== null && requestedQueries !== null
      ? assertSafeSum(
          queriesInInvocation,
          requestedQueries,
          "queriesInInvocation + requestedQueries",
        )
      : null;

  const breachedMetrics: D1BudgetMetric[] = [];
  if (projectedRowsRead > rowsReadCap) breachedMetrics.push("rows_read_per_day");
  if (projectedRowsWritten > rowsWrittenCap) breachedMetrics.push("rows_written_per_day");
  if (projectedDatabaseBytes !== null && projectedDatabaseBytes > databaseBytesCap) {
    breachedMetrics.push("database_bytes");
  }
  if (
    projectedAccountStorageBytes !== null &&
    projectedAccountStorageBytes > accountStorageBytesCap
  ) {
    breachedMetrics.push("account_storage_bytes");
  }
  if (projectedDatabases !== null && projectedDatabases > databasesCap) {
    breachedMetrics.push("databases_per_account");
  }
  if (projectedQueries !== null && projectedQueries > queriesCap) {
    breachedMetrics.push("queries_per_invocation");
  }
  if (boundParamsInQuery !== null && boundParamsInQuery > boundParamsCap) {
    breachedMetrics.push("bound_params_per_query");
  }
  if (rowBytes !== null && rowBytes > maxRowBytesCap) breachedMetrics.push("row_bytes");

  const allowed = breachedMetrics.length === 0;
  return {
    allowed,
    status: allowed ? 200 : 429,
    breachedMetric: breachedMetrics[0] ?? null,
    breachedMetrics,
    remaining: {
      rowsReadPerDay: remainingBeforeRequest(usedRowsRead, rowsReadCap),
      rowsWrittenPerDay: remainingBeforeRequest(usedRowsWritten, rowsWrittenCap),
      databaseBytes:
        databaseBytes !== null ? remainingBeforeRequest(databaseBytes, databaseBytesCap) : null,
      accountStorageBytes:
        accountStorageBytes !== null
          ? remainingBeforeRequest(accountStorageBytes, accountStorageBytesCap)
          : null,
      databases:
        databaseCount !== null ? remainingBeforeRequest(databaseCount, databasesCap) : null,
      queriesInInvocation:
        queriesInInvocation !== null
          ? remainingBeforeRequest(queriesInInvocation, queriesCap)
          : null,
    },
    retryAfterSeconds: allowed ? 0 : secondsUntilUtcMidnight(now),
  };
}

/**
 * Fail-closed evaluator for Cloudflare Workflows Free limits and safe caps.
 * Covers daily steps (3,000/day), steps/instance (1,024), persisted state (100 MB/instance),
 * concurrent instances (100/account), and subrequests/instance (50).
 * Pass `requestedInstanceSteps: 0` for operations like `step.sleep` that count toward
 * daily billed steps (`requestedSteps`) but not the per-instance step maximum.
 */
export function evaluateWorkflowGuard(input: WorkflowGuardInput): WorkflowGuardResult {
  const raw = assertObjectInput(input, "input");

  const usedStepsToday = assertNonNegativeSafeInteger(
    raw.usedStepsToday ?? 0,
    "usedStepsToday",
  );
  const requestedSteps = assertNonNegativeSafeInteger(
    raw.requestedSteps ?? 0,
    "requestedSteps",
  );
  const instanceSteps =
    raw.instanceSteps !== undefined
      ? assertNonNegativeSafeInteger(raw.instanceSteps, "instanceSteps")
      : null;
  const requestedInstanceSteps =
    raw.requestedInstanceSteps !== undefined
      ? assertNonNegativeSafeInteger(raw.requestedInstanceSteps, "requestedInstanceSteps")
      : requestedSteps;

  const hasStateCheck =
    raw.instancePersistedStateBytes !== undefined ||
    raw.requestedPersistedStateBytes !== undefined;
  const instancePersistedStateBytes = hasStateCheck
    ? assertNonNegativeSafeInteger(
        raw.instancePersistedStateBytes ?? 0,
        "instancePersistedStateBytes",
      )
    : null;
  const requestedPersistedStateBytes = hasStateCheck
    ? assertNonNegativeSafeInteger(
        raw.requestedPersistedStateBytes ?? 0,
        "requestedPersistedStateBytes",
      )
    : null;

  const hasConcurrentCheck =
    raw.concurrentInstances !== undefined || raw.requestedConcurrentInstances !== undefined;
  const concurrentInstances = hasConcurrentCheck
    ? assertNonNegativeSafeInteger(raw.concurrentInstances ?? 0, "concurrentInstances")
    : null;
  const requestedConcurrentInstances = hasConcurrentCheck
    ? assertNonNegativeSafeInteger(
        raw.requestedConcurrentInstances ?? 0,
        "requestedConcurrentInstances",
      )
    : null;

  const hasSubrequestsCheck =
    raw.instanceSubrequests !== undefined || raw.requestedSubrequests !== undefined;
  const instanceSubrequests = hasSubrequestsCheck
    ? assertNonNegativeSafeInteger(raw.instanceSubrequests ?? 0, "instanceSubrequests")
    : null;
  const requestedSubrequests = hasSubrequestsCheck
    ? assertNonNegativeSafeInteger(raw.requestedSubrequests ?? 0, "requestedSubrequests")
    : null;

  if (raw.caps !== undefined) {
    assertObjectInput(raw.caps, "caps");
  }
  const rawCaps = (raw.caps ?? {}) as Record<string, unknown>;

  const stepsPerDayCap = assertBoundedCap(
    rawCaps.stepsPerDay ?? WORKFLOWS_FREE_TIER_LIMITS.stepsPerDaySafeCap,
    WORKFLOWS_FREE_TIER_LIMITS.stepsPerDayLimit,
    "caps.stepsPerDay",
  );
  const stepsPerInstanceCap = assertBoundedCap(
    rawCaps.stepsPerInstance ?? WORKFLOWS_FREE_TIER_LIMITS.safeStepsPerInstanceCap,
    WORKFLOWS_FREE_TIER_LIMITS.maxStepsPerInstance,
    "caps.stepsPerInstance",
  );
  const persistedStateCap = assertBoundedCap(
    rawCaps.persistedStateBytes ??
      WORKFLOWS_FREE_TIER_LIMITS.safePersistedStateBytesPerInstanceCap,
    WORKFLOWS_FREE_TIER_LIMITS.maxPersistedStateBytesPerInstance,
    "caps.persistedStateBytes",
  );
  const concurrentCap = assertBoundedCap(
    rawCaps.concurrentInstances ?? WORKFLOWS_FREE_TIER_LIMITS.safeConcurrentInstancesCap,
    WORKFLOWS_FREE_TIER_LIMITS.maxConcurrentInstancesPerAccount,
    "caps.concurrentInstances",
  );
  const subrequestsCap = assertBoundedCap(
    rawCaps.subrequestsPerInstance ?? WORKFLOWS_FREE_TIER_LIMITS.safeSubrequestsPerInstanceCap,
    WORKFLOWS_FREE_TIER_LIMITS.maxSubrequestsPerInstance,
    "caps.subrequestsPerInstance",
  );

  const now = resolveNow(raw.now as Date | undefined);

  const projectedStepsToday = assertSafeSum(
    usedStepsToday,
    requestedSteps,
    "usedStepsToday + requestedSteps",
  );
  const projectedInstanceSteps =
    instanceSteps !== null
      ? assertSafeSum(
          instanceSteps,
          requestedInstanceSteps,
          "instanceSteps + requestedInstanceSteps",
        )
      : null;
  const projectedPersistedStateBytes =
    instancePersistedStateBytes !== null && requestedPersistedStateBytes !== null
      ? assertSafeSum(
          instancePersistedStateBytes,
          requestedPersistedStateBytes,
          "instancePersistedStateBytes + requestedPersistedStateBytes",
        )
      : null;
  const projectedConcurrentInstances =
    concurrentInstances !== null && requestedConcurrentInstances !== null
      ? assertSafeSum(
          concurrentInstances,
          requestedConcurrentInstances,
          "concurrentInstances + requestedConcurrentInstances",
        )
      : null;
  const projectedSubrequests =
    instanceSubrequests !== null && requestedSubrequests !== null
      ? assertSafeSum(
          instanceSubrequests,
          requestedSubrequests,
          "instanceSubrequests + requestedSubrequests",
        )
      : null;

  const breachedMetrics: WorkflowBudgetMetric[] = [];
  if (projectedStepsToday > stepsPerDayCap) breachedMetrics.push("steps_per_day");
  if (projectedInstanceSteps !== null && projectedInstanceSteps > stepsPerInstanceCap) {
    breachedMetrics.push("steps_per_instance");
  }
  if (projectedPersistedStateBytes !== null && projectedPersistedStateBytes > persistedStateCap) {
    breachedMetrics.push("persisted_state_bytes");
  }
  if (projectedConcurrentInstances !== null && projectedConcurrentInstances > concurrentCap) {
    breachedMetrics.push("concurrent_instances");
  }
  if (projectedSubrequests !== null && projectedSubrequests > subrequestsCap) {
    breachedMetrics.push("subrequests_per_instance");
  }

  const allowed = breachedMetrics.length === 0;
  return {
    allowed,
    status: allowed ? 200 : 429,
    breachedMetric: breachedMetrics[0] ?? null,
    breachedMetrics,
    remaining: {
      stepsPerDay: remainingBeforeRequest(usedStepsToday, stepsPerDayCap),
      stepsPerInstance:
        instanceSteps !== null
          ? remainingBeforeRequest(instanceSteps, stepsPerInstanceCap)
          : null,
      persistedStateBytes:
        instancePersistedStateBytes !== null
          ? remainingBeforeRequest(instancePersistedStateBytes, persistedStateCap)
          : null,
      concurrentInstances:
        concurrentInstances !== null
          ? remainingBeforeRequest(concurrentInstances, concurrentCap)
          : null,
      subrequestsPerInstance:
        instanceSubrequests !== null
          ? remainingBeforeRequest(instanceSubrequests, subrequestsCap)
          : null,
    },
    retryAfterSeconds: allowed ? 0 : secondsUntilUtcMidnight(now),
  };
}

/**
 * Fail-closed evaluator for Workers Free account-level limits and safe caps.
 * Covers Cron Triggers (5/account), Workers count (100/account),
 * Static Asset files/version (20,000), and daily requests (100,000/day).
 */
export function evaluateWorkersAccountGuard(
  input: WorkersAccountGuardInput,
): WorkersAccountGuardResult {
  const raw = assertObjectInput(input, "input");

  const hasCronCheck =
    raw.cronTriggers !== undefined || raw.requestedCronTriggers !== undefined;
  const cronTriggers = hasCronCheck
    ? assertNonNegativeSafeInteger(raw.cronTriggers ?? 0, "cronTriggers")
    : null;
  const requestedCronTriggers = hasCronCheck
    ? assertNonNegativeSafeInteger(raw.requestedCronTriggers ?? 0, "requestedCronTriggers")
    : null;

  const hasWorkersCheck =
    raw.workersCount !== undefined || raw.requestedWorkers !== undefined;
  const workersCount = hasWorkersCheck
    ? assertNonNegativeSafeInteger(raw.workersCount ?? 0, "workersCount")
    : null;
  const requestedWorkers = hasWorkersCheck
    ? assertNonNegativeSafeInteger(raw.requestedWorkers ?? 0, "requestedWorkers")
    : null;

  const hasAssetsCheck =
    raw.staticAssetFiles !== undefined || raw.requestedStaticAssetFiles !== undefined;
  const staticAssetFiles = hasAssetsCheck
    ? assertNonNegativeSafeInteger(raw.staticAssetFiles ?? 0, "staticAssetFiles")
    : null;
  const requestedStaticAssetFiles = hasAssetsCheck
    ? assertNonNegativeSafeInteger(
        raw.requestedStaticAssetFiles ?? 0,
        "requestedStaticAssetFiles",
      )
    : null;

  const hasRequestsCheck =
    raw.usedRequestsToday !== undefined || raw.requestedRequests !== undefined;
  const usedRequestsToday = hasRequestsCheck
    ? assertNonNegativeSafeInteger(raw.usedRequestsToday ?? 0, "usedRequestsToday")
    : null;
  const requestedRequests = hasRequestsCheck
    ? assertNonNegativeSafeInteger(raw.requestedRequests ?? 0, "requestedRequests")
    : null;

  if (raw.caps !== undefined) {
    assertObjectInput(raw.caps, "caps");
  }
  const rawCaps = (raw.caps ?? {}) as Record<string, unknown>;

  const cronCap = assertBoundedCap(
    rawCaps.cronTriggersPerAccount ?? WORKERS_FREE_TIER_LIMITS.cronTriggersPerAccountSafeCap,
    WORKERS_FREE_TIER_LIMITS.cronTriggersPerAccountLimit,
    "caps.cronTriggersPerAccount",
  );
  const workersCap = assertBoundedCap(
    rawCaps.workersPerAccount ?? WORKERS_FREE_TIER_LIMITS.workersPerAccountSafeCap,
    WORKERS_FREE_TIER_LIMITS.workersPerAccountLimit,
    "caps.workersPerAccount",
  );
  const assetsCap = assertBoundedCap(
    rawCaps.staticAssetsPerVersion ?? WORKERS_FREE_TIER_LIMITS.staticAssetsPerVersionSafeCap,
    WORKERS_FREE_TIER_LIMITS.staticAssetsPerVersionLimit,
    "caps.staticAssetsPerVersion",
  );
  const requestsCap = assertBoundedCap(
    rawCaps.requestsPerDay ?? WORKERS_FREE_TIER_LIMITS.requestsPerDaySafeCap,
    WORKERS_FREE_TIER_LIMITS.requestsPerDay,
    "caps.requestsPerDay",
  );

  const now = resolveNow(raw.now as Date | undefined);

  const projectedCron =
    cronTriggers !== null && requestedCronTriggers !== null
      ? assertSafeSum(
          cronTriggers,
          requestedCronTriggers,
          "cronTriggers + requestedCronTriggers",
        )
      : null;
  const projectedWorkers =
    workersCount !== null && requestedWorkers !== null
      ? assertSafeSum(workersCount, requestedWorkers, "workersCount + requestedWorkers")
      : null;
  const projectedAssets =
    staticAssetFiles !== null && requestedStaticAssetFiles !== null
      ? assertSafeSum(
          staticAssetFiles,
          requestedStaticAssetFiles,
          "staticAssetFiles + requestedStaticAssetFiles",
        )
      : null;
  const projectedRequests =
    usedRequestsToday !== null && requestedRequests !== null
      ? assertSafeSum(
          usedRequestsToday,
          requestedRequests,
          "usedRequestsToday + requestedRequests",
        )
      : null;

  const breachedMetrics: WorkersAccountBudgetMetric[] = [];
  if (projectedCron !== null && projectedCron > cronCap) {
    breachedMetrics.push("cron_triggers_per_account");
  }
  if (projectedWorkers !== null && projectedWorkers > workersCap) {
    breachedMetrics.push("workers_per_account");
  }
  if (projectedAssets !== null && projectedAssets > assetsCap) {
    breachedMetrics.push("static_assets_per_version");
  }
  if (projectedRequests !== null && projectedRequests > requestsCap) {
    breachedMetrics.push("requests_per_day");
  }

  const allowed = breachedMetrics.length === 0;
  return {
    allowed,
    status: allowed ? 200 : 429,
    breachedMetric: breachedMetrics[0] ?? null,
    breachedMetrics,
    remaining: {
      cronTriggers:
        cronTriggers !== null ? remainingBeforeRequest(cronTriggers, cronCap) : null,
      workers:
        workersCount !== null ? remainingBeforeRequest(workersCount, workersCap) : null,
      staticAssets:
        staticAssetFiles !== null ? remainingBeforeRequest(staticAssetFiles, assetsCap) : null,
      requestsPerDay:
        usedRequestsToday !== null ? remainingBeforeRequest(usedRequestsToday, requestsCap) : null,
    },
    retryAfterSeconds: allowed ? 0 : secondsUntilUtcMidnight(now),
  };
}

/**
 * Creates a hardened HTTP 429 JSON response from any platform guard decision.
 */
export function createPlatformBudgetExceededResponse(
  decision: PlatformBudgetDecision<string>,
  options: BudgetExceededResponseOptions = {},
): Response {
  const resource = decision.breachedMetric
    ? `platform_${decision.breachedMetric}`
    : "platform";
  const retryAfter = options.retryAfterSeconds ?? decision.retryAfterSeconds;
  return createBudgetExceededResponse(resource, {
    ...options,
    retryAfterSeconds: retryAfter,
  });
}

function resolveKvMeters(rawMeters: unknown): {
  reads: string;
  writes: string;
  deletes: string;
  lists: string;
} {
  if (rawMeters !== undefined) {
    assertObjectInput(rawMeters, "meters");
  }
  const m = (rawMeters ?? {}) as Record<string, unknown>;
  return {
    reads: resolveMeter(m.reads, PLATFORM_SPEND_METERS.kvReads, "meters.reads"),
    writes: resolveMeter(m.writes, PLATFORM_SPEND_METERS.kvWrites, "meters.writes"),
    deletes: resolveMeter(m.deletes, PLATFORM_SPEND_METERS.kvDeletes, "meters.deletes"),
    lists: resolveMeter(m.lists, PLATFORM_SPEND_METERS.kvLists, "meters.lists"),
  };
}

/**
 * Atomically reserves daily Workers KV operations (reads, writes, deletes, lists)
 * in D1 `spend_counters`. All non-zero meters succeed together or none is modified.
 */
export async function reserveKvD1DailyOps(
  db: D1DatabaseLike,
  input: KvD1DailyOpsReservationInput,
): Promise<KvD1DailyOpsReservationResult> {
  const raw = assertObjectInput(input, "input");

  const reads = assertNonNegativeSafeInteger(raw.reads ?? 0, "reads");
  const writes = assertNonNegativeSafeInteger(raw.writes ?? 0, "writes");
  const deletes = assertNonNegativeSafeInteger(raw.deletes ?? 0, "deletes");
  const lists = assertNonNegativeSafeInteger(raw.lists ?? 0, "lists");

  if (raw.caps !== undefined) {
    assertObjectInput(raw.caps, "caps");
  }
  const rawCaps = (raw.caps ?? {}) as Record<string, unknown>;
  const readsCap = assertBoundedCap(
    rawCaps.readsPerDay ?? KV_FREE_TIER_LIMITS.readsPerDaySafeCap,
    KV_FREE_TIER_LIMITS.readsPerDayLimit,
    "caps.readsPerDay",
  );
  const writesCap = assertBoundedCap(
    rawCaps.writesPerDay ?? KV_FREE_TIER_LIMITS.writesPerDaySafeCap,
    KV_FREE_TIER_LIMITS.writesPerDayLimit,
    "caps.writesPerDay",
  );
  const deletesCap = assertBoundedCap(
    rawCaps.deletesPerDay ?? KV_FREE_TIER_LIMITS.deletesPerDaySafeCap,
    KV_FREE_TIER_LIMITS.deletesPerDayLimit,
    "caps.deletesPerDay",
  );
  const listsCap = assertBoundedCap(
    rawCaps.listsPerDay ?? KV_FREE_TIER_LIMITS.listsPerDaySafeCap,
    KV_FREE_TIER_LIMITS.listsPerDayLimit,
    "caps.listsPerDay",
  );

  const meters = resolveKvMeters(raw.meters);
  const now = resolveNow(raw.now as Date | undefined);
  const period = utcDayPeriod(now);

  const entries: Array<{
    metric: KvDailyOpsMetric;
    meter: string;
    amount: number;
    limit: number;
  }> = [
    { metric: "reads_per_day", meter: meters.reads, amount: reads, limit: readsCap },
    { metric: "writes_per_day", meter: meters.writes, amount: writes, limit: writesCap },
    { metric: "deletes_per_day", meter: meters.deletes, amount: deletes, limit: deletesCap },
    { metric: "lists_per_day", meter: meters.lists, amount: lists, limit: listsCap },
  ];

  const active = entries.filter((entry) => entry.amount > 0);
  if (active.length === 0) {
    const breachedMetrics: KvDailyOpsMetric[] = [];
    for (const entry of entries) {
      const used = await getD1BudgetUsed(db, { meter: entry.meter, period });
      if (used > entry.limit) {
        breachedMetrics.push(entry.metric);
      }
    }
    const allowed = breachedMetrics.length === 0;
    return {
      allowed,
      status: allowed ? 200 : 429,
      breachedMetric: breachedMetrics[0] ?? null,
      breachedMetrics,
      period,
      retryAfterSeconds: allowed ? 0 : secondsUntilUtcMidnight(now),
    };
  }

  const reservations: D1BudgetReservation[] = active.map((entry) => ({
    meter: entry.meter,
    period,
    amount: entry.amount,
    limit: entry.limit,
  }));
  const allowed = await reserveD1BudgetAll(db, reservations);
  if (allowed) {
    return {
      allowed: true,
      status: 200,
      breachedMetric: null,
      breachedMetrics: [],
      period,
      retryAfterSeconds: 0,
    };
  }

  const breachedMetrics: KvDailyOpsMetric[] = [];
  if (active.length === 1) {
    breachedMetrics.push(active[0]!.metric);
  } else {
    for (const entry of active) {
      const used = await getD1BudgetUsed(db, { meter: entry.meter, period });
      if (used + entry.amount > entry.limit) {
        breachedMetrics.push(entry.metric);
      }
    }
    if (breachedMetrics.length === 0) {
      breachedMetrics.push(active[0]!.metric);
    }
  }

  return {
    allowed: false,
    status: 429,
    breachedMetric: breachedMetrics[0] ?? null,
    breachedMetrics,
    period,
    retryAfterSeconds: secondsUntilUtcMidnight(now),
  };
}

/**
 * Reads today's Workers KV operation counts from D1 `spend_counters`.
 */
export async function getKvD1DailyUsage(
  db: D1DatabaseLike,
  options: KvD1DailyUsageOptions = {},
): Promise<KvD1DailyUsage> {
  const raw = assertObjectInput(options, "options");
  const meters = resolveKvMeters(raw.meters);
  const now = resolveNow(raw.now as Date | undefined);
  const period = utcDayPeriod(now);
  const [reads, writes, deletes, lists] = await Promise.all([
    getD1BudgetUsed(db, { meter: meters.reads, period }),
    getD1BudgetUsed(db, { meter: meters.writes, period }),
    getD1BudgetUsed(db, { meter: meters.deletes, period }),
    getD1BudgetUsed(db, { meter: meters.lists, period }),
  ]);
  return { period, reads, writes, deletes, lists };
}

/**
 * Atomically reserves daily Cloudflare Workflows steps in D1 `spend_counters`.
 */
export async function reserveWorkflowD1Steps(
  db: D1DatabaseLike,
  input: WorkflowD1StepsReservationInput,
): Promise<WorkflowD1StepsReservationResult> {
  const raw = assertObjectInput(input, "input");
  const steps = assertNonNegativeSafeInteger(raw.steps, "steps");
  const dailyStepsCap = assertBoundedCap(
    raw.dailyStepsCap ?? WORKFLOWS_FREE_TIER_LIMITS.stepsPerDaySafeCap,
    WORKFLOWS_FREE_TIER_LIMITS.stepsPerDayLimit,
    "dailyStepsCap",
  );
  const meter = resolveMeter(raw.meter, PLATFORM_SPEND_METERS.workflowSteps);
  const now = resolveNow(raw.now as Date | undefined);
  const period = utcDayPeriod(now);

  const allowed =
    steps === 0
      ? (await getD1BudgetUsed(db, { meter, period })) <= dailyStepsCap
      : await reserveD1Budget(db, {
          meter,
          period,
          amount: steps,
          limit: dailyStepsCap,
        });

  return {
    allowed,
    status: allowed ? 200 : 429,
    breachedMetric: allowed ? null : "steps_per_day",
    period,
    steps,
    retryAfterSeconds: allowed ? 0 : secondsUntilUtcMidnight(now),
  };
}

/**
 * Reads today's Cloudflare Workflows step count from D1 `spend_counters`.
 */
export async function getWorkflowD1StepsUsed(
  db: D1DatabaseLike,
  options: WorkflowD1StepsUsageOptions = {},
): Promise<WorkflowD1StepsUsage> {
  const raw = assertObjectInput(options, "options");
  const meter = resolveMeter(raw.meter, PLATFORM_SPEND_METERS.workflowSteps);
  const now = resolveNow(raw.now as Date | undefined);
  const period = utcDayPeriod(now);
  const usedSteps = await getD1BudgetUsed(db, { meter, period });
  return { period, usedSteps };
}
