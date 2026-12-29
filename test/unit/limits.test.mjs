// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  CLOUDFLARE_FREE_TIER_LIMITS,
  RESEND_FREE_TIER_LIMITS,
  checkWorkerdRuntimeCompatibility,
  createBudgetExceededResponse,
  evaluateFreeTierCap,
} from "../../dist/packages/core/index.js";

function listFiles(dir, ext, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      listFiles(full, ext, out);
    } else if (entry.isFile() && full.endsWith(ext)) {
      out.push(full);
    }
  }
  return out;
}

test("CLOUDFLARE_FREE_TIER_LIMITS and RESEND_FREE_TIER_LIMITS are deeply frozen", () => {
  assert.equal(Object.isFrozen(CLOUDFLARE_FREE_TIER_LIMITS), true);
  assert.equal(Object.isFrozen(CLOUDFLARE_FREE_TIER_LIMITS.workersAi), true);
  assert.equal(Object.isFrozen(CLOUDFLARE_FREE_TIER_LIMITS.workers), true);
  assert.equal(Object.isFrozen(CLOUDFLARE_FREE_TIER_LIMITS.d1), true);
  assert.equal(Object.isFrozen(CLOUDFLARE_FREE_TIER_LIMITS.r2), true);
  assert.equal(Object.isFrozen(CLOUDFLARE_FREE_TIER_LIMITS.durableObjects), true);
  assert.equal(Object.isFrozen(CLOUDFLARE_FREE_TIER_LIMITS.artifacts), true);
  assert.equal(Object.isFrozen(RESEND_FREE_TIER_LIMITS), true);

  assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.workersAi.neuronsPerDay, 10_000);
  assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.workersAi.resetUtc, "00:00");
  assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.workersAi.quotaExceededStatus, 429);
  assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.workersAi.costUsd, 0);
  assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.r2.storageGbSafeCap, 9);
  assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.r2.classAOpsPerMonthSafeCap, 100_000);
  assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.artifacts.opsPerDayLimit, 1_000);
  assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.artifacts.opsPerDaySafeCap, 900);
  assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.artifacts.accountStorageBytesLimit, 100_000_000);
  assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.artifacts.accountStorageBytesSafeCap, 90_000_000);
  assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.artifacts.repoStorageBytesLimit, 32_000_000);
  assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.artifacts.repoStorageBytesSafeCap, 28_000_000);
  assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.artifacts.maxPushBytes, 67_108_864);
  assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.artifacts.maxFileBytes, 33_554_432);
  assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.artifacts.maxObjectsPerPush, 50_000);
  assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.artifacts.maxReposPerAccount, 1_000);
  assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.artifacts.safeReposCap, 900);
  assert.equal(RESEND_FREE_TIER_LIMITS.maxContactsLimit, 1_000);
  assert.equal(RESEND_FREE_TIER_LIMITS.safeContactCap, 950);
  assert.equal(RESEND_FREE_TIER_LIMITS.reservationLeaseSeconds, 60);

  assert.throws(() => {
    CLOUDFLARE_FREE_TIER_LIMITS.workersAi.neuronsPerDay = 99_999;
  }, TypeError);
  assert.throws(() => {
    CLOUDFLARE_FREE_TIER_LIMITS.artifacts.opsPerDayLimit = 99_999;
  }, TypeError);
});

test("evaluateFreeTierCap enforces exact boundaries and fails closed on invalid numbers", () => {
  const exact = evaluateFreeTierCap({ used: 9_900, requested: 100, cap: 10_000 });
  assert.deepEqual(exact, {
    allowed: true,
    used: 9_900,
    requested: 100,
    projected: 10_000,
    cap: 10_000,
    remaining: 100,
    status: 200,
  });

  const over = evaluateFreeTierCap({ used: 9_900, requested: 101, cap: 10_000 });
  assert.deepEqual(over, {
    allowed: false,
    used: 9_900,
    requested: 101,
    projected: 10_001,
    cap: 10_000,
    remaining: 100,
    status: 429,
  });

  const alreadyOver = evaluateFreeTierCap({ used: 10_005, requested: 0, cap: 10_000 });
  assert.equal(alreadyOver.allowed, false);
  assert.equal(alreadyOver.remaining, 0);
  assert.equal(alreadyOver.status, 429);

  for (const bad of [
    { used: -1, requested: 1, cap: 10 },
    { used: 0, requested: -1, cap: 10 },
    { used: 0, requested: 1, cap: -1 },
    { used: 1.5, requested: 1, cap: 10 },
    { used: Number.NaN, requested: 1, cap: 10 },
    { used: 0, requested: Number.POSITIVE_INFINITY, cap: 10 },
    { used: Number.MAX_SAFE_INTEGER, requested: 1, cap: Number.MAX_SAFE_INTEGER },
  ]) {
    assert.throws(() => evaluateFreeTierCap(bad), RangeError);
  }
});

test("createBudgetExceededResponse returns hardened 429 JSON with Retry-After", async () => {
  const res = createBudgetExceededResponse("workers_ai_neurons", {
    retryAfterSeconds: 3600,
  });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("Content-Type"), "application/json; charset=utf-8");
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(res.headers.get("Retry-After"), "3600");

  const body = await res.json();
  assert.equal(body.error, "free_tier_cap_exceeded");
  assert.equal(body.resource, "workers_ai_neurons");
  assert.ok(body.message.includes("workers_ai_neurons"));

  assert.throws(
    () => createBudgetExceededResponse("r2", { retryAfterSeconds: -5 }),
    RangeError,
  );
});

test("checkWorkerdRuntimeCompatibility passes and runtime code avoids node:* / process / Buffer", () => {
  assert.deepEqual(checkWorkerdRuntimeCompatibility(), {
    compatible: true,
    missingGlobals: [],
  });

  const tsFiles = listFiles(path.resolve("packages"), ".ts");
  const jsFiles = listFiles(path.resolve("dist/packages"), ".js");
  assert.ok(tsFiles.length > 0);
  assert.ok(jsFiles.length > 0);

  for (const file of [...tsFiles, ...jsFiles]) {
    const raw = readFileSync(file, "utf8");
    const code = raw.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    assert.equal(
      /(?:from|import\s*\(|require\s*\()\s*["']node:/.test(code),
      false,
      `${file} must not import node:*`,
    );
    assert.equal(/\bprocess\./.test(code), false, `${file} must not reference process.`);
    assert.equal(/\bBuffer\./.test(code), false, `${file} must not reference Buffer.`);
  }
});
