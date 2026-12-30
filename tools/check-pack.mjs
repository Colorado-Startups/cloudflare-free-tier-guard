#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Verify npm pack allowlist, clean tarball install (no .npmrc), runtime purity,
// ESM imports across every package.json export, and strict TypeScript NodeNext
// and Bundler resolution.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NPM_CMD = process.platform === "win32" ? "npm.cmd" : "npm";
const TSC_JS = join(ROOT, "node_modules", "typescript", "bin", "tsc");

function runNpm(args, options) {
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath && existsSync(npmExecPath)) {
    return execFileSync(process.execPath, [npmExecPath, ...args], options);
  }
  return execFileSync(NPM_CMD, args, {
    ...options,
    shell: process.platform === "win32",
  });
}

function runTsc(args, options) {
  return execFileSync(process.execPath, [TSC_JS, ...args], options);
}

const EXPECTED_EXPORTS = [
  ".",
  "./core",
  "./workers-ai",
  "./resend",
  "./backup",
  "./durable-objects",
  "./artifacts",
  "./link",
  "./platform",
  "./telemetry",
  "./edge",
];

const EXPECTED_ROOT_FILES = [
  "package.json",
  "LICENSE",
  "README.md",
  "CHANGELOG.md",
  "SECURITY.md",
  "THREAT-MODEL.md",
  "llms.txt",
];

const FORBIDDEN_EXACT = new Set([
  "tsconfig.json",
  "tsconfig.build.json",
  "package-lock.json",
  "vitest.config.ts",
  "wrangler.jsonc",
  ".gitleaks.toml",
  ".nvmrc",
  ".npmrc",
  "AGENTS.md",
  "CLAUDE.md",
]);

function isForbiddenPackedPath(filePath) {
  return (
    /^(test|tools|docs|\.github)\//.test(filePath) ||
    /\.test\.(m?js|ts)$/.test(filePath) ||
    FORBIDDEN_EXACT.has(filePath) ||
    filePath.startsWith(".env") ||
    filePath === ".dev.vars"
  );
}

function parsePackEntry(rawJson, label) {
  const parsed = JSON.parse(rawJson);
  const entries = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object"
      ? Object.values(parsed)
      : [];
  assert.equal(entries.length, 1, `Expected single ${label} JSON entry`);
  const [entry] = entries;
  assert.ok(
    entry && typeof entry.filename === "string" && Array.isArray(entry.files),
    `Invalid ${label} JSON entry`,
  );
  return entry;
}

function normalizeRelative(p) {
  return p.replace(/^\.\//, "");
}

function listJsFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      listJsFiles(full, out);
    } else if (entry.isFile() && full.endsWith(".js")) {
      out.push(full);
    }
  }
  return out;
}

function stripJsComments(source) {
  let out = "";
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "\"" || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const c = source[i];
        out += c;
        if (c === "\\" && i + 1 < len) {
          i += 1;
          out += source[i];
        } else if (c === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < len && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function assertRuntimePurity(packageRoot) {
  const distPackagesDir = join(packageRoot, "dist", "packages");
  assert.ok(existsSync(distPackagesDir), `Missing dist/packages in installed tarball: ${distPackagesDir}`);
  const jsFiles = listJsFiles(distPackagesDir);
  assert.ok(jsFiles.length > 0, "Expected packed dist/packages/**/*.js files");

  for (const file of jsFiles) {
    const raw = readFileSync(file, "utf8");
    const code = stripJsComments(raw);
    assert.equal(
      /(?:from|(?<!\.)\bimport(?:\s*\()?|(?<!\.)\brequire\s*\()\s*["']node:/.test(code),
      false,
      `${file} must not import node:* modules`,
    );
    assert.equal(
      /(?:from|(?<!\.)\bimport(?:\s*\()?|(?<!\.)\brequire\s*\()\s*["']cloudflare:/.test(code),
      false,
      `${file} must not import cloudflare:* modules`,
    );
    assert.equal(
      /\bprocess\./.test(code),
      false,
      `${file} must not reference process.*`,
    );
    assert.equal(
      /\bBuffer\./.test(code),
      false,
      `${file} must not reference Buffer.*`,
    );
  }
}

function main() {
  assert.ok(existsSync(TSC_JS), `Missing local TypeScript compiler at ${TSC_JS}. Run npm ci.`);

  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.equal(
    Object.keys(pkg.dependencies ?? {}).length,
    0,
    "package.json must have zero runtime dependencies",
  );
  assert.equal(pkg.license, "Apache-2.0", "package.json license must be Apache-2.0");
  assert.equal(pkg.type, "module", "package.json type must be module");
  assert.equal(
    pkg.publishConfig?.access,
    "public",
    "package.json publishConfig.access must be public",
  );
  assert.match(
    pkg.version ?? "",
    /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/,
    `package.json version must be valid semver: ${pkg.version}`,
  );

  const exportKeys = Object.keys(pkg.exports ?? {}).sort();
  assert.deepEqual(
    exportKeys,
    [...EXPECTED_EXPORTS].sort(),
    `Unexpected package.json exports: ${exportKeys.join(", ")}`,
  );
  for (const [subpath, spec] of Object.entries(pkg.exports)) {
    assert.ok(spec && typeof spec === "object", `Invalid export entry for ${subpath}`);
    assert.equal(
      Object.keys(spec).join(","),
      "types,default",
      `Export ${subpath} must declare exactly "types" before "default" for TypeScript NodeNext resolution`,
    );
    assert.equal(typeof spec.types, "string", `Export ${subpath} types must be a string`);
    assert.equal(typeof spec.default, "string", `Export ${subpath} default must be a string`);
  }

  // Ensure built output exists before packing (npm pack also triggers prepare).
  if (!existsSync(join(ROOT, "dist", "packages", "index.js"))) {
    runNpm(["run", "build"], { cwd: ROOT, stdio: "inherit" });
  }

  // Validate npm pack --dry-run --json output first.
  const dryRunJson = runNpm(["pack", "--dry-run", "--json"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  const dryRunEntry = parsePackEntry(dryRunJson, "npm pack --dry-run");
  const dryRunPaths = new Set(dryRunEntry.files.map((f) => f.path));

  const tmpRoot = mkdtempSync(join(tmpdir(), "cfg-pack-check-"));
  const packDir = join(tmpRoot, "pack");
  const consumerDir = join(tmpRoot, "consumer");

  try {
    mkdirSync(packDir, { recursive: true });
    mkdirSync(consumerDir, { recursive: true });

    const packJson = runNpm(["pack", "--json", "--pack-destination", packDir], {
      cwd: ROOT,
      encoding: "utf8",
    });
    const entry = parsePackEntry(packJson, "npm pack");
    const tarballPath = join(packDir, entry.filename);
    assert.ok(existsSync(tarballPath), `Missing tarball: ${tarballPath}`);

    const actual = new Set(entry.files.map((f) => f.path));
    assert.deepEqual(
      [...actual].sort(),
      [...dryRunPaths].sort(),
      "npm pack --dry-run file list differs from actual tarball",
    );

    // Every declared export JS and .d.ts file must be packed.
    for (const [subpath, spec] of Object.entries(pkg.exports)) {
      assert.ok(spec && typeof spec === "object", `Invalid export entry for ${subpath}`);
      const defaultPath = normalizeRelative(spec.default);
      const typesPath = normalizeRelative(spec.types);
      assert.ok(actual.has(defaultPath), `Missing JS export for ${subpath}: ${defaultPath}`);
      assert.ok(actual.has(typesPath), `Missing types export for ${subpath}: ${typesPath}`);
    }

    for (const requiredFile of EXPECTED_ROOT_FILES) {
      assert.ok(actual.has(requiredFile), `Missing required file in tarball: ${requiredFile}`);
    }

    const forbidden = [...actual].filter(isForbiddenPackedPath).sort();
    assert.equal(forbidden.length, 0, `Forbidden files leaked into tarball: ${forbidden.join(", ")}`);

    // Clean consumer project with default npm settings (no .npmrc).
    writeFileSync(
      join(consumerDir, "package.json"),
      `${JSON.stringify({ name: "cfg-pack-consumer", private: true, type: "module" }, null, 2)}\n`,
      "utf8",
    );

    runNpm(
      ["install", "--prefer-offline", "--no-audit", "--no-fund", "--ignore-scripts", tarballPath],
      { cwd: consumerDir, encoding: "utf8" },
    );

    // Verify runtime purity on installed dist/packages/**/*.js files.
    const installedPkgRoot = join(consumerDir, "node_modules", ...pkg.name.split("/"));
    assertRuntimePurity(installedPkgRoot);

    // Runtime ESM import smoke test across all 11 package.json exports.
    const runtimeSmoke = `
import assert from "node:assert/strict";
import {
  CLOUDFLARE_FREE_TIER_LIMITS,
  RESEND_FREE_TIER_LIMITS,
  checkWorkerdRuntimeCompatibility,
  createBudgetExceededResponse,
  evaluateFreeTierCap,
} from "@colorado-startups/cloudflare-free-tier-guard";
import {
  CLOUDFLARE_FREE_TIER_LIMITS as CORE_CF_LIMITS,
  evaluateFreeTierCap as coreEvaluate,
} from "@colorado-startups/cloudflare-free-tier-guard/core";
import {
  WORKERS_AI_MODELS,
  checkGrounding,
  createMeteredWorkersAiBinding,
  createWorkersAiClient,
  parseLlamaGuardVerdict,
  reserveD1Budget,
  reserveD1BudgetAll,
  tapSseUsage,
} from "@colorado-startups/cloudflare-free-tier-guard/workers-ai";
import {
  RESEND_CONTACT_SLOTS_LEDGER_ALTER_SQL,
  RESEND_CONTACT_SLOTS_OBSERVED_ALTER_SQL,
  RESEND_FREE_CONTACT_CAP,
  RESEND_GUARD_MIGRATION_SQL,
  RESEND_MEMBER_EMAIL_NORMALIZED_ALTER_SQL,
  backfillMemberNormalizedEmails,
  buildRawPlainTextEmail,
  checkResendContactExists,
  deleteResendContactVerified,
  deleteResendMemberContact,
  getResendCapacitySnapshot,
  isEmailSuppressed,
  listResendContacts,
  reconcilePendingResendPreferences,
  recordEmailSuppression,
  seedResendInventory,
  sendPlainTextEmail,
  sendResendEmail,
  syncResendContactGuarded,
  syncSlotResendContactGuarded,
} from "@colorado-startups/cloudflare-free-tier-guard/resend";
import {
  DEFAULT_BACKUP_POLICY,
  DERIVED_TABLE_MODES,
  assertValidDerivedMode,
  backupConfigProblems,
  createBackupWorkflowStepAdapter,
  pruneRuns,
  readSequences,
  runBackup,
  runDrill,
  runRestore,
  verifyBackupConsistency,
} from "@colorado-startups/cloudflare-free-tier-guard/backup";
import {
  DURABLE_OBJECT_DEFAULT_MEMORY_MB,
  DURABLE_OBJECT_MIN_ALARM_INTERVAL_MS,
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
} from "@colorado-startups/cloudflare-free-tier-guard/durable-objects";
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
} from "@colorado-startups/cloudflare-free-tier-guard/artifacts";
import {
  DEFAULT_LINK_LIMITS,
  HibernatingLinkRelayController,
  createHibernatingLinkRelay,
  createLinkJsonRpcErrorResponse,
  filterRelayHeaders,
  normalizeLinkLimits,
  parseLinkFrame,
  signLinkNonce,
  validateLinkClientFrame,
  verifyLinkNonce,
} from "@colorado-startups/cloudflare-free-tier-guard/link";
import {
  D1_FREE_TIER_LIMITS,
  KV_FREE_TIER_LIMITS,
  MULTI_WORKER_ROOM_BUDGET_PRESET,
  MULTI_WORKER_ROOM_ROLES,
  PLATFORM_SPEND_COUNTERS_MIGRATION_SQL,
  PLATFORM_SPEND_METERS,
  WORKERS_FREE_TIER_LIMITS,
  WORKFLOWS_FREE_TIER_LIMITS,
  createMultiWorkerPreflightExceededResponse,
  createPlatformBudgetExceededResponse,
  evaluateD1Guard,
  evaluateKvDailyGuard,
  evaluateMultiWorkerRoomPreflight,
  evaluateWorkersAccountGuard,
  evaluateWorkflowGuard,
  getKvD1DailyUsage,
  getWorkflowD1StepsUsed,
  reserveKvD1DailyOps,
  reserveWorkflowD1Steps,
} from "@colorado-startups/cloudflare-free-tier-guard/platform";
import {
  DEFAULT_FREE_TIER_METERS,
  MULTI_WORKER_ROOM_TELEMETRY_METERS,
  TELEMETRY_METER_PRESETS,
  TELEMETRY_SPEND_COUNTERS_MIGRATION_SQL,
  classifyBudgetSeverity,
  createBudgetHealthHandler,
  createFreeTierGuardMiddleware,
  createResendContactsMeterSpec,
  evaluateBudgetMeterSnapshot,
  formatHeadroomHeader,
  getFreeTierBudgetSnapshot,
  secondsUntilUtcNextMonth,
} from "@colorado-startups/cloudflare-free-tier-guard/telemetry";
import {
  HibernatingLinkRelay,
  SUPPORTED_PROTOCOL_VERSIONS,
  buildAgentCard,
  buildMcpAppUiResource,
  buildServerCard,
  checkOriginAndCsrf,
  createLinkRelay,
  createMcpWorkerHandler,
  readBoundedBody,
} from "@colorado-startups/cloudflare-free-tier-guard/edge";

assert.equal(CLOUDFLARE_FREE_TIER_LIMITS, CORE_CF_LIMITS);
assert.equal(evaluateFreeTierCap, coreEvaluate);
assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.workersAi.neuronsPerDay, 10_000);
assert.equal(RESEND_FREE_TIER_LIMITS.safeContactCap, 950);
assert.equal(RESEND_FREE_CONTACT_CAP, 950);
assert.equal(evaluateFreeTierCap({ used: 10, requested: 5, cap: 20 }).allowed, true);
assert.equal(createBudgetExceededResponse("workers_ai").status, 429);
assert.equal(checkWorkerdRuntimeCompatibility().compatible, true);

assert.equal(Array.isArray(WORKERS_AI_MODELS), true);
assert.equal(typeof reserveD1Budget, "function");
assert.equal(typeof reserveD1BudgetAll, "function");
assert.equal(typeof createMeteredWorkersAiBinding, "function");
assert.equal(typeof createWorkersAiClient, "function");
assert.equal(typeof parseLlamaGuardVerdict, "function");
assert.equal(typeof checkGrounding, "function");
assert.equal(typeof tapSseUsage, "function");

assert.equal(typeof syncResendContactGuarded, "function");
assert.equal(typeof syncSlotResendContactGuarded, "function");
assert.equal(typeof recordEmailSuppression, "function");
assert.equal(typeof buildRawPlainTextEmail, "function");
assert.equal(typeof seedResendInventory, "function");
assert.equal(typeof listResendContacts, "function");
assert.equal(typeof deleteResendMemberContact, "function");
assert.equal(typeof deleteResendContactVerified, "function");
assert.equal(typeof checkResendContactExists, "function");
assert.equal(typeof getResendCapacitySnapshot, "function");
assert.equal(typeof backfillMemberNormalizedEmails, "function");
assert.equal(typeof reconcilePendingResendPreferences, "function");
assert.equal(typeof isEmailSuppressed, "function");
assert.equal(typeof sendResendEmail, "function");
assert.equal(typeof sendPlainTextEmail, "function");
assert.equal(typeof RESEND_GUARD_MIGRATION_SQL, "string");
assert.equal(typeof RESEND_CONTACT_SLOTS_LEDGER_ALTER_SQL, "string");
assert.equal(typeof RESEND_CONTACT_SLOTS_OBSERVED_ALTER_SQL, "string");
assert.equal(typeof RESEND_MEMBER_EMAIL_NORMALIZED_ALTER_SQL, "string");

assert.equal(typeof DEFAULT_BACKUP_POLICY, "object");
assert.deepEqual(DERIVED_TABLE_MODES, ["fts5-rebuild", "external-rebuild"]);
assert.equal(assertValidDerivedMode("external-rebuild"), "external-rebuild");
assert.equal(typeof runBackup, "function");
assert.equal(typeof runDrill, "function");
assert.equal(typeof runRestore, "function");
assert.equal(typeof pruneRuns, "function");
assert.equal(typeof backupConfigProblems, "function");
assert.equal(typeof createBackupWorkflowStepAdapter, "function");
assert.equal(typeof verifyBackupConsistency, "function");
assert.equal(typeof readSequences, "function");

assert.equal(DURABLE_OBJECT_DEFAULT_MEMORY_MB, 128);
assert.equal(DURABLE_OBJECT_MIN_ALARM_INTERVAL_MS, 60_000);
assert.equal(typeof estimateDurableObjectGbSeconds, "function");
assert.equal(typeof estimateDurableObjectMilliGbSeconds, "function");
assert.equal(typeof evaluateDurableObjectDailyGuard, "function");
assert.equal(typeof evaluateDurableObjectStorageGuard, "function");
assert.equal(typeof canScheduleAlarm, "function");
assert.equal(typeof createDurableObjectBudgetExceededResponse, "function");
assert.equal(typeof ensureDurableObjectSpendCountersTable, "function");
assert.equal(typeof reserveDurableObjectSqlBudget, "function");
assert.equal(typeof getDurableObjectSqlUsage, "function");
assert.equal(typeof reserveDurableObjectD1Budget, "function");

assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.artifacts.opsPerDayLimit, 1_000);
assert.equal(ARTIFACTS_FREE_TIER_LIMITS, CLOUDFLARE_FREE_TIER_LIMITS.artifacts);
assert.equal(ARTIFACTS_SPEND_METERS.dailyOps, "artifacts_ops");
assert.equal(typeof ARTIFACTS_SPEND_COUNTERS_MIGRATION_SQL, "string");
assert.equal(typeof breakdownArtifactsBilledOps, "function");
assert.equal(calculateArtifactsBilledOps({ standardOps: 1, contentReads: 101, tokenOps: 6 }), 5);
assert.equal(validateArtifactsIdentifier("default", "namespace").valid, true);
assert.equal(
  evaluateArtifactsBudget({ usedOps: 0, requestedOps: 1, repoBytes: 0, accountBytes: 0 }).allowed,
  true,
);
assert.equal(
  createArtifactsBudgetExceededResponse({
    allowed: false,
    status: 429,
    breachedMetric: "ops_per_day",
    retryAfterSeconds: 60,
  }).status,
  429,
);
assert.equal(typeof reserveArtifactsD1Ops, "function");
assert.equal(typeof getArtifactsD1OpsUsed, "function");

assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.workers.cronTriggersPerAccountLimit, 5);
assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.workers.workersPerAccountLimit, 100);
assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.workers.staticAssetsPerVersionLimit, 20_000);
assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.d1.maxDatabaseBytesLimit, 500_000_000);
assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.d1.databasesPerAccountLimit, 10);
assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.kv.writesPerDayLimit, 1_000);
assert.equal(CLOUDFLARE_FREE_TIER_LIMITS.workflows.stepsPerDayLimit, 3_000);
assert.equal(KV_FREE_TIER_LIMITS, CLOUDFLARE_FREE_TIER_LIMITS.kv);
assert.equal(D1_FREE_TIER_LIMITS, CLOUDFLARE_FREE_TIER_LIMITS.d1);
assert.equal(WORKFLOWS_FREE_TIER_LIMITS, CLOUDFLARE_FREE_TIER_LIMITS.workflows);
assert.equal(WORKERS_FREE_TIER_LIMITS, CLOUDFLARE_FREE_TIER_LIMITS.workers);
assert.equal(PLATFORM_SPEND_METERS.kvWrites, "kv_writes");
assert.equal(typeof PLATFORM_SPEND_COUNTERS_MIGRATION_SQL, "string");
assert.equal(evaluateKvDailyGuard({ usedWrites: 0, requestedWrites: 1 }).allowed, true);
assert.equal(evaluateD1Guard({ databaseBytes: 0, requestedStorageBytes: 1 }).allowed, true);
assert.equal(evaluateWorkflowGuard({ usedStepsToday: 0, requestedSteps: 1 }).allowed, true);
assert.equal(
  evaluateWorkersAccountGuard({ cronTriggers: 4, requestedCronTriggers: 1 }).allowed,
  false,
);
assert.equal(
  createPlatformBudgetExceededResponse({
    allowed: false,
    status: 429,
    breachedMetric: "writes_per_day",
    retryAfterSeconds: 60,
  }).status,
  429,
);
assert.equal(typeof reserveKvD1DailyOps, "function");
assert.equal(typeof getKvD1DailyUsage, "function");
assert.equal(typeof reserveWorkflowD1Steps, "function");
assert.equal(typeof getWorkflowD1StepsUsed, "function");
assert.deepEqual(MULTI_WORKER_ROOM_ROLES, ["web", "mcp", "backup"]);
assert.equal(MULTI_WORKER_ROOM_BUDGET_PRESET.workerCount, 3);
assert.equal(evaluateMultiWorkerRoomPreflight({ workers: [{ role: "web" }] }).allowed, true);
assert.equal(typeof createMultiWorkerPreflightExceededResponse, "function");

assert.equal(Array.isArray(DEFAULT_FREE_TIER_METERS), true);
assert.equal(Array.isArray(MULTI_WORKER_ROOM_TELEMETRY_METERS), true);
assert.equal(TELEMETRY_METER_PRESETS.workersAiNeurons.cap, 9_000);
assert.equal(typeof TELEMETRY_SPEND_COUNTERS_MIGRATION_SQL, "string");
assert.equal(classifyBudgetSeverity(80, 100), "warn");
assert.equal(classifyBudgetSeverity(90, 100), "critical");
assert.equal(classifyBudgetSeverity(100, 100), "exhausted");
assert.equal(createResendContactsMeterSpec(10).meter, "resend_contacts");
assert.equal(
  formatHeadroomHeader(
    evaluateBudgetMeterSnapshot({ meter: "kv_writes", used: 90, cap: 900, now: new Date("2026-12-28T12:00:00.000Z") }),
  ),
  "meter=kv_writes; severity=ok; remaining=810; cap=900; utilization=10",
);
assert.equal(secondsUntilUtcNextMonth(new Date("2026-12-31T23:59:00.000Z")), 60);
assert.equal(typeof getFreeTierBudgetSnapshot, "function");
assert.equal(typeof createFreeTierGuardMiddleware, "function");
assert.equal(typeof createBudgetHealthHandler, "function");

assert.equal(Array.isArray(SUPPORTED_PROTOCOL_VERSIONS), true);
assert.equal(typeof createMcpWorkerHandler, "function");
assert.equal(typeof buildServerCard, "function");
assert.equal(typeof buildAgentCard, "function");
assert.equal(typeof buildMcpAppUiResource, "function");
assert.equal(typeof HibernatingLinkRelay, "function");
assert.equal(typeof createLinkRelay, "function");
assert.equal(typeof checkOriginAndCsrf, "function");
assert.equal(typeof readBoundedBody, "function");

assert.equal(DEFAULT_LINK_LIMITS.maxBodyBytes, 512 * 1024);
assert.equal(typeof HibernatingLinkRelayController, "function");
assert.equal(typeof createHibernatingLinkRelay, "function");
assert.equal(typeof createLinkJsonRpcErrorResponse, "function");
assert.equal(typeof filterRelayHeaders, "function");
assert.equal(typeof normalizeLinkLimits, "function");
assert.equal(typeof parseLinkFrame, "function");
assert.equal(typeof validateLinkClientFrame, "function");
assert.equal(typeof signLinkNonce, "function");
assert.equal(typeof verifyLinkNonce, "function");

// Programmatic barrel parity verification across all subpath exports.
const BARREL_ALLOWLIST = {
  "./edge": new Set(["escapeHtml"]),
};
const rootMod = await import("@colorado-startups/cloudflare-free-tier-guard");
const subpaths = ${JSON.stringify(EXPECTED_EXPORTS.filter((p) => p !== "."))};
for (const subpath of subpaths) {
  const specifier = "@colorado-startups/cloudflare-free-tier-guard" + subpath.slice(1);
  const subMod = await import(specifier);
  const keys = Object.keys(subMod);
  assert.ok(keys.length > 0, "Expected non-empty exports for " + subpath);
  const allowedDiffs = BARREL_ALLOWLIST[subpath] ?? new Set();
  for (const key of keys) {
    if (allowedDiffs.has(key)) continue;
    assert.ok(
      Object.prototype.hasOwnProperty.call(rootMod, key),
      "Root barrel missing export " + key + " from " + subpath,
    );
    assert.equal(
      rootMod[key],
      subMod[key],
      "Root barrel export " + key + " differs from " + subpath,
    );
  }
}

// Export encapsulation: internal dist paths must be rejected.
await assert.rejects(
  () => import("@colorado-startups/cloudflare-free-tier-guard/dist/packages/core/limits.js"),
  (err) => err && err.code === "ERR_PACKAGE_PATH_NOT_EXPORTED",
);
`;

    execFileSync(process.execPath, ["--input-type=module", "-e", runtimeSmoke], {
      cwd: consumerDir,
      encoding: "utf8",
    });

    // Strict TypeScript NodeNext and Bundler resolution checks across all 11 exports.
    const typeSmokeSource = `
import {
  CLOUDFLARE_FREE_TIER_LIMITS,
  RESEND_FREE_TIER_LIMITS,
  evaluateFreeTierCap,
  type BudgetCheckResult,
} from "@colorado-startups/cloudflare-free-tier-guard";
import {
  checkWorkerdRuntimeCompatibility,
  createBudgetExceededResponse,
  type CloudflareFreeTierLimits,
  type KvFreeTierLimits,
  type WorkflowsFreeTierLimits,
} from "@colorado-startups/cloudflare-free-tier-guard/core";
import {
  createMeteredWorkersAiBinding,
  createWorkersAiClient,
  reserveD1BudgetAll,
  tapSseUsage,
  type D1DatabaseLike,
  type WorkersAiClient,
} from "@colorado-startups/cloudflare-free-tier-guard/workers-ai";
import {
  RESEND_CONTACT_SLOTS_LEDGER_ALTER_SQL,
  RESEND_CONTACT_SLOTS_OBSERVED_ALTER_SQL,
  RESEND_GUARD_MIGRATION_SQL,
  RESEND_MEMBER_EMAIL_NORMALIZED_ALTER_SQL,
  backfillMemberNormalizedEmails,
  buildRawPlainTextEmail,
  checkResendContactExists,
  deleteResendContactVerified,
  deleteResendMemberContact,
  getResendCapacitySnapshot,
  isEmailSuppressed,
  listResendContacts,
  reconcilePendingResendPreferences,
  recordEmailSuppression,
  seedResendInventory,
  sendPlainTextEmail,
  sendResendEmail,
  syncResendContactGuarded,
  syncSlotResendContactGuarded,
  type DeleteResendContactResult,
  type DeleteResendMemberContactInput,
  type DeleteResendMemberContactResult,
  type GuardedResendSyncStatus,
  type ListResendContactsResult,
  type ResendCapacitySnapshot,
  type ResendContactExistsResult,
  type SeedResendInventoryOptions,
  type SeedResendInventoryResult,
} from "@colorado-startups/cloudflare-free-tier-guard/resend";
import {
  DEFAULT_BACKUP_POLICY,
  DERIVED_TABLE_MODES,
  assertValidDerivedMode,
  runBackup,
  runDrill,
  runRestore,
  verifyBackupConsistency,
  type BackupPolicy,
  type DerivedTableMode,
} from "@colorado-startups/cloudflare-free-tier-guard/backup";
import {
  canScheduleAlarm,
  createDurableObjectBudgetExceededResponse,
  estimateDurableObjectGbSeconds,
  evaluateDurableObjectDailyGuard,
  evaluateDurableObjectStorageGuard,
  reserveDurableObjectD1Budget,
  reserveDurableObjectSqlBudget,
  type DurableObjectStorageLike,
} from "@colorado-startups/cloudflare-free-tier-guard/durable-objects";
import {
  breakdownArtifactsBilledOps,
  calculateArtifactsBilledOps,
  createArtifactsBudgetExceededResponse,
  evaluateArtifactsBudget,
  getArtifactsD1OpsUsed,
  reserveArtifactsD1Ops,
  validateArtifactsIdentifier,
  type ArtifactsBudgetResult,
  type ArtifactsD1OpsReservationResult,
} from "@colorado-startups/cloudflare-free-tier-guard/artifacts";
import {
  DEFAULT_LINK_LIMITS,
  createHibernatingLinkRelay,
  parseLinkFrame,
  validateLinkClientFrame,
  type HibernatingLinkRelayInstance,
  type HibernatingLinkRelayOptions,
} from "@colorado-startups/cloudflare-free-tier-guard/link";
import {
  MULTI_WORKER_ROOM_BUDGET_PRESET,
  MULTI_WORKER_ROOM_ROLES,
  createMultiWorkerPreflightExceededResponse,
  createPlatformBudgetExceededResponse,
  evaluateD1Guard,
  evaluateKvDailyGuard,
  evaluateMultiWorkerRoomPreflight,
  evaluateWorkersAccountGuard,
  evaluateWorkflowGuard,
  getKvD1DailyUsage,
  getWorkflowD1StepsUsed,
  reserveKvD1DailyOps,
  reserveWorkflowD1Steps,
  type D1GuardResult,
  type KvDailyGuardResult,
  type MultiWorkerPreflightInput,
  type MultiWorkerRoomPreflightResult,
  type WorkersAccountGuardResult,
  type WorkflowGuardResult,
} from "@colorado-startups/cloudflare-free-tier-guard/platform";
import {
  DEFAULT_FREE_TIER_METERS,
  MULTI_WORKER_ROOM_TELEMETRY_METERS,
  createBudgetHealthHandler,
  createFreeTierGuardMiddleware,
  createResendContactsMeterSpec,
  evaluateBudgetMeterSnapshot,
  getFreeTierBudgetSnapshot,
  type BudgetHealthPayload,
  type BudgetMeterSnapshot,
  type BudgetThresholdEvent,
  type FreeTierBudgetSnapshot,
} from "@colorado-startups/cloudflare-free-tier-guard/telemetry";
import {
  HibernatingLinkRelay,
  buildAgentCard,
  buildMcpAppUiResource,
  buildServerCard,
  createLinkRelay,
  createMcpWorkerHandler,
  type McpWorkerHandlerConfig,
} from "@colorado-startups/cloudflare-free-tier-guard/edge";

const limits: CloudflareFreeTierLimits = CLOUDFLARE_FREE_TIER_LIMITS;
const check: BudgetCheckResult = evaluateFreeTierCap({
  used: 0,
  requested: 1,
  cap: limits.workersAi.neuronsPerDay,
});
const policy: BackupPolicy = DEFAULT_BACKUP_POLICY;

export type CheckTypes = {
  limits: typeof limits;
  resend: typeof RESEND_FREE_TIER_LIMITS;
  check: typeof check;
  compat: typeof checkWorkerdRuntimeCompatibility;
  exceeded: typeof createBudgetExceededResponse;
  metered: typeof createMeteredWorkersAiBinding;
  client: typeof createWorkersAiClient;
  clientType: WorkersAiClient;
  d1Like: D1DatabaseLike;
  reserveAll: typeof reserveD1BudgetAll;
  sse: typeof tapSseUsage;
  mime: typeof buildRawPlainTextEmail;
  suppress: typeof recordEmailSuppression;
  sync: typeof syncResendContactGuarded;
  slotSync: typeof syncSlotResendContactGuarded;
  syncStatus: GuardedResendSyncStatus;
  seedInventory: typeof seedResendInventory;
  seedOptions: SeedResendInventoryOptions;
  seedResult: SeedResendInventoryResult;
  listContacts: typeof listResendContacts;
  listContactsResult: ListResendContactsResult;
  deleteMember: typeof deleteResendMemberContact;
  deleteMemberInput: DeleteResendMemberContactInput;
  deleteMemberResult: DeleteResendMemberContactResult;
  deleteVerified: typeof deleteResendContactVerified;
  deleteVerifiedResult: DeleteResendContactResult;
  checkExists: typeof checkResendContactExists;
  checkExistsResult: ResendContactExistsResult;
  capacitySnapshot: typeof getResendCapacitySnapshot;
  capacitySnapshotType: ResendCapacitySnapshot;
  backfillEmails: typeof backfillMemberNormalizedEmails;
  reconcilePrefs: typeof reconcilePendingResendPreferences;
  isSuppressed: typeof isEmailSuppressed;
  sendEmail: typeof sendResendEmail;
  sendPlain: typeof sendPlainTextEmail;
  resendGuardSql: typeof RESEND_GUARD_MIGRATION_SQL;
  resendLedgerAlterSql: typeof RESEND_CONTACT_SLOTS_LEDGER_ALTER_SQL;
  resendObservedAlterSql: typeof RESEND_CONTACT_SLOTS_OBSERVED_ALTER_SQL;
  resendNormAlterSql: typeof RESEND_MEMBER_EMAIL_NORMALIZED_ALTER_SQL;
  policy: typeof policy;
  derivedModes: typeof DERIVED_TABLE_MODES;
  derivedModeCheck: typeof assertValidDerivedMode;
  derivedModeType: DerivedTableMode;
  backup: typeof runBackup;
  drill: typeof runDrill;
  restore: typeof runRestore;
  consistency: typeof verifyBackupConsistency;
  doGbSeconds: typeof estimateDurableObjectGbSeconds;
  doDaily: typeof evaluateDurableObjectDailyGuard;
  doStorage: typeof evaluateDurableObjectStorageGuard;
  doAlarm: typeof canScheduleAlarm;
  doExceeded: typeof createDurableObjectBudgetExceededResponse;
  doReserveSql: typeof reserveDurableObjectSqlBudget;
  doReserveD1: typeof reserveDurableObjectD1Budget;
  doStorageType: DurableObjectStorageLike;
  artifactsBreakdown: typeof breakdownArtifactsBilledOps;
  artifactsCalc: typeof calculateArtifactsBilledOps;
  artifactsExceeded: typeof createArtifactsBudgetExceededResponse;
  artifactsEval: typeof evaluateArtifactsBudget;
  artifactsResult: ArtifactsBudgetResult;
  artifactsUsed: typeof getArtifactsD1OpsUsed;
  artifactsReserve: typeof reserveArtifactsD1Ops;
  artifactsReserveResult: ArtifactsD1OpsReservationResult;
  artifactsId: typeof validateArtifactsIdentifier;
  kvLimitsType: KvFreeTierLimits;
  workflowsLimitsType: WorkflowsFreeTierLimits;
  platformExceeded: typeof createPlatformBudgetExceededResponse;
  platformKv: typeof evaluateKvDailyGuard;
  platformKvResult: KvDailyGuardResult;
  platformD1: typeof evaluateD1Guard;
  platformD1Result: D1GuardResult;
  platformWorkflow: typeof evaluateWorkflowGuard;
  platformWorkflowResult: WorkflowGuardResult;
  platformWorkers: typeof evaluateWorkersAccountGuard;
  platformWorkersResult: WorkersAccountGuardResult;
  platformKvReserve: typeof reserveKvD1DailyOps;
  platformKvUsed: typeof getKvD1DailyUsage;
  platformWfReserve: typeof reserveWorkflowD1Steps;
  platformWfUsed: typeof getWorkflowD1StepsUsed;
  multiWorkerRoles: typeof MULTI_WORKER_ROOM_ROLES;
  multiWorkerPreset: typeof MULTI_WORKER_ROOM_BUDGET_PRESET;
  multiWorkerPreflight: typeof evaluateMultiWorkerRoomPreflight;
  multiWorkerExceeded: typeof createMultiWorkerPreflightExceededResponse;
  multiWorkerInput: MultiWorkerPreflightInput;
  multiWorkerResult: MultiWorkerRoomPreflightResult;
  telemetryMeters: typeof DEFAULT_FREE_TIER_METERS;
  multiWorkerTelemetryMeters: typeof MULTI_WORKER_ROOM_TELEMETRY_METERS;
  telemetrySnapshot: typeof getFreeTierBudgetSnapshot;
  telemetrySnapshotType: FreeTierBudgetSnapshot;
  telemetryMeterType: BudgetMeterSnapshot;
  telemetryEval: typeof evaluateBudgetMeterSnapshot;
  telemetryResendSpec: typeof createResendContactsMeterSpec;
  telemetryMiddleware: typeof createFreeTierGuardMiddleware;
  telemetryAlertEvent: BudgetThresholdEvent;
  telemetryHealth: typeof createBudgetHealthHandler;
  telemetryHealthPayload: BudgetHealthPayload;
  relayClass: typeof HibernatingLinkRelay;
  relayFactory: typeof createLinkRelay;
  linkLimits: typeof DEFAULT_LINK_LIMITS;
  linkRelayFactory: typeof createHibernatingLinkRelay;
  linkRelayInstance: HibernatingLinkRelayInstance;
  linkRelayOptions: HibernatingLinkRelayOptions;
  linkParseFrame: typeof parseLinkFrame;
  linkValidateFrame: typeof validateLinkClientFrame;
  agentCard: typeof buildAgentCard;
  serverCard: typeof buildServerCard;
  mcpApp: typeof buildMcpAppUiResource;
  mcpHandler: typeof createMcpWorkerHandler;
  mcpConfig: McpWorkerHandlerConfig;
};
`;

    writeFileSync(join(consumerDir, "smoke-types.ts"), typeSmokeSource, "utf8");

    const baseCompilerOptions = {
      target: "ESNext",
      lib: ["ESNext", "WebWorker"],
      strict: true,
      noUncheckedIndexedAccess: true,
      exactOptionalPropertyTypes: true,
      noImplicitOverride: true,
      verbatimModuleSyntax: true,
      isolatedModules: true,
      skipLibCheck: false,
      noEmit: true,
    };

    const nodeNextConfigPath = join(consumerDir, "tsconfig.nodenext.json");
    writeFileSync(
      nodeNextConfigPath,
      JSON.stringify(
        {
          compilerOptions: {
            ...baseCompilerOptions,
            module: "NodeNext",
            moduleResolution: "NodeNext",
          },
          include: ["smoke-types.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );

    const bundlerConfigPath = join(consumerDir, "tsconfig.bundler.json");
    writeFileSync(
      bundlerConfigPath,
      JSON.stringify(
        {
          compilerOptions: {
            ...baseCompilerOptions,
            module: "ESNext",
            moduleResolution: "Bundler",
          },
          include: ["smoke-types.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );

    runTsc(["--noEmit", "-p", nodeNextConfigPath], {
      cwd: consumerDir,
      stdio: "inherit",
    });
    runTsc(["--noEmit", "-p", bundlerConfigPath], {
      cwd: consumerDir,
      stdio: "inherit",
    });

    process.stdout.write(
      `check-pack: OK (${entry.filename}, ${actual.size} files, ${EXPECTED_EXPORTS.length} exports, NodeNext + Bundler verified)\n`,
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main();
