// SPDX-License-Identifier: Apache-2.0
// Zero-dependency fail-closed free-tier budget and naming guards for Cloudflare Artifacts.
// Source limits: developers.cloudflare.com/artifacts/platform/{limits,pricing}/ and api/errors/ (verified 2026-12-28).
// Zero node:* imports: compatible with Cloudflare Workers (workerd) and Node >=24.

import {
  CLOUDFLARE_FREE_TIER_LIMITS,
  createBudgetExceededResponse,
  type ArtifactsFreeTierLimits,
  type BudgetExceededResponseOptions,
} from "../core/limits.js";
import {
  SPEND_COUNTERS_MIGRATION_SQL,
  getD1BudgetUsed,
  reserveD1Budget,
  type D1DatabaseLike,
} from "../workers-ai/d1-budget.js";
import { secondsUntilUtcMidnight, utcDayPeriod } from "../workers-ai/neurons.js";

export const ARTIFACTS_FREE_TIER_LIMITS: ArtifactsFreeTierLimits =
  CLOUDFLARE_FREE_TIER_LIMITS.artifacts;

export const ARTIFACTS_SPEND_COUNTERS_MIGRATION_SQL = SPEND_COUNTERS_MIGRATION_SQL;

export const ARTIFACTS_SPEND_METERS = Object.freeze({
  dailyOps: "artifacts_ops",
});

const START_CHAR_RE = /^[a-zA-Z0-9]/;
const IDENTIFIER_CHARS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export type ArtifactsIdentifierKind = "namespace" | "repo";

export type ArtifactsIdentifierInvalidReason =
  | "not_string"
  | "empty"
  | "too_short"
  | "too_long"
  | "invalid_start"
  | "invalid_characters";

export interface ArtifactsIdentifierValidationResult {
  readonly valid: boolean;
  readonly kind: ArtifactsIdentifierKind;
  readonly reason: ArtifactsIdentifierInvalidReason | null;
}

export interface ArtifactsOpsInput {
  readonly standardOps?: number | undefined;
  readonly contentReads?: number | undefined;
  readonly tokenOps?: number | undefined;
}

export interface ArtifactsBilledOpsBreakdown {
  readonly billedStandardOps: number;
  readonly billedContentReadOps: number;
  readonly billedTokenOps: number;
  readonly totalBilledOps: number;
}

export type ArtifactsBudgetMetric =
  | "ops_per_day"
  | "account_storage_bytes"
  | "repo_storage_bytes"
  | "push_bytes"
  | "file_bytes"
  | "objects_per_push"
  | "ref_updates_bytes"
  | "folder_entries"
  | "repo_count";

export interface ArtifactsBudgetCaps {
  readonly opsPerDay?: number | undefined;
  readonly accountStorageBytes?: number | undefined;
  readonly repoStorageBytes?: number | undefined;
  readonly maxPushBytes?: number | undefined;
  readonly maxFileBytes?: number | undefined;
  readonly maxObjectsPerPush?: number | undefined;
  readonly maxRefUpdatesBytes?: number | undefined;
  readonly maxEntriesPerFolder?: number | undefined;
  readonly maxRepos?: number | undefined;
}

export interface ArtifactsBudgetInput {
  readonly usedOps: number;
  readonly requestedOps?: number | undefined;
  readonly repoBytes: number;
  readonly accountBytes: number;
  readonly requestedStorageBytes?: number | undefined;
  readonly pushBytes?: number | undefined;
  readonly fileBytes?: number | undefined;
  readonly objectsInPush?: number | undefined;
  readonly refUpdatesBytes?: number | undefined;
  readonly folderEntries?: number | undefined;
  readonly repoCount?: number | undefined;
  readonly requestedRepos?: number | undefined;
  readonly caps?: ArtifactsBudgetCaps | undefined;
  readonly now?: Date | undefined;
}

export interface ArtifactsBudgetRemaining {
  readonly opsPerDay: number;
  readonly accountStorageBytes: number;
  readonly repoStorageBytes: number;
  readonly repos: number | null;
}

export interface ArtifactsBudgetDecision {
  readonly allowed: boolean;
  readonly status: 200 | 429;
  readonly breachedMetric: ArtifactsBudgetMetric | null;
  readonly retryAfterSeconds: number;
}

export interface ArtifactsBudgetResult extends ArtifactsBudgetDecision {
  readonly breachedMetrics: readonly ArtifactsBudgetMetric[];
  readonly remaining: ArtifactsBudgetRemaining;
}

export interface ArtifactsD1OpsReservationInput extends ArtifactsOpsInput {
  readonly billedOps?: number | undefined;
  readonly dailyOpsCap?: number | undefined;
  readonly meter?: string | undefined;
  readonly now?: Date | undefined;
}

export interface ArtifactsD1OpsReservationResult extends ArtifactsBudgetDecision {
  readonly period: string;
  readonly billedOps: number;
}

export interface ArtifactsD1OpsUsageOptions {
  readonly meter?: string | undefined;
  readonly now?: Date | undefined;
}

export interface ArtifactsD1OpsUsage {
  readonly period: string;
  readonly usedOps: number;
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

/**
 * Exact integer ceiling division across [0, Number.MAX_SAFE_INTEGER] with zero float drift.
 */
function ceilDivSafeInteger(numerator: number, divisor: number): number {
  if (numerator === 0) return 0;
  const remainder = numerator % divisor;
  const quotient = (numerator - remainder) / divisor;
  return remainder === 0 ? quotient : quotient + 1;
}

function resolveNow(now?: Date): Date {
  const resolved = now ?? new Date();
  if (!(resolved instanceof Date) || !Number.isFinite(resolved.getTime())) {
    throw new RangeError("now must be a valid Date");
  }
  return resolved;
}

function resolveMeter(meter: unknown): string {
  if (meter === undefined) {
    return ARTIFACTS_SPEND_METERS.dailyOps;
  }
  if (typeof meter !== "string" || meter.length === 0 || meter.trim() !== meter) {
    throw new RangeError("meter must be a non-empty string without leading or trailing whitespace");
  }
  return meter;
}

/**
 * Computes fail-closed per-category billed Cloudflare Artifacts operations.
 * Standard ops (creates, pushes, pulls/clones/fetches, forks, deletes) are 1:1.
 * Content reads (files, trees, commits, logs) are 100:1 rounded up.
 * Token operations (create/revoke) are 5:1 rounded up.
 */
export function breakdownArtifactsBilledOps(
  input: ArtifactsOpsInput,
): ArtifactsBilledOpsBreakdown {
  const raw = assertObjectInput(input, "input");
  const standardOps = assertNonNegativeSafeInteger(raw.standardOps ?? 0, "standardOps");
  const contentReads = assertNonNegativeSafeInteger(raw.contentReads ?? 0, "contentReads");
  const tokenOps = assertNonNegativeSafeInteger(raw.tokenOps ?? 0, "tokenOps");

  const billedStandardOps = standardOps;
  const billedContentReadOps = ceilDivSafeInteger(
    contentReads,
    ARTIFACTS_FREE_TIER_LIMITS.contentReadsPerBilledOp,
  );
  const billedTokenOps = ceilDivSafeInteger(
    tokenOps,
    ARTIFACTS_FREE_TIER_LIMITS.tokenOpsPerBilledOp,
  );
  const totalBilledOps = assertSafeSum(
    assertSafeSum(billedStandardOps, billedContentReadOps, "billedOps"),
    billedTokenOps,
    "billedOps",
  );

  return {
    billedStandardOps,
    billedContentReadOps,
    billedTokenOps,
    totalBilledOps,
  };
}

/**
 * Returns total fail-closed billed Cloudflare Artifacts operations across
 * standard ops (1:1), content reads (100:1 ceil), and token ops (5:1 ceil).
 */
export function calculateArtifactsBilledOps(input: ArtifactsOpsInput): number {
  return breakdownArtifactsBilledOps(input).totalBilledOps;
}

/**
 * Validates a Cloudflare Artifacts namespace or repository name without trimming.
 * Namespaces require 2-63 characters; repositories allow 1-255 characters.
 * Both must start with [a-zA-Z0-9] and contain only [a-zA-Z0-9._-].
 */
export function validateArtifactsIdentifier(
  name: unknown,
  kind: ArtifactsIdentifierKind,
): ArtifactsIdentifierValidationResult {
  if (kind !== "namespace" && kind !== "repo") {
    throw new RangeError('kind must be "namespace" or "repo"');
  }
  if (typeof name !== "string") {
    return { valid: false, kind, reason: "not_string" };
  }
  if (name.length === 0) {
    return { valid: false, kind, reason: "empty" };
  }

  const minLength =
    kind === "namespace"
      ? ARTIFACTS_FREE_TIER_LIMITS.namespaceMinLength
      : ARTIFACTS_FREE_TIER_LIMITS.repoMinLength;
  const maxLength =
    kind === "namespace"
      ? ARTIFACTS_FREE_TIER_LIMITS.namespaceMaxLength
      : ARTIFACTS_FREE_TIER_LIMITS.repoMaxLength;

  if (name.length < minLength) {
    return { valid: false, kind, reason: "too_short" };
  }
  if (name.length > maxLength) {
    return { valid: false, kind, reason: "too_long" };
  }
  if (!START_CHAR_RE.test(name)) {
    return { valid: false, kind, reason: "invalid_start" };
  }
  if (!IDENTIFIER_CHARS_RE.test(name)) {
    return { valid: false, kind, reason: "invalid_characters" };
  }
  return { valid: true, kind, reason: null };
}

/**
 * Fail-closed evaluator for Cloudflare Artifacts Workers Free limits and safe caps.
 * Validates every input and provided cap before evaluating so malformed inputs always throw RangeError.
 * Rejects any caller-supplied cap that exceeds Cloudflare Free Tier or platform hard limits.
 */
export function evaluateArtifactsBudget(input: ArtifactsBudgetInput): ArtifactsBudgetResult {
  const raw = assertObjectInput(input, "input");

  const usedOps = assertNonNegativeSafeInteger(raw.usedOps, "usedOps");
  const requestedOps = assertNonNegativeSafeInteger(raw.requestedOps ?? 0, "requestedOps");
  const repoBytes = assertNonNegativeSafeInteger(raw.repoBytes, "repoBytes");
  const accountBytes = assertNonNegativeSafeInteger(raw.accountBytes, "accountBytes");
  const requestedStorageBytes = assertNonNegativeSafeInteger(
    raw.requestedStorageBytes ?? 0,
    "requestedStorageBytes",
  );

  const pushBytes =
    raw.pushBytes !== undefined ? assertNonNegativeSafeInteger(raw.pushBytes, "pushBytes") : null;
  const fileBytes =
    raw.fileBytes !== undefined ? assertNonNegativeSafeInteger(raw.fileBytes, "fileBytes") : null;
  const objectsInPush =
    raw.objectsInPush !== undefined
      ? assertNonNegativeSafeInteger(raw.objectsInPush, "objectsInPush")
      : null;
  const refUpdatesBytes =
    raw.refUpdatesBytes !== undefined
      ? assertNonNegativeSafeInteger(raw.refUpdatesBytes, "refUpdatesBytes")
      : null;
  const folderEntries =
    raw.folderEntries !== undefined
      ? assertNonNegativeSafeInteger(raw.folderEntries, "folderEntries")
      : null;

  const hasRepoCountCheck = raw.repoCount !== undefined || raw.requestedRepos !== undefined;
  const repoCount = hasRepoCountCheck
    ? assertNonNegativeSafeInteger(raw.repoCount ?? 0, "repoCount")
    : null;
  const requestedRepos = hasRepoCountCheck
    ? assertNonNegativeSafeInteger(raw.requestedRepos ?? 0, "requestedRepos")
    : null;

  if (raw.caps !== undefined) {
    assertObjectInput(raw.caps, "caps");
  }
  const rawCaps = (raw.caps ?? {}) as Record<string, unknown>;

  const opsCap = assertBoundedCap(
    rawCaps.opsPerDay ?? ARTIFACTS_FREE_TIER_LIMITS.opsPerDaySafeCap,
    ARTIFACTS_FREE_TIER_LIMITS.opsPerDayLimit,
    "caps.opsPerDay",
  );
  const accountCap = assertBoundedCap(
    rawCaps.accountStorageBytes ?? ARTIFACTS_FREE_TIER_LIMITS.accountStorageBytesSafeCap,
    ARTIFACTS_FREE_TIER_LIMITS.accountStorageBytesLimit,
    "caps.accountStorageBytes",
  );
  const repoCap = assertBoundedCap(
    rawCaps.repoStorageBytes ?? ARTIFACTS_FREE_TIER_LIMITS.repoStorageBytesSafeCap,
    ARTIFACTS_FREE_TIER_LIMITS.repoStorageBytesLimit,
    "caps.repoStorageBytes",
  );
  const maxPushCap = assertBoundedCap(
    rawCaps.maxPushBytes ?? ARTIFACTS_FREE_TIER_LIMITS.maxPushBytes,
    ARTIFACTS_FREE_TIER_LIMITS.maxPushBytes,
    "caps.maxPushBytes",
  );
  const maxFileCap = assertBoundedCap(
    rawCaps.maxFileBytes ?? ARTIFACTS_FREE_TIER_LIMITS.maxFileBytes,
    ARTIFACTS_FREE_TIER_LIMITS.maxFileBytes,
    "caps.maxFileBytes",
  );
  const maxObjectsCap = assertBoundedCap(
    rawCaps.maxObjectsPerPush ?? ARTIFACTS_FREE_TIER_LIMITS.maxObjectsPerPush,
    ARTIFACTS_FREE_TIER_LIMITS.maxObjectsPerPush,
    "caps.maxObjectsPerPush",
  );
  const maxRefUpdatesCap = assertBoundedCap(
    rawCaps.maxRefUpdatesBytes ?? ARTIFACTS_FREE_TIER_LIMITS.maxRefUpdatesBytes,
    ARTIFACTS_FREE_TIER_LIMITS.maxRefUpdatesBytes,
    "caps.maxRefUpdatesBytes",
  );
  const maxFolderEntriesCap = assertBoundedCap(
    rawCaps.maxEntriesPerFolder ?? ARTIFACTS_FREE_TIER_LIMITS.maxEntriesPerFolder,
    ARTIFACTS_FREE_TIER_LIMITS.maxEntriesPerFolder,
    "caps.maxEntriesPerFolder",
  );
  const maxReposCap = assertBoundedCap(
    rawCaps.maxRepos ?? ARTIFACTS_FREE_TIER_LIMITS.safeReposCap,
    ARTIFACTS_FREE_TIER_LIMITS.maxReposPerAccount,
    "caps.maxRepos",
  );

  const now = resolveNow(raw.now as Date | undefined);

  const projectedOps = assertSafeSum(usedOps, requestedOps, "usedOps + requestedOps");
  const projectedAccountBytes = assertSafeSum(
    accountBytes,
    requestedStorageBytes,
    "accountBytes + requestedStorageBytes",
  );
  const projectedRepoBytes = assertSafeSum(
    repoBytes,
    requestedStorageBytes,
    "repoBytes + requestedStorageBytes",
  );
  const projectedRepos =
    repoCount !== null && requestedRepos !== null
      ? assertSafeSum(repoCount, requestedRepos, "repoCount + requestedRepos")
      : null;

  const breachedMetrics: ArtifactsBudgetMetric[] = [];
  if (projectedOps > opsCap) breachedMetrics.push("ops_per_day");
  if (projectedAccountBytes > accountCap) breachedMetrics.push("account_storage_bytes");
  if (projectedRepoBytes > repoCap) breachedMetrics.push("repo_storage_bytes");
  if (pushBytes !== null && pushBytes > maxPushCap) breachedMetrics.push("push_bytes");
  if (fileBytes !== null && fileBytes > maxFileCap) breachedMetrics.push("file_bytes");
  if (objectsInPush !== null && objectsInPush > maxObjectsCap) {
    breachedMetrics.push("objects_per_push");
  }
  if (refUpdatesBytes !== null && refUpdatesBytes > maxRefUpdatesCap) {
    breachedMetrics.push("ref_updates_bytes");
  }
  if (folderEntries !== null && folderEntries > maxFolderEntriesCap) {
    breachedMetrics.push("folder_entries");
  }
  if (projectedRepos !== null && projectedRepos > maxReposCap) breachedMetrics.push("repo_count");

  const allowed = breachedMetrics.length === 0;
  return {
    allowed,
    status: allowed ? 200 : 429,
    breachedMetric: breachedMetrics[0] ?? null,
    breachedMetrics,
    remaining: {
      opsPerDay: usedOps >= opsCap ? 0 : opsCap - usedOps,
      accountStorageBytes: accountBytes >= accountCap ? 0 : accountCap - accountBytes,
      repoStorageBytes: repoBytes >= repoCap ? 0 : repoCap - repoBytes,
      repos:
        repoCount !== null ? (repoCount >= maxReposCap ? 0 : maxReposCap - repoCount) : null,
    },
    retryAfterSeconds: allowed ? 0 : secondsUntilUtcMidnight(now),
  };
}

/**
 * Creates a hardened HTTP 429 JSON response from any Cloudflare Artifacts guard decision.
 */
export function createArtifactsBudgetExceededResponse(
  decision: ArtifactsBudgetDecision,
  options: BudgetExceededResponseOptions = {},
): Response {
  const resource = decision.breachedMetric
    ? `artifacts_${decision.breachedMetric}`
    : "artifacts";
  const retryAfter = options.retryAfterSeconds ?? decision.retryAfterSeconds;
  return createBudgetExceededResponse(resource, {
    ...options,
    retryAfterSeconds: retryAfter,
  });
}

/**
 * Atomically reserves daily billed Cloudflare Artifacts operations in D1 `spend_counters`.
 * Reuses `reserveD1Budget` from `../workers-ai/d1-budget.js` when `billedOps > 0`, and checks
 * `getD1BudgetUsed` when `billedOps === 0` so zero-op checks behave consistently.
 */
export async function reserveArtifactsD1Ops(
  db: D1DatabaseLike,
  input: ArtifactsD1OpsReservationInput,
): Promise<ArtifactsD1OpsReservationResult> {
  const raw = assertObjectInput(input, "input");
  const hasBilledOps = raw.billedOps !== undefined;
  const hasComponents =
    raw.standardOps !== undefined ||
    raw.contentReads !== undefined ||
    raw.tokenOps !== undefined;

  if (hasBilledOps && hasComponents) {
    throw new RangeError(
      "Provide either billedOps or standardOps/contentReads/tokenOps, not both",
    );
  }

  const billedOps = hasBilledOps
    ? assertNonNegativeSafeInteger(raw.billedOps, "billedOps")
    : calculateArtifactsBilledOps({
        standardOps: raw.standardOps as number | undefined,
        contentReads: raw.contentReads as number | undefined,
        tokenOps: raw.tokenOps as number | undefined,
      });

  const dailyOpsCap = assertBoundedCap(
    raw.dailyOpsCap ?? ARTIFACTS_FREE_TIER_LIMITS.opsPerDaySafeCap,
    ARTIFACTS_FREE_TIER_LIMITS.opsPerDayLimit,
    "dailyOpsCap",
  );
  const meter = resolveMeter(raw.meter);
  const now = resolveNow(raw.now as Date | undefined);
  const period = utcDayPeriod(now);

  const allowed =
    billedOps === 0
      ? (await getD1BudgetUsed(db, { meter, period })) <= dailyOpsCap
      : await reserveD1Budget(db, {
          meter,
          period,
          amount: billedOps,
          limit: dailyOpsCap,
        });

  return {
    allowed,
    status: allowed ? 200 : 429,
    breachedMetric: allowed ? null : "ops_per_day",
    period,
    billedOps,
    retryAfterSeconds: allowed ? 0 : secondsUntilUtcMidnight(now),
  };
}

/**
 * Reads today's billed Cloudflare Artifacts operations from D1 `spend_counters`.
 */
export async function getArtifactsD1OpsUsed(
  db: D1DatabaseLike,
  options: ArtifactsD1OpsUsageOptions = {},
): Promise<ArtifactsD1OpsUsage> {
  const raw = assertObjectInput(options, "options");
  const meter = resolveMeter(raw.meter);
  const now = resolveNow(raw.now as Date | undefined);
  const period = utcDayPeriod(now);
  const usedOps = await getD1BudgetUsed(db, { meter, period });
  return { period, usedOps };
}
