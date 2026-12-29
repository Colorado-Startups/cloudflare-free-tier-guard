// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { CLOUDFLARE_FREE_TIER_LIMITS } from "../../dist/packages/core/index.js";
import {
  ARTIFACTS_FREE_TIER_LIMITS,
  ARTIFACTS_SPEND_COUNTERS_MIGRATION_SQL,
  ARTIFACTS_SPEND_METERS,
  breakdownArtifactsBilledOps,
  calculateArtifactsBilledOps,
  createArtifactsBudgetExceededResponse,
  evaluateArtifactsBudget,
  getArtifactsD1OpsUsed,
  reserveArtifactsD1Ops,
  validateArtifactsIdentifier,
} from "../../dist/packages/artifacts/index.js";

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
    async batch() {
      throw new Error("Unexpected batch() call");
    },
  };
}

test("ARTIFACTS_FREE_TIER_LIMITS and ARTIFACTS_SPEND_METERS are deeply frozen", () => {
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS, CLOUDFLARE_FREE_TIER_LIMITS.artifacts);
  assert.equal(Object.isFrozen(ARTIFACTS_FREE_TIER_LIMITS), true);
  assert.equal(Object.isFrozen(ARTIFACTS_SPEND_METERS), true);
  assert.equal(ARTIFACTS_SPEND_METERS.dailyOps, "artifacts_ops");
  assert.ok(ARTIFACTS_SPEND_COUNTERS_MIGRATION_SQL.includes("CREATE TABLE IF NOT EXISTS spend_counters"));

  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.opsPerDayLimit, 1_000);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.opsPerDaySafeCap, 900);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.standardOpWeight, 1);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.contentReadsPerBilledOp, 100);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.tokenOpsPerBilledOp, 5);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.accountStorageBytesLimit, 100_000_000);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.accountStorageBytesSafeCap, 90_000_000);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.repoStorageBytesLimit, 32_000_000);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.repoStorageBytesSafeCap, 28_000_000);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.maxPushBytes, 67_108_864);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.maxFileBytes, 33_554_432);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.maxObjectsPerPush, 50_000);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.maxRefUpdatesBytes, 1_048_576);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.maxEntriesPerFolder, 100_000);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.maxReposPerAccount, 1_000);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.safeReposCap, 900);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.rateLimitRequestsPer10Seconds, 2_000);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.rateLimitWindowSeconds, 10);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.namespaceMinLength, 2);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.namespaceMaxLength, 63);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.repoMinLength, 1);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.repoMaxLength, 255);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.tokenTtlMinSeconds, 60);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.tokenTtlMaxSeconds, 31_536_000);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.resetUtc, "00:00");
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.quotaExceededStatus, 429);
  assert.equal(ARTIFACTS_FREE_TIER_LIMITS.costUsd, 0);
});

test("calculateArtifactsBilledOps enforces fail-closed 1:1, 100:1, and 5:1 ratios", () => {
  assert.deepEqual(breakdownArtifactsBilledOps({}), {
    billedStandardOps: 0,
    billedContentReadOps: 0,
    billedTokenOps: 0,
    totalBilledOps: 0,
  });
  assert.equal(calculateArtifactsBilledOps({}), 0);

  // 100:1 content reads ceiling
  for (const [reads, expected] of [
    [0, 0],
    [1, 1],
    [99, 1],
    [100, 1],
    [101, 2],
    [200, 2],
    [201, 3],
  ]) {
    assert.equal(calculateArtifactsBilledOps({ contentReads: reads }), expected, `reads=${reads}`);
  }

  // 5:1 token ops ceiling
  for (const [tokens, expected] of [
    [0, 0],
    [1, 1],
    [4, 1],
    [5, 1],
    [6, 2],
    [10, 2],
    [11, 3],
  ]) {
    assert.equal(calculateArtifactsBilledOps({ tokenOps: tokens }), expected, `tokens=${tokens}`);
  }

  // Combined breakdown
  assert.deepEqual(
    breakdownArtifactsBilledOps({ standardOps: 3, contentReads: 101, tokenOps: 6 }),
    {
      billedStandardOps: 3,
      billedContentReadOps: 2,
      billedTokenOps: 2,
      totalBilledOps: 7,
    },
  );
  assert.equal(
    calculateArtifactsBilledOps({ standardOps: 3, contentReads: 101, tokenOps: 6 }),
    7,
  );

  // Exact integer ceiling at Number.MAX_SAFE_INTEGER with zero float drift
  assert.equal(
    calculateArtifactsBilledOps({ contentReads: Number.MAX_SAFE_INTEGER }),
    90_071_992_547_410,
  );
  assert.equal(
    calculateArtifactsBilledOps({ tokenOps: Number.MAX_SAFE_INTEGER }),
    1_801_439_850_948_199,
  );

  // Sum overflow
  assert.throws(
    () => calculateArtifactsBilledOps({ standardOps: Number.MAX_SAFE_INTEGER, contentReads: 1 }),
    RangeError,
  );

  // Malformed inputs
  for (const bad of [
    null,
    undefined,
    [],
    { standardOps: -1 },
    { contentReads: -1 },
    { tokenOps: -1 },
    { standardOps: 1.5 },
    { contentReads: Number.NaN },
    { tokenOps: Number.POSITIVE_INFINITY },
    { standardOps: Number.MAX_SAFE_INTEGER + 1 },
    { contentReads: "10" },
  ]) {
    assert.throws(() => calculateArtifactsBilledOps(bad), RangeError);
  }
});

test("validateArtifactsIdentifier enforces namespace (2-63) and repo (1-255) rules without trimming", () => {
  // Valid namespaces
  for (const ns of ["ab", "default", "prod-1", "a.b_c-9", "A".repeat(63)]) {
    assert.deepEqual(validateArtifactsIdentifier(ns, "namespace"), {
      valid: true,
      kind: "namespace",
      reason: null,
    });
  }

  // Valid repos
  for (const repo of ["a", "1", "repo-1.2_3", "r".repeat(255)]) {
    assert.deepEqual(validateArtifactsIdentifier(repo, "repo"), {
      valid: true,
      kind: "repo",
      reason: null,
    });
  }

  // Invalid cases
  assert.equal(validateArtifactsIdentifier(123, "namespace").reason, "not_string");
  assert.equal(validateArtifactsIdentifier(null, "repo").reason, "not_string");
  assert.equal(validateArtifactsIdentifier("", "namespace").reason, "empty");
  assert.equal(validateArtifactsIdentifier("", "repo").reason, "empty");
  assert.equal(validateArtifactsIdentifier("a", "namespace").reason, "too_short");
  assert.equal(validateArtifactsIdentifier("a".repeat(64), "namespace").reason, "too_long");
  assert.equal(validateArtifactsIdentifier("r".repeat(256), "repo").reason, "too_long");

  for (const badStart of ["-abc", ".abc", "_abc", "..", " abc"]) {
    assert.equal(
      validateArtifactsIdentifier(badStart, "namespace").reason,
      "invalid_start",
      `namespace=${badStart}`,
    );
    assert.equal(
      validateArtifactsIdentifier(badStart, "repo").reason,
      "invalid_start",
      `repo=${badStart}`,
    );
  }

  for (const badChars of ["ab/cd", "ab cd", "ab@cd", "ab\ncd", "ab "]) {
    assert.equal(
      validateArtifactsIdentifier(badChars, "namespace").reason,
      "invalid_characters",
      `namespace=${JSON.stringify(badChars)}`,
    );
    assert.equal(
      validateArtifactsIdentifier(badChars, "repo").reason,
      "invalid_characters",
      `repo=${JSON.stringify(badChars)}`,
    );
  }

  assert.throws(() => validateArtifactsIdentifier("default", "bucket"), RangeError);
});

test("evaluateArtifactsBudget checks all 9 metrics, projections, and enforces Free Tier hard cap ceilings", () => {
  // Exact default safe-cap boundary passes
  const ok = evaluateArtifactsBudget({
    usedOps: 899,
    requestedOps: 1,
    repoBytes: 27_999_000,
    accountBytes: 89_999_000,
    requestedStorageBytes: 1_000,
    pushBytes: 67_108_864,
    fileBytes: 33_554_432,
    objectsInPush: 50_000,
    refUpdatesBytes: 1_048_576,
    folderEntries: 100_000,
    repoCount: 899,
    requestedRepos: 1,
    now: FIXED_NOW,
  });
  assert.deepEqual(ok, {
    allowed: true,
    status: 200,
    breachedMetric: null,
    breachedMetrics: [],
    remaining: {
      opsPerDay: 1,
      accountStorageBytes: 1_000,
      repoStorageBytes: 1_000,
      repos: 1,
    },
    retryAfterSeconds: 0,
  });

  // Single-unit breach for each of the 9 metrics
  const base = { usedOps: 0, repoBytes: 0, accountBytes: 0, now: FIXED_NOW };
  const breachCases = [
    ["ops_per_day", { ...base, usedOps: 900, requestedOps: 1 }],
    ["account_storage_bytes", { ...base, accountBytes: 90_000_000, requestedStorageBytes: 1 }],
    ["repo_storage_bytes", { ...base, repoBytes: 28_000_000, requestedStorageBytes: 1 }],
    ["push_bytes", { ...base, pushBytes: 67_108_865 }],
    ["file_bytes", { ...base, fileBytes: 33_554_433 }],
    ["objects_per_push", { ...base, objectsInPush: 50_001 }],
    ["ref_updates_bytes", { ...base, refUpdatesBytes: 1_048_577 }],
    ["folder_entries", { ...base, folderEntries: 100_001 }],
    ["repo_count", { ...base, repoCount: 900, requestedRepos: 1 }],
  ];
  for (const [metric, input] of breachCases) {
    const res = evaluateArtifactsBudget(input);
    assert.equal(res.allowed, false, metric);
    assert.equal(res.status, 429, metric);
    assert.equal(res.breachedMetric, metric);
    assert.deepEqual(res.breachedMetrics, [metric]);
    assert.equal(res.retryAfterSeconds, 3_600);
  }

  // Multi-breach deterministic ordering
  const multi = evaluateArtifactsBudget({
    usedOps: 950,
    requestedOps: 1,
    repoBytes: 29_000_000,
    accountBytes: 91_000_000,
    pushBytes: 67_108_865,
    fileBytes: 33_554_433,
    objectsInPush: 50_001,
    refUpdatesBytes: 1_048_577,
    folderEntries: 100_001,
    repoCount: 901,
    now: FIXED_NOW,
  });
  assert.deepEqual(multi.breachedMetrics, [
    "ops_per_day",
    "account_storage_bytes",
    "repo_storage_bytes",
    "push_bytes",
    "file_bytes",
    "objects_per_push",
    "ref_updates_bytes",
    "folder_entries",
    "repo_count",
  ]);
  assert.equal(multi.breachedMetric, "ops_per_day");
  assert.equal(multi.remaining.opsPerDay, 0);
  assert.equal(multi.remaining.accountStorageBytes, 0);
  assert.equal(multi.remaining.repoStorageBytes, 0);
  assert.equal(multi.remaining.repos, 0);

  // Custom caps within hard limits succeed
  const customOk = evaluateArtifactsBudget({
    usedOps: 999,
    requestedOps: 1,
    repoBytes: 32_000_000,
    accountBytes: 100_000_000,
    repoCount: 1_000,
    caps: {
      opsPerDay: 1_000,
      accountStorageBytes: 100_000_000,
      repoStorageBytes: 32_000_000,
      maxRepos: 1_000,
    },
  });
  assert.equal(customOk.allowed, true);
  assert.equal(customOk.status, 200);

  // Custom caps above Free Tier / platform hard limits throw RangeError
  for (const badCap of [
    { opsPerDay: 1_001 },
    { accountStorageBytes: 100_000_001 },
    { repoStorageBytes: 32_000_001 },
    { maxPushBytes: 67_108_865 },
    { maxFileBytes: 33_554_433 },
    { maxObjectsPerPush: 50_001 },
    { maxRefUpdatesBytes: 1_048_577 },
    { maxEntriesPerFolder: 100_001 },
    { maxRepos: 1_001 },
  ]) {
    assert.throws(
      () => evaluateArtifactsBudget({ ...base, caps: badCap }),
      RangeError,
      JSON.stringify(badCap),
    );
  }

  // Malformed inputs throw RangeError even when an earlier metric already breaches
  assert.throws(
    () =>
      evaluateArtifactsBudget({
        usedOps: 1_000,
        repoBytes: 0,
        accountBytes: 0,
        folderEntries: -1,
      }),
    RangeError,
  );
  assert.throws(
    () =>
      evaluateArtifactsBudget({
        usedOps: Number.MAX_SAFE_INTEGER,
        requestedOps: 1,
        repoBytes: 0,
        accountBytes: 0,
      }),
    RangeError,
  );
  assert.throws(
    () => evaluateArtifactsBudget({ ...base, now: new Date("invalid") }),
    RangeError,
  );
  assert.throws(() => evaluateArtifactsBudget(null), RangeError);
});

test("createArtifactsBudgetExceededResponse returns hardened 429 JSON with Retry-After", async () => {
  const res = createArtifactsBudgetExceededResponse({
    allowed: false,
    status: 429,
    breachedMetric: "repo_storage_bytes",
    retryAfterSeconds: 3_600,
  });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("Content-Type"), "application/json; charset=utf-8");
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(res.headers.get("Retry-After"), "3600");

  const body = await res.json();
  assert.equal(body.error, "free_tier_cap_exceeded");
  assert.equal(body.resource, "artifacts_repo_storage_bytes");

  const fallback = createArtifactsBudgetExceededResponse(
    { allowed: false, status: 429, breachedMetric: null, retryAfterSeconds: 120 },
    { retryAfterSeconds: 45, message: "Custom message" },
  );
  assert.equal(fallback.headers.get("Retry-After"), "45");
  const fallbackBody = await fallback.json();
  assert.equal(fallbackBody.resource, "artifacts");
  assert.equal(fallbackBody.message, "Custom message");

  assert.throws(
    () =>
      createArtifactsBudgetExceededResponse({
        allowed: false,
        status: 429,
        breachedMetric: "ops_per_day",
        retryAfterSeconds: -1,
      }),
    RangeError,
  );
});

test("reserveArtifactsD1Ops and getArtifactsD1OpsUsed enforce atomic daily ops caps", async () => {
  const db = createMockD1Database();

  const initial = await getArtifactsD1OpsUsed(db, { now: FIXED_NOW });
  assert.deepEqual(initial, { period: "2026-12-28", usedOps: 0 });

  // Zero-op check under cap
  const zeroUnder = await reserveArtifactsD1Ops(db, {
    billedOps: 0,
    dailyOpsCap: 10,
    now: FIXED_NOW,
  });
  assert.deepEqual(zeroUnder, {
    allowed: true,
    status: 200,
    breachedMetric: null,
    period: "2026-12-28",
    billedOps: 0,
    retryAfterSeconds: 0,
  });

  // Ratio-based reservation: 2 + ceil(101/100)=2 + ceil(6/5)=2 -> 6 billed ops
  const first = await reserveArtifactsD1Ops(db, {
    standardOps: 2,
    contentReads: 101,
    tokenOps: 6,
    dailyOpsCap: 10,
    now: FIXED_NOW,
  });
  assert.deepEqual(first, {
    allowed: true,
    status: 200,
    breachedMetric: null,
    period: "2026-12-28",
    billedOps: 6,
    retryAfterSeconds: 0,
  });

  assert.deepEqual(await getArtifactsD1OpsUsed(db, { now: FIXED_NOW }), {
    period: "2026-12-28",
    usedOps: 6,
  });

  // Explicit billedOps hits exact cap (6 + 4 = 10)
  const exact = await reserveArtifactsD1Ops(db, {
    billedOps: 4,
    dailyOpsCap: 10,
    now: FIXED_NOW,
  });
  assert.equal(exact.allowed, true);
  assert.equal(exact.status, 200);
  assert.equal(exact.billedOps, 4);

  // Zero-op check at cap succeeds; over cap denies
  assert.equal(
    (await reserveArtifactsD1Ops(db, { billedOps: 0, dailyOpsCap: 10, now: FIXED_NOW })).allowed,
    true,
  );
  assert.equal(
    (await reserveArtifactsD1Ops(db, { billedOps: 0, dailyOpsCap: 9, now: FIXED_NOW })).allowed,
    false,
  );

  // Breach fails closed without incrementing
  const denied = await reserveArtifactsD1Ops(db, {
    standardOps: 1,
    dailyOpsCap: 10,
    now: FIXED_NOW,
  });
  assert.deepEqual(denied, {
    allowed: false,
    status: 429,
    breachedMetric: "ops_per_day",
    period: "2026-12-28",
    billedOps: 1,
    retryAfterSeconds: 3_600,
  });
  assert.equal((await getArtifactsD1OpsUsed(db, { now: FIXED_NOW })).usedOps, 10);

  // Validation errors
  await assert.rejects(
    () => reserveArtifactsD1Ops(db, { billedOps: 1, standardOps: 1, now: FIXED_NOW }),
    RangeError,
  );
  await assert.rejects(
    () => reserveArtifactsD1Ops(db, { billedOps: 1, dailyOpsCap: 1_001, now: FIXED_NOW }),
    RangeError,
  );
  await assert.rejects(
    () => reserveArtifactsD1Ops(db, { billedOps: 1, meter: "  ", now: FIXED_NOW }),
    RangeError,
  );
  await assert.rejects(
    () => reserveArtifactsD1Ops(db, { billedOps: 1, meter: " artifacts_ops", now: FIXED_NOW }),
    RangeError,
  );
  await assert.rejects(
    () => reserveArtifactsD1Ops(db, { billedOps: 1, now: new Date("invalid") }),
    RangeError,
  );
  await assert.rejects(() => getArtifactsD1OpsUsed(db, { meter: "" }), RangeError);
});
