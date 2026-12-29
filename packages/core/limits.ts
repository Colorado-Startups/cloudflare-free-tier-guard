// SPDX-License-Identifier: Apache-2.0
// Zero-dollar Cloudflare Free Tier constants and fail-closed budget guards.
// Zero node:* imports: compatible with Cloudflare Workers (workerd) and Node >=24.

export interface WorkersAiFreeTierLimits {
  readonly neuronsPerDay: number;
  readonly resetUtc: "00:00";
  readonly quotaExceededStatus: 429;
  readonly costUsd: 0;
}

export interface WorkersFreeTierLimits {
  readonly requestsPerDay: number;
  readonly requestsPerDaySafeCap: number;
  readonly cpuMsPerInvocation: number;
  readonly cronTriggersPerAccountLimit: number;
  readonly cronTriggersPerAccountSafeCap: number;
  readonly workersPerAccountLimit: number;
  readonly workersPerAccountSafeCap: number;
  readonly staticAssetsPerVersionLimit: number;
  readonly staticAssetsPerVersionSafeCap: number;
  readonly resetUtc: "00:00";
  readonly quotaExceededStatus: 429;
  readonly costUsd: 0;
}

export interface D1FreeTierLimits {
  readonly storageGb: number;
  readonly storageGbSafeCap: number;
  readonly accountStorageBytesLimit: number;
  readonly accountStorageBytesSafeCap: number;
  readonly maxDatabaseMbLimit: number;
  readonly maxDatabaseMbSafeCap: number;
  readonly maxDatabaseBytesLimit: number;
  readonly maxDatabaseBytesSafeCap: number;
  readonly databasesPerAccountLimit: number;
  readonly databasesPerAccountSafeCap: number;
  readonly rowsReadPerDay: number;
  readonly rowsReadPerDaySafeCap: number;
  readonly rowsWrittenPerDay: number;
  readonly rowsWrittenPerDaySafeCap: number;
  readonly queriesPerInvocationLimit: number;
  readonly boundParamsPerQueryLimit: number;
  readonly maxRowBytesLimit: number;
  readonly timeTravelDays: number;
  readonly resetUtc: "00:00";
  readonly quotaExceededStatus: 429;
  readonly costUsd: 0;
}

export interface KvFreeTierLimits {
  readonly readsPerDayLimit: number;
  readonly readsPerDaySafeCap: number;
  readonly writesPerDayLimit: number;
  readonly writesPerDaySafeCap: number;
  readonly writesPerSecondPerKeyLimit: number;
  readonly deletesPerDayLimit: number;
  readonly deletesPerDaySafeCap: number;
  readonly listsPerDayLimit: number;
  readonly listsPerDaySafeCap: number;
  readonly storageGbLimit: number;
  readonly storageGbSafeCap: number;
  readonly storageBytesLimit: number;
  readonly storageBytesSafeCap: number;
  readonly maxNamespacesPerAccount: number;
  readonly safeNamespacesCap: number;
  readonly maxKeyBytes: number;
  readonly maxMetadataBytes: number;
  readonly maxValueMib: number;
  readonly maxValueBytes: number;
  readonly resetUtc: "00:00";
  readonly quotaExceededStatus: 429;
  readonly costUsd: 0;
}

export interface WorkflowsFreeTierLimits {
  readonly stepsPerDayLimit: number;
  readonly stepsPerDaySafeCap: number;
  readonly maxStepsPerInstance: number;
  readonly safeStepsPerInstanceCap: number;
  readonly maxPersistedStateMbPerInstance: number;
  readonly safePersistedStateMbPerInstanceCap: number;
  readonly maxPersistedStateBytesPerInstance: number;
  readonly safePersistedStateBytesPerInstanceCap: number;
  readonly maxConcurrentInstancesPerAccount: number;
  readonly safeConcurrentInstancesCap: number;
  readonly maxSubrequestsPerInstance: number;
  readonly safeSubrequestsPerInstanceCap: number;
  readonly completedStateRetentionDays: number;
  readonly cpuMsPerStep: number;
  readonly resetUtc: "00:00";
  readonly quotaExceededStatus: 429;
  readonly costUsd: 0;
}

export interface R2FreeTierLimits {
  readonly storageGbLimit: number;
  readonly storageGbSafeCap: number;
  readonly classAOpsPerMonthLimit: number;
  readonly classAOpsPerMonthSafeCap: number;
  readonly classBOpsPerMonthLimit: number;
}

export interface DurableObjectsFreeTierLimits {
  readonly requestsPerDayLimit: number;
  readonly requestsPerDaySafeCap: number;
  readonly gbSecondsPerDayLimit: number;
  readonly gbSecondsPerDaySafeCap: number;
  readonly sqlRowsReadPerDayLimit: number;
  readonly sqlRowsReadPerDaySafeCap: number;
  readonly sqlRowsWrittenPerDayLimit: number;
  readonly sqlRowsWrittenPerDaySafeCap: number;
  readonly storageGbLimit: number;
  readonly storageGbSafeCap: number;
  readonly storageBytesLimit: number;
  readonly storageBytesSafeCap: number;
  readonly perObjectStorageGbLimit: number;
  readonly perObjectStorageGbSafeCap: number;
  readonly perObjectStorageBytesLimit: number;
  readonly perObjectStorageBytesSafeCap: number;
  readonly maxClassesPerAccount: number;
  readonly safeClassesCap: number;
  readonly alarmWallTimeSecondsMax: number;
  readonly memoryMb: number;
  readonly minAlarmIntervalMs: number;
  readonly resetUtc: "00:00";
  readonly quotaExceededStatus: 429;
  readonly costUsd: 0;
}

export interface ArtifactsFreeTierLimits {
  readonly opsPerDayLimit: number;
  readonly opsPerDaySafeCap: number;
  readonly standardOpWeight: 1;
  readonly contentReadsPerBilledOp: 100;
  readonly tokenOpsPerBilledOp: 5;
  readonly accountStorageMbLimit: number;
  readonly accountStorageMbSafeCap: number;
  readonly accountStorageBytesLimit: number;
  readonly accountStorageBytesSafeCap: number;
  readonly repoStorageMbLimit: number;
  readonly repoStorageMbSafeCap: number;
  readonly repoStorageBytesLimit: number;
  readonly repoStorageBytesSafeCap: number;
  readonly maxPushMib: number;
  readonly maxPushBytes: number;
  readonly maxFileMib: number;
  readonly maxFileBytes: number;
  readonly maxObjectsPerPush: number;
  readonly maxRefUpdatesMib: number;
  readonly maxRefUpdatesBytes: number;
  readonly maxEntriesPerFolder: number;
  readonly maxReposPerAccount: number;
  readonly safeReposCap: number;
  readonly rateLimitRequestsPer10Seconds: number;
  readonly rateLimitWindowSeconds: number;
  readonly namespaceMinLength: number;
  readonly namespaceMaxLength: number;
  readonly repoMinLength: number;
  readonly repoMaxLength: number;
  readonly tokenTtlMinSeconds: number;
  readonly tokenTtlMaxSeconds: number;
  readonly resetUtc: "00:00";
  readonly quotaExceededStatus: 429;
  readonly costUsd: 0;
}

export interface CloudflareFreeTierLimits {
  readonly workersAi: WorkersAiFreeTierLimits;
  readonly workers: WorkersFreeTierLimits;
  readonly d1: D1FreeTierLimits;
  readonly kv: KvFreeTierLimits;
  readonly workflows: WorkflowsFreeTierLimits;
  readonly r2: R2FreeTierLimits;
  readonly durableObjects: DurableObjectsFreeTierLimits;
  readonly artifacts: ArtifactsFreeTierLimits;
}

export interface ResendFreeTierLimits {
  readonly maxContactsLimit: number;
  readonly safeContactCap: number;
  readonly reservationLeaseSeconds: number;
  readonly emailsPerMonthLimit: number;
  readonly emailsPerDayLimit: number;
}

export const CLOUDFLARE_FREE_TIER_LIMITS: CloudflareFreeTierLimits = Object.freeze({
  workersAi: Object.freeze({
    neuronsPerDay: 10_000,
    resetUtc: "00:00",
    quotaExceededStatus: 429,
    costUsd: 0,
  }),
  workers: Object.freeze({
    requestsPerDay: 100_000,
    requestsPerDaySafeCap: 90_000,
    cpuMsPerInvocation: 10,
    cronTriggersPerAccountLimit: 5,
    cronTriggersPerAccountSafeCap: 4,
    workersPerAccountLimit: 100,
    workersPerAccountSafeCap: 90,
    staticAssetsPerVersionLimit: 20_000,
    staticAssetsPerVersionSafeCap: 18_000,
    resetUtc: "00:00",
    quotaExceededStatus: 429,
    costUsd: 0,
  }),
  d1: Object.freeze({
    storageGb: 5,
    storageGbSafeCap: 4.5,
    accountStorageBytesLimit: 5_000_000_000,
    accountStorageBytesSafeCap: 4_500_000_000,
    maxDatabaseMbLimit: 500,
    maxDatabaseMbSafeCap: 450,
    maxDatabaseBytesLimit: 500_000_000,
    maxDatabaseBytesSafeCap: 450_000_000,
    databasesPerAccountLimit: 10,
    databasesPerAccountSafeCap: 9,
    rowsReadPerDay: 5_000_000,
    rowsReadPerDaySafeCap: 4_500_000,
    rowsWrittenPerDay: 100_000,
    rowsWrittenPerDaySafeCap: 90_000,
    queriesPerInvocationLimit: 1_000,
    boundParamsPerQueryLimit: 100,
    maxRowBytesLimit: 2_000_000,
    timeTravelDays: 7,
    resetUtc: "00:00",
    quotaExceededStatus: 429,
    costUsd: 0,
  }),
  kv: Object.freeze({
    readsPerDayLimit: 100_000,
    readsPerDaySafeCap: 90_000,
    writesPerDayLimit: 1_000,
    writesPerDaySafeCap: 900,
    writesPerSecondPerKeyLimit: 1,
    deletesPerDayLimit: 1_000,
    deletesPerDaySafeCap: 900,
    listsPerDayLimit: 1_000,
    listsPerDaySafeCap: 900,
    storageGbLimit: 1,
    storageGbSafeCap: 0.9,
    storageBytesLimit: 1_000_000_000,
    storageBytesSafeCap: 900_000_000,
    maxNamespacesPerAccount: 1_000,
    safeNamespacesCap: 900,
    maxKeyBytes: 512,
    maxMetadataBytes: 1_024,
    maxValueMib: 25,
    maxValueBytes: 26_214_400,
    resetUtc: "00:00",
    quotaExceededStatus: 429,
    costUsd: 0,
  }),
  workflows: Object.freeze({
    stepsPerDayLimit: 3_000,
    stepsPerDaySafeCap: 2_700,
    maxStepsPerInstance: 1_024,
    safeStepsPerInstanceCap: 920,
    maxPersistedStateMbPerInstance: 100,
    safePersistedStateMbPerInstanceCap: 90,
    maxPersistedStateBytesPerInstance: 100_000_000,
    safePersistedStateBytesPerInstanceCap: 90_000_000,
    maxConcurrentInstancesPerAccount: 100,
    safeConcurrentInstancesCap: 90,
    maxSubrequestsPerInstance: 50,
    safeSubrequestsPerInstanceCap: 45,
    completedStateRetentionDays: 3,
    cpuMsPerStep: 10,
    resetUtc: "00:00",
    quotaExceededStatus: 429,
    costUsd: 0,
  }),
  r2: Object.freeze({
    storageGbLimit: 10,
    storageGbSafeCap: 9,
    classAOpsPerMonthLimit: 1_000_000,
    classAOpsPerMonthSafeCap: 100_000,
    classBOpsPerMonthLimit: 10_000_000,
  }),
  durableObjects: Object.freeze({
    requestsPerDayLimit: 100_000,
    requestsPerDaySafeCap: 90_000,
    gbSecondsPerDayLimit: 13_000,
    gbSecondsPerDaySafeCap: 11_700,
    sqlRowsReadPerDayLimit: 5_000_000,
    sqlRowsReadPerDaySafeCap: 4_500_000,
    sqlRowsWrittenPerDayLimit: 100_000,
    sqlRowsWrittenPerDaySafeCap: 90_000,
    storageGbLimit: 5,
    storageGbSafeCap: 4.5,
    storageBytesLimit: 5_000_000_000,
    storageBytesSafeCap: 4_500_000_000,
    perObjectStorageGbLimit: 1,
    perObjectStorageGbSafeCap: 0.9,
    perObjectStorageBytesLimit: 1_000_000_000,
    perObjectStorageBytesSafeCap: 900_000_000,
    maxClassesPerAccount: 100,
    safeClassesCap: 90,
    alarmWallTimeSecondsMax: 900,
    memoryMb: 128,
    minAlarmIntervalMs: 60_000,
    resetUtc: "00:00",
    quotaExceededStatus: 429,
    costUsd: 0,
  }),
  artifacts: Object.freeze({
    opsPerDayLimit: 1_000,
    opsPerDaySafeCap: 900,
    standardOpWeight: 1,
    contentReadsPerBilledOp: 100,
    tokenOpsPerBilledOp: 5,
    accountStorageMbLimit: 100,
    accountStorageMbSafeCap: 90,
    accountStorageBytesLimit: 100_000_000,
    accountStorageBytesSafeCap: 90_000_000,
    repoStorageMbLimit: 32,
    repoStorageMbSafeCap: 28,
    repoStorageBytesLimit: 32_000_000,
    repoStorageBytesSafeCap: 28_000_000,
    maxPushMib: 64,
    maxPushBytes: 67_108_864,
    maxFileMib: 32,
    maxFileBytes: 33_554_432,
    maxObjectsPerPush: 50_000,
    maxRefUpdatesMib: 1,
    maxRefUpdatesBytes: 1_048_576,
    maxEntriesPerFolder: 100_000,
    maxReposPerAccount: 1_000,
    safeReposCap: 900,
    rateLimitRequestsPer10Seconds: 2_000,
    rateLimitWindowSeconds: 10,
    namespaceMinLength: 2,
    namespaceMaxLength: 63,
    repoMinLength: 1,
    repoMaxLength: 255,
    tokenTtlMinSeconds: 60,
    tokenTtlMaxSeconds: 31_536_000,
    resetUtc: "00:00",
    quotaExceededStatus: 429,
    costUsd: 0,
  }),
});

export const RESEND_FREE_TIER_LIMITS: ResendFreeTierLimits = Object.freeze({
  maxContactsLimit: 1_000,
  safeContactCap: 950,
  reservationLeaseSeconds: 60,
  emailsPerMonthLimit: 3_000,
  emailsPerDayLimit: 100,
});

export interface BudgetCheckInput {
  used: number;
  requested: number;
  cap: number;
}

export interface BudgetCheckResult {
  allowed: boolean;
  used: number;
  requested: number;
  projected: number;
  cap: number;
  remaining: number;
  status: 200 | 429;
}

function assertNonNegativeSafeInteger(value: number, label: string): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
}

/**
 * Fail-closed integer budget evaluator for $0 free-tier caps.
 * Throws RangeError on negative, float, NaN, Infinity, or unsafe integer inputs.
 */
export function evaluateFreeTierCap(input: BudgetCheckInput): BudgetCheckResult {
  const { used, requested, cap } = input;
  assertNonNegativeSafeInteger(used, "used");
  assertNonNegativeSafeInteger(requested, "requested");
  assertNonNegativeSafeInteger(cap, "cap");

  const projected = used + requested;
  if (!Number.isSafeInteger(projected)) {
    throw new RangeError("used + requested exceeds Number.MAX_SAFE_INTEGER");
  }

  const allowed = projected <= cap;
  const remaining = used >= cap ? 0 : cap - used;
  return {
    allowed,
    used,
    requested,
    projected,
    cap,
    remaining,
    status: allowed ? 200 : 429,
  };
}

export interface BudgetExceededResponseOptions {
  retryAfterSeconds?: number | undefined;
  message?: string | undefined;
}

/**
 * Creates a hardened HTTP 429 JSON response when a free-tier cap is reached.
 */
export function createBudgetExceededResponse(
  resource: string,
  options: BudgetExceededResponseOptions = {},
): Response {
  const cleanResource = String(resource || "resource").trim() || "resource";
  const retryAfter = options.retryAfterSeconds;
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  if (retryAfter !== undefined) {
    assertNonNegativeSafeInteger(retryAfter, "retryAfterSeconds");
    headers.set("Retry-After", String(retryAfter));
  }
  const message =
    options.message ?? `Free-tier safety cap reached for ${cleanResource}.`;
  return new Response(
    JSON.stringify({
      error: "free_tier_cap_exceeded",
      resource: cleanResource,
      message,
    }),
    {
      status: 429,
      headers,
    },
  );
}

export interface WorkerdCompatibilityReport {
  compatible: boolean;
  missingGlobals: string[];
}

/**
 * Verifies required Web Standard runtime globals without touching node:* APIs.
 */
export function checkWorkerdRuntimeCompatibility(): WorkerdCompatibilityReport {
  const required: ReadonlyArray<[string, unknown]> = [
    ["crypto.subtle", globalThis.crypto?.subtle],
    ["Headers", globalThis.Headers],
    ["Request", globalThis.Request],
    ["Response", globalThis.Response],
    ["URL", globalThis.URL],
  ];
  const missingGlobals: string[] = [];
  for (const [name, ref] of required) {
    if (ref === undefined || ref === null) {
      missingGlobals.push(name);
    }
  }
  return {
    compatible: missingGlobals.length === 0,
    missingGlobals,
  };
}
