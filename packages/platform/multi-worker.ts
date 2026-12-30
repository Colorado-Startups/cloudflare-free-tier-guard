// SPDX-License-Identifier: Apache-2.0
// Multi-worker room budget preset and fail-closed free-tier preflight evaluator
// for web + mcp + Durable Object alarm backup deployments.
// Zero node:* imports: compatible with Cloudflare Workers (workerd) and Node >=24.

import {
  CLOUDFLARE_FREE_TIER_LIMITS,
  createBudgetExceededResponse,
  type BudgetExceededResponseOptions,
} from "../core/limits.js";
import {
  DURABLE_OBJECT_DEFAULT_MEMORY_MB,
  DURABLE_OBJECT_MIN_ALARM_INTERVAL_MS,
  canScheduleAlarm,
  estimateDurableObjectGbSeconds,
  evaluateDurableObjectDailyGuard,
  evaluateDurableObjectStorageGuard,
  type DurableObjectAlarmScheduleResult,
  type DurableObjectDailyGuardResult,
  type DurableObjectStorageGuardResult,
} from "../durable-objects/guard.js";
import { secondsUntilUtcMidnight } from "../workers-ai/neurons.js";
import {
  evaluateD1Guard,
  evaluateKvDailyGuard,
  evaluateWorkersAccountGuard,
  type D1GuardInput,
  type D1GuardResult,
  type KvDailyGuardInput,
  type KvDailyGuardResult,
  type WorkersAccountGuardCaps,
  type WorkersAccountGuardResult,
} from "./guards.js";

const R2_STORAGE_BYTES_LIMIT = CLOUDFLARE_FREE_TIER_LIMITS.r2.storageGbLimit * 1_000_000_000;
const R2_STORAGE_BYTES_SAFE_CAP = CLOUDFLARE_FREE_TIER_LIMITS.r2.storageGbSafeCap * 1_000_000_000;
const R2_CLASS_B_OPS_SAFE_CAP = Math.floor(
  CLOUDFLARE_FREE_TIER_LIMITS.r2.classBOpsPerMonthLimit * 0.9,
);
const DO_ALARM_WALL_TIME_MAX_MS =
  CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.alarmWallTimeSecondsMax * 1_000;

export const MULTI_WORKER_ROOM_ROLES = Object.freeze(["web", "mcp", "backup"] as const);
export type MultiWorkerRoomRole = (typeof MULTI_WORKER_ROOM_ROLES)[number];

export interface MultiWorkerRoomBackupAlarmPreset {
  readonly defaultIntervalMs: number;
  readonly minIntervalMs: number;
  readonly maxWallTimeMs: number;
  readonly activeObjects: number;
}

export interface MultiWorkerRoomBudgetPreset {
  readonly workerCount: number;
  readonly roles: readonly MultiWorkerRoomRole[];
  readonly maxCronTriggers: 0;
  readonly workersPerAccountCap: number;
  readonly staticAssetsPerVersionCap: number;
  readonly workersRequestsPerDayCap: number;
  readonly d1DatabasesPerAccountCap: number;
  readonly d1SingleDatabaseBytesCap: number;
  readonly d1AccountStorageBytesCap: number;
  readonly d1RowsReadPerDayCap: number;
  readonly d1RowsWrittenPerDayCap: number;
  readonly r2StorageBytesCap: number;
  readonly r2ClassAOpsPerMonthCap: number;
  readonly r2ClassBOpsPerMonthCap: number;
  readonly kvReadsPerDayCap: number;
  readonly kvWritesPerDayCap: number;
  readonly kvDeletesPerDayCap: number;
  readonly kvListsPerDayCap: number;
  readonly kvStorageBytesCap: number;
  readonly kvNamespacesCap: number;
  readonly doRequestsPerDayCap: number;
  readonly doGbSecondsPerDayCap: number;
  readonly doSqlRowsReadPerDayCap: number;
  readonly doSqlRowsWrittenPerDayCap: number;
  readonly doStorageBytesCap: number;
  readonly doClassesCap: number;
  readonly backupAlarm: MultiWorkerRoomBackupAlarmPreset;
}

export const MULTI_WORKER_ROOM_BUDGET_PRESET: MultiWorkerRoomBudgetPreset = Object.freeze({
  workerCount: 3,
  roles: MULTI_WORKER_ROOM_ROLES,
  maxCronTriggers: 0,
  workersPerAccountCap: CLOUDFLARE_FREE_TIER_LIMITS.workers.workersPerAccountSafeCap,
  staticAssetsPerVersionCap: CLOUDFLARE_FREE_TIER_LIMITS.workers.staticAssetsPerVersionSafeCap,
  workersRequestsPerDayCap: CLOUDFLARE_FREE_TIER_LIMITS.workers.requestsPerDaySafeCap,
  d1DatabasesPerAccountCap: CLOUDFLARE_FREE_TIER_LIMITS.d1.databasesPerAccountSafeCap,
  d1SingleDatabaseBytesCap: CLOUDFLARE_FREE_TIER_LIMITS.d1.maxDatabaseBytesSafeCap,
  d1AccountStorageBytesCap: CLOUDFLARE_FREE_TIER_LIMITS.d1.accountStorageBytesSafeCap,
  d1RowsReadPerDayCap: CLOUDFLARE_FREE_TIER_LIMITS.d1.rowsReadPerDaySafeCap,
  d1RowsWrittenPerDayCap: CLOUDFLARE_FREE_TIER_LIMITS.d1.rowsWrittenPerDaySafeCap,
  r2StorageBytesCap: R2_STORAGE_BYTES_SAFE_CAP,
  r2ClassAOpsPerMonthCap: CLOUDFLARE_FREE_TIER_LIMITS.r2.classAOpsPerMonthSafeCap,
  r2ClassBOpsPerMonthCap: R2_CLASS_B_OPS_SAFE_CAP,
  kvReadsPerDayCap: CLOUDFLARE_FREE_TIER_LIMITS.kv.readsPerDaySafeCap,
  kvWritesPerDayCap: CLOUDFLARE_FREE_TIER_LIMITS.kv.writesPerDaySafeCap,
  kvDeletesPerDayCap: CLOUDFLARE_FREE_TIER_LIMITS.kv.deletesPerDaySafeCap,
  kvListsPerDayCap: CLOUDFLARE_FREE_TIER_LIMITS.kv.listsPerDaySafeCap,
  kvStorageBytesCap: CLOUDFLARE_FREE_TIER_LIMITS.kv.storageBytesSafeCap,
  kvNamespacesCap: CLOUDFLARE_FREE_TIER_LIMITS.kv.safeNamespacesCap,
  doRequestsPerDayCap: CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.requestsPerDaySafeCap,
  doGbSecondsPerDayCap: CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.gbSecondsPerDaySafeCap,
  doSqlRowsReadPerDayCap: CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.sqlRowsReadPerDaySafeCap,
  doSqlRowsWrittenPerDayCap: CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.sqlRowsWrittenPerDaySafeCap,
  doStorageBytesCap: CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.storageBytesSafeCap,
  doClassesCap: CLOUDFLARE_FREE_TIER_LIMITS.durableObjects.safeClassesCap,
  backupAlarm: Object.freeze({
    defaultIntervalMs: 86_400_000,
    minIntervalMs: DURABLE_OBJECT_MIN_ALARM_INTERVAL_MS,
    maxWallTimeMs: DO_ALARM_WALL_TIME_MAX_MS,
    activeObjects: 1,
  }),
});

export interface MultiWorkerPreflightWorker {
  readonly role?: string | undefined;
  readonly name?: string | undefined;
  readonly triggers?: { readonly crons?: readonly unknown[] | undefined } | undefined;
  readonly cronTriggers?: number | undefined;
  readonly existingCronTriggers?: number | undefined;
  readonly staticAssetFiles?: number | undefined;
  readonly projectedRequestsPerDay?: number | undefined;
  readonly isNew?: boolean | undefined;
}

export interface MultiWorkerR2PreflightCaps {
  readonly storageBytes?: number | undefined;
  readonly classAOpsPerMonth?: number | undefined;
  readonly classBOpsPerMonth?: number | undefined;
}

export interface MultiWorkerR2PreflightInput {
  readonly storedBytes?: number | undefined;
  readonly requestedStorageBytes?: number | undefined;
  readonly usedClassAOpsMonth?: number | undefined;
  readonly requestedClassAOps?: number | undefined;
  readonly usedClassBOpsMonth?: number | undefined;
  readonly requestedClassBOps?: number | undefined;
  readonly caps?: MultiWorkerR2PreflightCaps | undefined;
}

export interface MultiWorkerDoPreflightCaps {
  readonly requestsPerDay?: number | undefined;
  readonly gbSecondsPerDay?: number | undefined;
  readonly sqlRowsReadPerDay?: number | undefined;
  readonly sqlRowsWrittenPerDay?: number | undefined;
  readonly storageBytes?: number | undefined;
  readonly classes?: number | undefined;
}

export interface MultiWorkerDoPreflightInput {
  readonly usedRequests?: number | undefined;
  readonly requestedRequests?: number | undefined;
  readonly usedGbSeconds?: number | undefined;
  readonly requestedGbSeconds?: number | undefined;
  readonly usedSqlRowsRead?: number | undefined;
  readonly requestedSqlRowsRead?: number | undefined;
  readonly usedSqlRowsWritten?: number | undefined;
  readonly requestedSqlRowsWritten?: number | undefined;
  readonly accountStoredBytes?: number | undefined;
  readonly requestedStorageBytes?: number | undefined;
  readonly classCount?: number | undefined;
  readonly requestedClasses?: number | undefined;
  readonly caps?: MultiWorkerDoPreflightCaps | undefined;
}

export interface MultiWorkerBackupAlarmPreflightInput {
  readonly intervalMs: number;
  readonly activeObjects?: number | undefined;
  readonly estimatedDurationMsPerAlarm: number;
  readonly estimatedSqlRowsReadPerAlarm?: number | undefined;
  readonly estimatedSqlRowsWrittenPerAlarm?: number | undefined;
  readonly memoryMb?: number | undefined;
  readonly minIntervalMs?: number | undefined;
  readonly maxWallTimeMs?: number | undefined;
}

export interface MultiWorkerPreflightInput {
  readonly workers: readonly MultiWorkerPreflightWorker[];
  readonly existingWorkersCount?: number | undefined;
  readonly existingAccountCronTriggers?: number | undefined;
  readonly usedWorkersRequestsToday?: number | undefined;
  readonly requireZeroCrons?: boolean | undefined;
  readonly requiredRoles?: readonly string[] | undefined;
  readonly workersCaps?: WorkersAccountGuardCaps | undefined;
  readonly d1?: Omit<D1GuardInput, "now"> | undefined;
  readonly r2?: MultiWorkerR2PreflightInput | undefined;
  readonly kv?: Omit<KvDailyGuardInput, "now"> | undefined;
  readonly durableObjects?: MultiWorkerDoPreflightInput | undefined;
  readonly backupAlarm?: MultiWorkerBackupAlarmPreflightInput | undefined;
  readonly now?: Date | undefined;
}

export type MultiWorkerPreflightDomain =
  | "topology"
  | "workers"
  | "d1"
  | "r2"
  | "kv"
  | "durable_objects"
  | "backup_alarm";

export type MultiWorkerR2BudgetMetric =
  | "storage_bytes"
  | "class_a_ops_per_month"
  | "class_b_ops_per_month";

export interface MultiWorkerR2PreflightRemaining {
  readonly storageBytes: number;
  readonly classAOpsPerMonth: number;
  readonly classBOpsPerMonth: number;
}

export interface MultiWorkerR2PreflightResult {
  readonly allowed: boolean;
  readonly status: 200 | 429;
  readonly breachedMetric: MultiWorkerR2BudgetMetric | null;
  readonly breachedMetrics: readonly MultiWorkerR2BudgetMetric[];
  readonly remaining: MultiWorkerR2PreflightRemaining;
}

export interface MultiWorkerPreflightFinding {
  readonly domain: MultiWorkerPreflightDomain;
  readonly metric: string;
  readonly message: string;
}

export interface MultiWorkerRoomPreflightSummary {
  readonly workerCount: number;
  readonly newWorkers: number;
  readonly roomCronTriggers: number;
  readonly maxStaticAssetFiles: number;
  readonly projectedDailyRequests: number;
}

export interface MultiWorkerRoomPreflightChecks {
  readonly workers: WorkersAccountGuardResult;
  readonly d1: D1GuardResult | null;
  readonly r2: MultiWorkerR2PreflightResult | null;
  readonly kv: KvDailyGuardResult | null;
  readonly durableObjectsDaily: DurableObjectDailyGuardResult | null;
  readonly durableObjectsStorage: DurableObjectStorageGuardResult | null;
  readonly backupAlarm: DurableObjectAlarmScheduleResult | null;
}

export interface MultiWorkerRoomPreflightResult {
  readonly allowed: boolean;
  readonly status: 200 | 429;
  readonly zeroCronCompliant: boolean;
  readonly summary: MultiWorkerRoomPreflightSummary;
  readonly findings: readonly MultiWorkerPreflightFinding[];
  readonly breachedDomains: readonly MultiWorkerPreflightDomain[];
  readonly checks: MultiWorkerRoomPreflightChecks;
  readonly retryAfterSeconds: number;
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

function assertPositiveSafeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive safe integer`);
  }
  return value;
}

function assertNonNegativeFinite(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative finite number`);
  }
  return value;
}

function assertPositiveFinite(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive finite number`);
  }
  return value;
}

function assertBoundedSafeIntegerCap(value: unknown, hardLimit: number, label: string): number {
  const n = assertNonNegativeSafeInteger(value, label);
  if (n > hardLimit) {
    throw new RangeError(`${label} must not exceed Free Tier limit ${hardLimit}`);
  }
  return n;
}

function assertBoundedFiniteCap(value: unknown, hardLimit: number, label: string): number {
  const n = assertNonNegativeFinite(value, label);
  if (n > hardLimit) {
    throw new RangeError(`${label} must not exceed Free Tier limit ${hardLimit}`);
  }
  return n;
}

function assertSafeSum(a: number, b: number, label: string): number {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) {
    throw new RangeError(`${label} exceeds Number.MAX_SAFE_INTEGER`);
  }
  return sum;
}

function assertOptionalNonEmptyString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new RangeError(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function resolveNow(now?: Date): Date {
  const resolved = now ?? new Date();
  if (!(resolved instanceof Date) || !Number.isFinite(resolved.getTime())) {
    throw new RangeError("now must be a valid Date");
  }
  return resolved;
}

function secondsUntilNextUtcMonth(now: Date): number {
  const nextMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  return Math.max(1, Math.ceil((nextMonth - now.getTime()) / 1_000));
}

function remainingBefore(used: number, cap: number): number {
  return used >= cap ? 0 : cap - used;
}

function evaluateR2Preflight(rawR2: unknown): MultiWorkerR2PreflightResult {
  const r2 = assertObjectInput(rawR2, "r2");
  const storedBytes = assertNonNegativeSafeInteger(r2.storedBytes ?? 0, "r2.storedBytes");
  const requestedStorageBytes = assertNonNegativeSafeInteger(
    r2.requestedStorageBytes ?? 0,
    "r2.requestedStorageBytes",
  );
  const usedClassAOpsMonth = assertNonNegativeSafeInteger(
    r2.usedClassAOpsMonth ?? 0,
    "r2.usedClassAOpsMonth",
  );
  const requestedClassAOps = assertNonNegativeSafeInteger(
    r2.requestedClassAOps ?? 0,
    "r2.requestedClassAOps",
  );
  const usedClassBOpsMonth = assertNonNegativeSafeInteger(
    r2.usedClassBOpsMonth ?? 0,
    "r2.usedClassBOpsMonth",
  );
  const requestedClassBOps = assertNonNegativeSafeInteger(
    r2.requestedClassBOps ?? 0,
    "r2.requestedClassBOps",
  );
  if (r2.caps !== undefined) {
    assertObjectInput(r2.caps, "r2.caps");
  }
  const caps = (r2.caps ?? {}) as Record<string, unknown>;
  const storageCap = assertBoundedSafeIntegerCap(
    caps.storageBytes ?? MULTI_WORKER_ROOM_BUDGET_PRESET.r2StorageBytesCap,
    R2_STORAGE_BYTES_LIMIT,
    "r2.caps.storageBytes",
  );
  const classACap = assertBoundedSafeIntegerCap(
    caps.classAOpsPerMonth ?? MULTI_WORKER_ROOM_BUDGET_PRESET.r2ClassAOpsPerMonthCap,
    CLOUDFLARE_FREE_TIER_LIMITS.r2.classAOpsPerMonthLimit,
    "r2.caps.classAOpsPerMonth",
  );
  const classBCap = assertBoundedSafeIntegerCap(
    caps.classBOpsPerMonth ?? MULTI_WORKER_ROOM_BUDGET_PRESET.r2ClassBOpsPerMonthCap,
    CLOUDFLARE_FREE_TIER_LIMITS.r2.classBOpsPerMonthLimit,
    "r2.caps.classBOpsPerMonth",
  );

  const projectedStorage = assertSafeSum(
    storedBytes,
    requestedStorageBytes,
    "r2.storedBytes + r2.requestedStorageBytes",
  );
  const projectedClassA = assertSafeSum(
    usedClassAOpsMonth,
    requestedClassAOps,
    "r2.usedClassAOpsMonth + r2.requestedClassAOps",
  );
  const projectedClassB = assertSafeSum(
    usedClassBOpsMonth,
    requestedClassBOps,
    "r2.usedClassBOpsMonth + r2.requestedClassBOps",
  );

  const breachedMetrics: MultiWorkerR2BudgetMetric[] = [];
  if (projectedStorage > storageCap) breachedMetrics.push("storage_bytes");
  if (projectedClassA > classACap) breachedMetrics.push("class_a_ops_per_month");
  if (projectedClassB > classBCap) breachedMetrics.push("class_b_ops_per_month");

  const allowed = breachedMetrics.length === 0;
  return {
    allowed,
    status: allowed ? 200 : 429,
    breachedMetric: breachedMetrics[0] ?? null,
    breachedMetrics,
    remaining: {
      storageBytes: remainingBefore(storedBytes, storageCap),
      classAOpsPerMonth: remainingBefore(usedClassAOpsMonth, classACap),
      classBOpsPerMonth: remainingBefore(usedClassBOpsMonth, classBCap),
    },
  };
}

/**
 * Evaluates a multi-worker room deployment (`web` + `mcp` + DO-alarm `backup`)
 * against `$0` Cloudflare Free Tier limits before deploy.
 * Validates every input and cap up front so malformed inputs always throw RangeError.
 */
export function evaluateMultiWorkerRoomPreflight(
  input: MultiWorkerPreflightInput,
): MultiWorkerRoomPreflightResult {
  const raw = assertObjectInput(input, "input");
  const now = resolveNow(raw.now as Date | undefined);

  if (!Array.isArray(raw.workers) || raw.workers.length === 0) {
    throw new RangeError("workers must be a non-empty array");
  }

  const requireZeroCrons = raw.requireZeroCrons ?? true;
  if (typeof requireZeroCrons !== "boolean") {
    throw new RangeError("requireZeroCrons must be a boolean");
  }

  let requiredRoles: readonly string[] | undefined;
  if (raw.requiredRoles !== undefined) {
    if (!Array.isArray(raw.requiredRoles)) {
      throw new RangeError("requiredRoles must be an array");
    }
    requiredRoles = raw.requiredRoles.map((role, index) => {
      if (typeof role !== "string" || role.trim().length === 0) {
        throw new RangeError(`requiredRoles[${index}] must be a non-empty string`);
      }
      return role.trim();
    });
  }

  const existingWorkersCount = assertNonNegativeSafeInteger(
    raw.existingWorkersCount ?? 0,
    "existingWorkersCount",
  );
  const existingAccountCronTriggers = assertNonNegativeSafeInteger(
    raw.existingAccountCronTriggers ?? 0,
    "existingAccountCronTriggers",
  );
  const usedWorkersRequestsToday = assertNonNegativeSafeInteger(
    raw.usedWorkersRequestsToday ?? 0,
    "usedWorkersRequestsToday",
  );

  let newWorkers = 0;
  let roomCronTriggers = 0;
  let replacedRoomCronTriggers = 0;
  let maxStaticAssetFiles = 0;
  let projectedDailyRequests = 0;
  const seenNames = new Set<string>();
  const duplicateNameIndexes: number[] = [];
  const presentRoles = new Set<string>();

  for (let i = 0; i < raw.workers.length; i += 1) {
    const worker = assertObjectInput(raw.workers[i], `workers[${i}]`);
    const role = assertOptionalNonEmptyString(worker.role, `workers[${i}].role`);
    const name = assertOptionalNonEmptyString(worker.name, `workers[${i}].name`);

    if (role !== undefined) {
      presentRoles.add(role);
    }
    if (name !== undefined) {
      const normalizedName = name.toLowerCase();
      if (seenNames.has(normalizedName)) {
        duplicateNameIndexes.push(i);
      } else {
        seenNames.add(normalizedName);
      }
    }

    const isNew = worker.isNew ?? true;
    if (typeof isNew !== "boolean") {
      throw new RangeError(`workers[${i}].isNew must be a boolean`);
    }
    if (isNew) {
      newWorkers = assertSafeSum(newWorkers, 1, "newWorkers");
    }

    let triggerCronCount: number | undefined;
    if (worker.triggers !== undefined) {
      const triggers = assertObjectInput(worker.triggers, `workers[${i}].triggers`);
      if (triggers.crons !== undefined) {
        if (!Array.isArray(triggers.crons)) {
          throw new RangeError(`workers[${i}].triggers.crons must be an array`);
        }
        triggerCronCount = triggers.crons.length;
      }
    }
    const explicitCronCount =
      worker.cronTriggers !== undefined
        ? assertNonNegativeSafeInteger(worker.cronTriggers, `workers[${i}].cronTriggers`)
        : undefined;
    if (
      triggerCronCount !== undefined &&
      explicitCronCount !== undefined &&
      triggerCronCount !== explicitCronCount
    ) {
      throw new RangeError(
        `workers[${i}].cronTriggers does not match workers[${i}].triggers.crons.length`,
      );
    }
    const workerCrons = explicitCronCount ?? triggerCronCount ?? 0;
    roomCronTriggers = assertSafeSum(roomCronTriggers, workerCrons, "roomCronTriggers");

    const workerExistingCrons =
      worker.existingCronTriggers !== undefined
        ? assertNonNegativeSafeInteger(
            worker.existingCronTriggers,
            `workers[${i}].existingCronTriggers`,
          )
        : 0;
    replacedRoomCronTriggers = assertSafeSum(
      replacedRoomCronTriggers,
      workerExistingCrons,
      "replacedRoomCronTriggers",
    );

    const staticAssetFiles = assertNonNegativeSafeInteger(
      worker.staticAssetFiles ?? 0,
      `workers[${i}].staticAssetFiles`,
    );
    if (staticAssetFiles > maxStaticAssetFiles) {
      maxStaticAssetFiles = staticAssetFiles;
    }

    const workerRequests = assertNonNegativeSafeInteger(
      worker.projectedRequestsPerDay ?? 0,
      `workers[${i}].projectedRequestsPerDay`,
    );
    projectedDailyRequests = assertSafeSum(
      projectedDailyRequests,
      workerRequests,
      "projectedDailyRequests",
    );
  }

  if (replacedRoomCronTriggers > existingAccountCronTriggers) {
    throw new RangeError(
      "sum of workers[].existingCronTriggers must not exceed existingAccountCronTriggers",
    );
  }
  const retainedAccountCronTriggers = existingAccountCronTriggers - replacedRoomCronTriggers;

  const workersCheck = evaluateWorkersAccountGuard({
    workersCount: existingWorkersCount,
    requestedWorkers: newWorkers,
    cronTriggers: retainedAccountCronTriggers,
    requestedCronTriggers: roomCronTriggers,
    staticAssetFiles: maxStaticAssetFiles,
    requestedStaticAssetFiles: 0,
    usedRequestsToday: usedWorkersRequestsToday,
    requestedRequests: projectedDailyRequests,
    caps: raw.workersCaps as WorkersAccountGuardCaps | undefined,
    now,
  });

  const d1Check =
    raw.d1 !== undefined
      ? evaluateD1Guard({ ...assertObjectInput(raw.d1, "d1"), now } as D1GuardInput)
      : null;

  const r2Check = raw.r2 !== undefined ? evaluateR2Preflight(raw.r2) : null;

  const kvCheck =
    raw.kv !== undefined
      ? evaluateKvDailyGuard({ ...assertObjectInput(raw.kv, "kv"), now } as KvDailyGuardInput)
      : null;

  const doLimits = CLOUDFLARE_FREE_TIER_LIMITS.durableObjects;
  let durableObjectsDaily: DurableObjectDailyGuardResult | null = null;
  let durableObjectsStorage: DurableObjectStorageGuardResult | null = null;
  let doDailyCaps:
    | {
        readonly requestsPerDay: number;
        readonly gbSecondsPerDay: number;
        readonly sqlRowsReadPerDay: number;
        readonly sqlRowsWrittenPerDay: number;
      }
    | undefined;
  let baselineDoRequests = 0;
  let baselineDoGbSeconds = 0;
  let baselineDoRowsRead = 0;
  let baselineDoRowsWritten = 0;
  let recurringDoRequests = 0;
  let recurringDoGbSeconds = 0;
  let recurringDoRowsRead = 0;
  let recurringDoRowsWritten = 0;

  if (raw.durableObjects !== undefined) {
    const doInput = assertObjectInput(raw.durableObjects, "durableObjects");
    const usedRequests = assertNonNegativeSafeInteger(
      doInput.usedRequests ?? 0,
      "durableObjects.usedRequests",
    );
    const requestedRequests = assertNonNegativeSafeInteger(
      doInput.requestedRequests ?? 0,
      "durableObjects.requestedRequests",
    );
    const usedGbSeconds = assertNonNegativeFinite(
      doInput.usedGbSeconds ?? 0,
      "durableObjects.usedGbSeconds",
    );
    const requestedGbSeconds = assertNonNegativeFinite(
      doInput.requestedGbSeconds ?? 0,
      "durableObjects.requestedGbSeconds",
    );
    const usedSqlRowsRead = assertNonNegativeSafeInteger(
      doInput.usedSqlRowsRead ?? 0,
      "durableObjects.usedSqlRowsRead",
    );
    const requestedSqlRowsRead = assertNonNegativeSafeInteger(
      doInput.requestedSqlRowsRead ?? 0,
      "durableObjects.requestedSqlRowsRead",
    );
    const usedSqlRowsWritten = assertNonNegativeSafeInteger(
      doInput.usedSqlRowsWritten ?? 0,
      "durableObjects.usedSqlRowsWritten",
    );
    const requestedSqlRowsWritten = assertNonNegativeSafeInteger(
      doInput.requestedSqlRowsWritten ?? 0,
      "durableObjects.requestedSqlRowsWritten",
    );
    const accountStoredBytes = assertNonNegativeSafeInteger(
      doInput.accountStoredBytes ?? 0,
      "durableObjects.accountStoredBytes",
    );
    const requestedStorageBytes = assertNonNegativeSafeInteger(
      doInput.requestedStorageBytes ?? 0,
      "durableObjects.requestedStorageBytes",
    );
    const classCount = assertNonNegativeSafeInteger(
      doInput.classCount ?? 0,
      "durableObjects.classCount",
    );
    const requestedClasses = assertNonNegativeSafeInteger(
      doInput.requestedClasses ?? 0,
      "durableObjects.requestedClasses",
    );

    if (doInput.caps !== undefined) {
      assertObjectInput(doInput.caps, "durableObjects.caps");
    }
    const doCaps = (doInput.caps ?? {}) as Record<string, unknown>;
    const requestsPerDayCap = assertBoundedSafeIntegerCap(
      doCaps.requestsPerDay ?? doLimits.requestsPerDaySafeCap,
      doLimits.requestsPerDayLimit,
      "durableObjects.caps.requestsPerDay",
    );
    const gbSecondsPerDayCap = assertBoundedFiniteCap(
      doCaps.gbSecondsPerDay ?? doLimits.gbSecondsPerDaySafeCap,
      doLimits.gbSecondsPerDayLimit,
      "durableObjects.caps.gbSecondsPerDay",
    );
    const sqlRowsReadPerDayCap = assertBoundedSafeIntegerCap(
      doCaps.sqlRowsReadPerDay ?? doLimits.sqlRowsReadPerDaySafeCap,
      doLimits.sqlRowsReadPerDayLimit,
      "durableObjects.caps.sqlRowsReadPerDay",
    );
    const sqlRowsWrittenPerDayCap = assertBoundedSafeIntegerCap(
      doCaps.sqlRowsWrittenPerDay ?? doLimits.sqlRowsWrittenPerDaySafeCap,
      doLimits.sqlRowsWrittenPerDayLimit,
      "durableObjects.caps.sqlRowsWrittenPerDay",
    );
    const storageBytesCap = assertBoundedSafeIntegerCap(
      doCaps.storageBytes ?? doLimits.storageBytesSafeCap,
      doLimits.storageBytesLimit,
      "durableObjects.caps.storageBytes",
    );
    const classesCap = assertBoundedSafeIntegerCap(
      doCaps.classes ?? doLimits.safeClassesCap,
      doLimits.maxClassesPerAccount,
      "durableObjects.caps.classes",
    );

    doDailyCaps = {
      requestsPerDay: requestsPerDayCap,
      gbSecondsPerDay: gbSecondsPerDayCap,
      sqlRowsReadPerDay: sqlRowsReadPerDayCap,
      sqlRowsWrittenPerDay: sqlRowsWrittenPerDayCap,
    };

    durableObjectsDaily = evaluateDurableObjectDailyGuard({
      usedRequests,
      requestedRequests,
      usedGbSeconds,
      requestedGbSeconds,
      usedSqlRowsRead,
      requestedSqlRowsRead,
      usedSqlRowsWritten,
      requestedSqlRowsWritten,
      caps: doDailyCaps,
      now,
    });
    durableObjectsStorage = evaluateDurableObjectStorageGuard({
      accountStoredBytes,
      requestedBytes: requestedStorageBytes,
      storageBytesCap,
      classCount,
      requestedClasses,
      classesCap,
      now,
    });

    baselineDoRequests = assertSafeSum(
      usedRequests,
      requestedRequests,
      "durableObjects.usedRequests + durableObjects.requestedRequests",
    );
    const usedGbMilli = Math.ceil(usedGbSeconds * 1_000);
    const requestedGbMilli = Math.ceil(requestedGbSeconds * 1_000);
    if (!Number.isSafeInteger(usedGbMilli) || !Number.isSafeInteger(requestedGbMilli)) {
      throw new RangeError(
        "durableObjects.usedGbSeconds + durableObjects.requestedGbSeconds exceeds Number.MAX_SAFE_INTEGER",
      );
    }
    baselineDoGbSeconds =
      assertSafeSum(
        usedGbMilli,
        requestedGbMilli,
        "durableObjects.usedGbSeconds + durableObjects.requestedGbSeconds",
      ) / 1_000;
    baselineDoRowsRead = assertSafeSum(
      usedSqlRowsRead,
      requestedSqlRowsRead,
      "durableObjects.usedSqlRowsRead + durableObjects.requestedSqlRowsRead",
    );
    baselineDoRowsWritten = assertSafeSum(
      usedSqlRowsWritten,
      requestedSqlRowsWritten,
      "durableObjects.usedSqlRowsWritten + durableObjects.requestedSqlRowsWritten",
    );
    recurringDoRequests = requestedRequests;
    recurringDoGbSeconds = requestedGbMilli / 1_000;
    recurringDoRowsRead = requestedSqlRowsRead;
    recurringDoRowsWritten = requestedSqlRowsWritten;
  }

  let backupAlarmCheck: DurableObjectAlarmScheduleResult | null = null;
  if (raw.backupAlarm !== undefined) {
    const alarmInput = assertObjectInput(raw.backupAlarm, "backupAlarm");
    const intervalMs = assertPositiveSafeInteger(alarmInput.intervalMs, "backupAlarm.intervalMs");
    const activeObjects = assertPositiveSafeInteger(
      alarmInput.activeObjects ?? MULTI_WORKER_ROOM_BUDGET_PRESET.backupAlarm.activeObjects,
      "backupAlarm.activeObjects",
    );
    const estimatedDurationMsPerAlarm = assertNonNegativeFinite(
      alarmInput.estimatedDurationMsPerAlarm,
      "backupAlarm.estimatedDurationMsPerAlarm",
    );
    const estimatedSqlRowsReadPerAlarm = assertNonNegativeSafeInteger(
      alarmInput.estimatedSqlRowsReadPerAlarm ?? 0,
      "backupAlarm.estimatedSqlRowsReadPerAlarm",
    );
    const estimatedSqlRowsWrittenPerAlarm = assertNonNegativeSafeInteger(
      alarmInput.estimatedSqlRowsWrittenPerAlarm ?? 0,
      "backupAlarm.estimatedSqlRowsWrittenPerAlarm",
    );
    const memoryMb = assertPositiveFinite(
      alarmInput.memoryMb ?? DURABLE_OBJECT_DEFAULT_MEMORY_MB,
      "backupAlarm.memoryMb",
    );
    // Cloudflare bills fixed 128 MB Durable Object isolates; never understate compute below 128 MB.
    const effectiveMemoryMb = Math.max(DURABLE_OBJECT_DEFAULT_MEMORY_MB, memoryMb);
    const minIntervalMs = assertPositiveSafeInteger(
      alarmInput.minIntervalMs ?? MULTI_WORKER_ROOM_BUDGET_PRESET.backupAlarm.minIntervalMs,
      "backupAlarm.minIntervalMs",
    );
    const maxWallTimeMs = assertPositiveSafeInteger(
      alarmInput.maxWallTimeMs ?? MULTI_WORKER_ROOM_BUDGET_PRESET.backupAlarm.maxWallTimeMs,
      "backupAlarm.maxWallTimeMs",
    );
    // Validate per-alarm GB-seconds computation stays finite before calling canScheduleAlarm.
    estimateDurableObjectGbSeconds({ durationMs: estimatedDurationMsPerAlarm, memoryMb: effectiveMemoryMb });

    const remainingDayAlarmCheck = canScheduleAlarm({
      intervalMs,
      activeObjects,
      estimatedDurationMsPerAlarm,
      estimatedSqlRowsReadPerAlarm,
      estimatedSqlRowsWrittenPerAlarm,
      memoryMb: effectiveMemoryMb,
      minIntervalMs,
      maxWallTimeMs,
      usedRequests: baselineDoRequests,
      usedGbSeconds: baselineDoGbSeconds,
      usedSqlRowsRead: baselineDoRowsRead,
      usedSqlRowsWritten: baselineDoRowsWritten,
      caps: doDailyCaps,
      now,
    });

    // Also validate a full 24-hour UTC day of recurring alarms so late-day preflights
    // catch schedules that would overrun daily caps on subsequent days.
    const fullDayStartUtc = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0),
    );
    const fullDayAlarmCheck = canScheduleAlarm({
      intervalMs,
      activeObjects,
      estimatedDurationMsPerAlarm,
      estimatedSqlRowsReadPerAlarm,
      estimatedSqlRowsWrittenPerAlarm,
      memoryMb: effectiveMemoryMb,
      minIntervalMs,
      maxWallTimeMs,
      usedRequests: recurringDoRequests,
      usedGbSeconds: recurringDoGbSeconds,
      usedSqlRowsRead: recurringDoRowsRead,
      usedSqlRowsWritten: recurringDoRowsWritten,
      caps: doDailyCaps,
      now: fullDayStartUtc,
    });

    const mergedAlarmBreaches = [
      ...new Set([
        ...remainingDayAlarmCheck.breachedMetrics,
        ...fullDayAlarmCheck.breachedMetrics,
      ]),
    ];
    const alarmAllowed = mergedAlarmBreaches.length === 0;
    backupAlarmCheck = alarmAllowed
      ? remainingDayAlarmCheck
      : {
          ...remainingDayAlarmCheck,
          allowed: false,
          status: 429,
          breachedMetric: mergedAlarmBreaches[0] ?? null,
          breachedMetrics: mergedAlarmBreaches,
          retryAfterSeconds: Math.max(
            remainingDayAlarmCheck.retryAfterSeconds,
            fullDayAlarmCheck.retryAfterSeconds > 0 ? secondsUntilUtcMidnight(now) : 0,
          ),
        };
  }

  const findings: MultiWorkerPreflightFinding[] = [];
  const breachedDomainsSet = new Set<MultiWorkerPreflightDomain>();
  const addFinding = (domain: MultiWorkerPreflightDomain, metric: string, message: string): void => {
    breachedDomainsSet.add(domain);
    findings.push({ domain, metric, message });
  };

  for (const idx of duplicateNameIndexes) {
    addFinding(
      "topology",
      "duplicate_worker_name",
      `Worker entry at index ${idx} duplicates an earlier worker name.`,
    );
  }
  if (requiredRoles !== undefined) {
    for (const role of requiredRoles) {
      if (!presentRoles.has(role)) {
        addFinding("topology", "missing_required_role", "A required worker role is missing.");
      }
    }
  }
  const zeroCronCompliant = roomCronTriggers === 0;
  if (requireZeroCrons && !zeroCronCompliant) {
    addFinding(
      "topology",
      "zero_cron_violation",
      `Deployment declares ${roomCronTriggers} Cron Trigger(s); zero-cron mode requires 0.`,
    );
  }

  for (const metric of workersCheck.breachedMetrics) {
    addFinding("workers", metric, `Workers account cap exceeded for ${metric}.`);
  }
  if (d1Check !== null) {
    for (const metric of d1Check.breachedMetrics) {
      addFinding("d1", metric, `D1 free-tier cap exceeded for ${metric}.`);
    }
  }
  if (r2Check !== null) {
    for (const metric of r2Check.breachedMetrics) {
      addFinding("r2", metric, `R2 free-tier cap exceeded for ${metric}.`);
    }
  }
  if (kvCheck !== null) {
    for (const metric of kvCheck.breachedMetrics) {
      addFinding("kv", metric, `KV free-tier cap exceeded for ${metric}.`);
    }
  }
  if (durableObjectsDaily !== null) {
    for (const metric of durableObjectsDaily.breachedMetrics) {
      addFinding("durable_objects", metric, `Durable Objects daily cap exceeded for ${metric}.`);
    }
  }
  if (durableObjectsStorage !== null) {
    for (const metric of durableObjectsStorage.breachedMetrics) {
      addFinding("durable_objects", metric, `Durable Objects storage cap exceeded for ${metric}.`);
    }
  }
  if (backupAlarmCheck !== null) {
    for (const metric of backupAlarmCheck.breachedMetrics) {
      addFinding("backup_alarm", metric, `Backup DO alarm cap exceeded for ${metric}.`);
    }
  }

  const allowed = findings.length === 0;
  let retryAfterSeconds = 0;
  if (!allowed) {
    const midnight = secondsUntilUtcMidnight(now);
    const hasTopologyBreach = breachedDomainsSet.has("topology");
    if (hasTopologyBreach) retryAfterSeconds = Math.max(retryAfterSeconds, midnight);
    retryAfterSeconds = Math.max(retryAfterSeconds, workersCheck.retryAfterSeconds);
    if (d1Check !== null) retryAfterSeconds = Math.max(retryAfterSeconds, d1Check.retryAfterSeconds);
    if (r2Check !== null && !r2Check.allowed) {
      const hasMonthlyR2Breach =
        r2Check.breachedMetrics.includes("class_a_ops_per_month") ||
        r2Check.breachedMetrics.includes("class_b_ops_per_month");
      retryAfterSeconds = Math.max(
        retryAfterSeconds,
        hasMonthlyR2Breach ? secondsUntilNextUtcMonth(now) : midnight,
      );
    }
    if (kvCheck !== null) retryAfterSeconds = Math.max(retryAfterSeconds, kvCheck.retryAfterSeconds);
    if (durableObjectsDaily !== null) {
      retryAfterSeconds = Math.max(retryAfterSeconds, durableObjectsDaily.retryAfterSeconds);
    }
    if (durableObjectsStorage !== null) {
      retryAfterSeconds = Math.max(retryAfterSeconds, durableObjectsStorage.retryAfterSeconds);
    }
    if (backupAlarmCheck !== null) {
      retryAfterSeconds = Math.max(retryAfterSeconds, backupAlarmCheck.retryAfterSeconds);
    }
  }

  return {
    allowed,
    status: allowed ? 200 : 429,
    zeroCronCompliant,
    summary: {
      workerCount: raw.workers.length,
      newWorkers,
      roomCronTriggers,
      maxStaticAssetFiles,
      projectedDailyRequests,
    },
    findings,
    breachedDomains: [...breachedDomainsSet],
    checks: {
      workers: workersCheck,
      d1: d1Check,
      r2: r2Check,
      kv: kvCheck,
      durableObjectsDaily,
      durableObjectsStorage,
      backupAlarm: backupAlarmCheck,
    },
    retryAfterSeconds,
  };
}

/**
 * Creates a hardened HTTP 429 JSON response from a multi-worker room preflight result.
 */
export function createMultiWorkerPreflightExceededResponse(
  result: MultiWorkerRoomPreflightResult,
  options: BudgetExceededResponseOptions = {},
): Response {
  const firstDomain = result.breachedDomains[0];
  const resource = firstDomain ? `multi_worker_${firstDomain}` : "multi_worker_preflight";
  return createBudgetExceededResponse(resource, {
    ...options,
    retryAfterSeconds: options.retryAfterSeconds ?? result.retryAfterSeconds,
  });
}
