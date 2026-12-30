// SPDX-License-Identifier: Apache-2.0
// Configurable Cloudflare Workflow backup, SHA-256 restore drill, and empty-target
// restore engine. Returns counts, byte totals, durations, and SHA-256 hashes only
// (never object keys, filenames, emails, or row contents).
// Zero node:* imports and zero cloudflare:workers imports.

import {
  commitStagedTables,
  createRest,
  createStageTable,
  createTables,
  diffSequences,
  dropAll,
  dumpTable,
  groupRestoreTables,
  quoteSqlIdentifier,
  readSchema,
  readSequences,
  rebuildDerivedTables,
  restoreRows,
  restoreRowsToStage,
  restoreSequences,
  stageTableName,
  userTables,
  verifyBackupConsistency,
  type BackupD1DatabaseLike,
  type Schema,
  type TablePlan,
} from "./d1.js";
import {
  BackupError,
  DRILL_PREFIX,
  DRILLS_PREFIX,
  OBJECTS_PREFIX,
  RUN_ID_RE,
  RUNS_PREFIX,
  drillKey,
  drillRecordKey,
  resolveBackupPolicy,
  rollUp,
  runPrefix,
  runStarted,
  schemaKey,
  summaryKey,
  tablePageKey,
  utf8ByteLength,
  validateSources,
  type BackupPolicy,
  type RunSummary,
  type SourceRecord,
  type TableRecord,
} from "./layout.js";
import {
  copyPage,
  deleteUnder,
  isEmpty,
  measure,
  onlyUnder,
  restorePage,
  type BackupR2BucketLike,
  type HashBody,
} from "./r2.js";

export interface BackupEnv {
  readonly db: BackupD1DatabaseLike;
  readonly sourceBuckets: Readonly<Record<string, BackupR2BucketLike>>;
  readonly backupBucket: BackupR2BucketLike;
  readonly scratchBucket: BackupR2BucketLike;
  readonly scratchDb: BackupD1DatabaseLike;
}

export interface BackupRunOptions extends Partial<BackupPolicy> {
  readonly sources: readonly string[];
}

export interface BackupStep {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
}

export interface BackupTools {
  readonly hash: HashBody;
  readonly now: () => number;
}

export interface WorkflowStepLike {
  do(name: string, config: unknown, fn: () => Promise<unknown>): Promise<unknown>;
}

export const DEFAULT_WORKFLOW_STEP_CONFIG = Object.freeze({
  retries: Object.freeze({ limit: 3, delay: "30 seconds", backoff: "exponential" }),
  timeout: "30 minutes",
});

/**
 * Adapts a Cloudflare Workflow `step` RPC stub without reading `step.do.bind`
 * (which throws on production Workflow RPC receivers).
 */
export function createBackupWorkflowStepAdapter(
  workflowStep: WorkflowStepLike,
  stepConfig: unknown = DEFAULT_WORKFLOW_STEP_CONFIG,
): BackupStep {
  return {
    do<T>(name: string, fn: () => Promise<T>): Promise<T> {
      return workflowStep.do(name, stepConfig, fn) as Promise<T>;
    },
  };
}

export type BackupParams =
  | { readonly action: "backup" }
  | { readonly action: "drill"; readonly run?: string | undefined }
  | { readonly action: "restore"; readonly run: string; readonly only: readonly string[] };

/** Validates Workflow trigger params against configured `sources` plus `'d1'`. */
export function parseBackupParams(payload: unknown, sources: readonly string[]): BackupParams {
  const validSources = validateSources(sources);
  const parts = [...validSources, "d1"];
  if (payload === undefined || payload === null) return { action: "backup" };
  if (typeof payload !== "object" || Array.isArray(payload)) {
    throw new BackupError("bad-params", "params must be an object");
  }
  const { action, run, only, ...rest } = payload as Record<string, unknown>;
  if (Object.keys(rest).length > 0) throw new BackupError("bad-params", "unknown params");
  if (run !== undefined && (typeof run !== "string" || !RUN_ID_RE.test(run))) {
    throw new BackupError("bad-params", "run is not a run id");
  }
  if (action === undefined || action === "backup") {
    if (run !== undefined || only !== undefined) {
      throw new BackupError("bad-params", "a backup takes no run or parts");
    }
    return { action: "backup" };
  }
  if (action === "drill") {
    if (only !== undefined) throw new BackupError("bad-params", "a drill restores every part");
    return run === undefined ? { action } : { action, run };
  }
  if (action === "restore") {
    if (typeof run !== "string") throw new BackupError("bad-params", "a restore names its run");
    if (!Array.isArray(only) || only.length === 0 || !only.every((part) => typeof part === "string" && parts.includes(part))) {
      throw new BackupError("bad-params", `only lists the parts to restore: ${parts.join(", ")}`);
    }
    return { action, run, only: [...new Set(only as string[])] };
  }
  throw new BackupError("bad-params", "action is backup, drill or restore");
}

const seconds = (from: number, to: number): number => Math.round((to - from) / 1000);

function assertSourceBuckets(env: BackupEnv, sources: readonly string[]): void {
  for (const source of sources) {
    if (!env.sourceBuckets[source]) {
      throw new BackupError("bad-config", `missing bucket binding for source '${source}'`);
    }
  }
}

function assertPutBudget(
  bytes: number,
  budget: { readonly bytes: number; readonly writes: number },
  artifact: string,
): void {
  if (bytes > budget.bytes) {
    throw new BackupError("storage-cap", `writing ${artifact} (${bytes} bytes) would pass the free-tier storage cap`);
  }
  if (1 > budget.writes) {
    throw new BackupError("write-cap", `writing ${artifact} would pass this run's write cap`);
  }
}

export interface BackupOutput {
  readonly action: "backup";
  readonly run: string;
  readonly ok: true;
  readonly sources: Record<string, SourceRecord & { copied: number; copiedBytes: number; skipped: number }>;
  readonly d1: { readonly tables: number; readonly rows: number; readonly derived: number; readonly hash: string };
  readonly storage: { readonly usedBytes: number; readonly capBytes: number };
  readonly pruned: number;
  readonly seconds: number;
}

/** Runs an immutable backup of all configured R2 buckets and D1 database, then prunes old run folders. */
export async function runBackup(
  env: BackupEnv,
  step: BackupStep,
  run: string,
  tools: BackupTools,
  options: BackupRunOptions,
): Promise<BackupOutput> {
  const sources = validateSources(options.sources);
  const policy = resolveBackupPolicy(options);
  assertSourceBuckets(env, sources);
  const runTime = runStarted(run).getTime();

  const started = await step.do("start", async () => tools.now());
  const check = await step.do("check the backup bucket and storage", async () => {
    await onlyUnder(env.backupBucket, [OBJECTS_PREFIX, RUNS_PREFIX, DRILLS_PREFIX], "backup-bucket-not-ours", policy.pageSize);
    const sizes = await Promise.all(
      [env.backupBucket, env.scratchBucket, ...sources.map((s) => env.sourceBuckets[s]!)].map((bucket) =>
        measure(bucket, undefined, policy.pageSize),
      ),
    );
    const used = sizes.reduce((sum, size) => sum + size.bytes, 0);
    if (used > policy.storageCapBytes) {
      throw new BackupError(
        "storage-cap",
        `the buckets hold ${used} bytes, past the ${policy.storageCapBytes}-byte free-tier cap`,
      );
    }
    return { used };
  });

  let used = check.used;
  let writes = 0;
  const sourceResults: BackupOutput["sources"] = {};
  for (const source of sources) {
    const hashes: string[] = [];
    const total = { objects: 0, bytes: 0, copied: 0, copiedBytes: 0, skipped: 0 };
    let cursor: string | undefined;
    do {
      const page = hashes.length;
      const budget = { bytes: policy.storageCapBytes - used, writes: policy.maxWritesPerRun - writes };
      const done = await step.do(`copy ${source} page ${page}`, () =>
        copyPage(env.sourceBuckets[source]!, env.backupBucket, source, run, page, cursor, tools.hash, budget, {
          shaMetaKey: policy.shaMetaKey,
          pageSize: policy.pageSize,
        }),
      );
      used += done.copiedBytes + done.manifestBytes;
      writes += done.copied + 1;
      hashes.push(done.hash);
      total.objects += done.objects;
      total.bytes += done.bytes;
      total.copied += done.copied;
      total.copiedBytes += done.copiedBytes;
      total.skipped += done.skipped;
      cursor = done.cursor ?? undefined;
    } while (cursor);
    sourceResults[source] = { ...total, pages: hashes.length, hash: await rollUp(hashes) };
  }

  const schemaBudget = { bytes: policy.storageCapBytes - used, writes: policy.maxWritesPerRun - writes };
  const schemaStep = await step.do("copy the database schema", async () => {
    const read = await readSchema(env.db, {
      derivedTables: policy.derivedTables,
      derivedMode: policy.derivedMode,
      markerTable: policy.markerTable,
      pageSize: policy.pageSize,
    });
    const schemaText = JSON.stringify(read);
    const bytes = utf8ByteLength(schemaText);
    assertPutBudget(bytes, schemaBudget, "schema");
    await env.backupBucket.put(schemaKey(run), schemaText, {
      httpMetadata: { contentType: "application/json" },
    });
    return { schema: read, bytes };
  });
  used += schemaStep.bytes;
  writes += 1;
  const schema = schemaStep.schema.tables;
  const sequences = await step.do("read database sequences", () =>
    readSequences(env.db, {
      markerTable: policy.markerTable,
      allowedTables: schema.filter((table) => !table.derived).map((table) => table.name),
    }),
  );

  const tables: TableRecord[] = [];
  for (const plan of schema.filter((table) => !table.derived)) {
    const tableBudget = { bytes: policy.storageCapBytes - used, writes: policy.maxWritesPerRun - writes };
    const dumped = await step.do(`copy table ${plan.name}`, async () => {
      let writtenBytes = 0;
      let writtenWrites = 0;
      const result = await dumpTable(
        env.db,
        plan,
        async (text, page) => {
          const pageBytes = utf8ByteLength(text);
          assertPutBudget(
            pageBytes,
            { bytes: tableBudget.bytes - writtenBytes, writes: tableBudget.writes - writtenWrites },
            `table ${plan.name} page ${page}`,
          );
          await env.backupBucket.put(tablePageKey(run, plan.name, page), text, {
            httpMetadata: { contentType: "application/x-ndjson" },
          });
          writtenBytes += pageBytes;
          writtenWrites += 1;
        },
        policy.pageSize,
      );
      return { ...result, writtenBytes, writtenWrites };
    });
    used += dumped.writtenBytes;
    writes += dumped.writtenWrites;
    tables.push({ name: plan.name, rows: dumped.rows, pages: dumped.pages, hash: dumped.hash });
  }

  await step.do("verify database consistency", async () => {
    await verifyBackupConsistency(
      env.db,
      env.backupBucket,
      run,
      schemaStep.schema,
      tables,
      {
        derivedTables: policy.derivedTables,
        derivedMode: policy.derivedMode,
        markerTable: policy.markerTable,
        pageSize: policy.pageSize,
      },
      sequences,
    );
    return true;
  });

  const summary: RunSummary = {
    version: 1,
    run,
    sources: Object.fromEntries(
      sources.map((s) => [
        s,
        {
          objects: sourceResults[s]!.objects,
          bytes: sourceResults[s]!.bytes,
          pages: sourceResults[s]!.pages,
          hash: sourceResults[s]!.hash,
        },
      ]),
    ),
    tables,
    sequences,
  };
  const summaryBudget = { bytes: policy.storageCapBytes - used, writes: policy.maxWritesPerRun - writes };
  const summaryBytes = await step.do("write the summary", async () => {
    const summaryText = JSON.stringify(summary);
    const bytes = utf8ByteLength(summaryText);
    assertPutBudget(bytes, summaryBudget, "summary");
    await env.backupBucket.put(summaryKey(run), summaryText, {
      httpMetadata: { contentType: "application/json" },
    });
    return bytes;
  });
  used += summaryBytes;
  writes += 1;
  const pruned = await step.do("prune old runs", () =>
    pruneRuns(env.backupBucket, run, runTime, policy),
  );
  const finished = await step.do("finish", async () => tools.now());
  return {
    action: "backup",
    run,
    ok: true,
    sources: sourceResults,
    d1: {
      tables: tables.length,
      rows: tables.reduce((sum, table) => sum + table.rows, 0),
      derived: schema.length - tables.length,
      hash: await rollUp(tables.map((table) => table.hash)),
    },
    storage: { usedBytes: used, capBytes: policy.storageCapBytes },
    pruned,
    seconds: seconds(started, finished),
  };
}

async function runIds(backup: BackupR2BucketLike, pageSize: number): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const listed = await backup.list({ prefix: RUNS_PREFIX, delimiter: "/", cursor, limit: pageSize });
    for (const prefix of listed.delimitedPrefixes ?? []) {
      const id = prefix.slice(RUNS_PREFIX.length, -1);
      if (RUN_ID_RE.test(id)) ids.push(id);
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return ids.sort().reverse();
}

/**
 * Deletes run folders older than `keepDays`, always retaining the newest `keepRuns`
 * finished runs and `current`. Never deletes immutable copies under `objects/`.
 */
export async function pruneRuns(
  backup: BackupR2BucketLike,
  current: string,
  now: number = runStarted(current).getTime(),
  policyOverrides: Partial<BackupPolicy> = {},
): Promise<number> {
  const policy = resolveBackupPolicy(policyOverrides);
  const ids = await runIds(backup, policy.pageSize);
  const finished = new Set<string>();
  for (const id of ids) {
    if (finished.size < policy.keepRuns && (await backup.head(summaryKey(id)))) {
      finished.add(id);
    }
  }
  let pruned = 0;
  for (const id of ids) {
    if (id === current || finished.has(id) || now - runStarted(id).getTime() < policy.keepDays * 86_400_000) {
      continue;
    }
    await deleteUnder(backup, runPrefix(id), policy.pageSize);
    pruned += 1;
  }
  return pruned;
}

async function chooseRun(backup: BackupR2BucketLike, pageSize: number, wanted?: string): Promise<RunSummary> {
  for (const id of wanted ? [wanted] : await runIds(backup, pageSize)) {
    const summary = await backup.get(summaryKey(id));
    if (summary && "json" in summary) {
      return summary.json<RunSummary>();
    }
  }
  throw new BackupError(
    "no-run",
    wanted ? "that run did not finish or was pruned" : "the backup bucket holds no finished run",
  );
}

interface Target {
  readonly bucket: BackupR2BucketLike;
  readonly key: (key: string) => string;
}

interface Targets {
  readonly buckets: Partial<Record<string, Target>>;
  readonly db: BackupD1DatabaseLike | null;
}

export interface RestoreOutput {
  readonly action: "drill" | "restore";
  readonly run: string;
  readonly ok: boolean;
  readonly sources: Partial<
    Record<
      string,
      {
        readonly expected: SourceRecord;
        readonly restored: { readonly objects: number; readonly bytes: number; readonly hash: string };
        readonly failed: number;
      }
    >
  >;
  readonly d1: {
    readonly tables: number;
    readonly expectedRows: number;
    readonly restoredRows: number;
    readonly mismatched: string[];
    readonly mismatchedSequences: string[];
    readonly derived: number;
    readonly expectedHash: string;
    readonly restoredHash: string;
  } | null;
  readonly seconds: { readonly restore: number; readonly total: number };
  readonly cleanedUp: boolean;
}

async function restoreBuckets(
  env: BackupEnv,
  step: BackupStep,
  summary: RunSummary,
  targets: Targets,
  sources: readonly string[],
  policy: BackupPolicy,
): Promise<RestoreOutput["sources"]> {
  const out: RestoreOutput["sources"] = {};
  for (const source of sources) {
    const target = targets.buckets[source];
    if (!target) continue;
    const expected = summary.sources[source];
    if (!expected) {
      throw new BackupError("bad-manifest", `run summary is missing source '${source}'`);
    }
    const hashes: string[] = [];
    let objects = 0;
    let bytes = 0;
    let failed = 0;
    for (let page = 0; page < expected.pages; page += 1) {
      const done = await step.do(`restore ${source} page ${page}`, () =>
        restorePage(env.backupBucket, target.bucket, target.key, source, summary.run, page, {
          shaMetaKey: policy.shaMetaKey,
        }),
      );
      objects += done.objects;
      bytes += done.bytes;
      failed += done.failed;
      hashes.push(done.hash);
    }
    out[source] = { expected, restored: { objects, bytes, hash: await rollUp(hashes) }, failed };
  }
  return out;
}

async function schemaOf(env: BackupEnv, run: string): Promise<Schema> {
  const object = await env.backupBucket.get(schemaKey(run));
  if (!object || !("json" in object)) {
    throw new BackupError("schema-missing", "the run's database schema is missing");
  }
  return object.json<Schema>();
}

async function restoreDatabase(
  env: BackupEnv,
  step: BackupStep,
  summary: RunSummary,
  db: BackupD1DatabaseLike,
  policy: BackupPolicy,
): Promise<NonNullable<RestoreOutput["d1"]>> {
  const tables = await step.do("restore the database schema", async () => {
    const schema = await schemaOf(env, summary.run);
    if (
      policy.derivedMode !== "external-rebuild" &&
      schema.tables.some((plan) => plan.derived && plan.derivedRebuild?.kind !== "fts5")
    ) {
      throw new BackupError(
        "unsupported-derived-table",
        "a derived table has no supported rebuild rule",
      );
    }
    await createTables(db, schema.entries);
    return schema.tables;
  });
  const recorded = new Map(summary.tables.map((table) => [table.name, table]));
  const copied = tables.filter((plan) => !plan.derived);
  const derived = tables.filter((plan) => plan.derived);
  const groups = groupRestoreTables(copied);
  const usedLower = new Set(tables.map((plan) => plan.name.toLowerCase()));
  let stageCounter = 0;

  for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
    const group = groups[groupIndex]!;
    if (!group.staged) {
      for (const plan of group.tables) {
        const pages = recorded.get(plan.name)?.pages ?? 0;
        for (let page = 0; page < pages; page += 1) {
          await step.do(`restore table ${plan.name} page ${page}`, async () => {
            const object = await env.backupBucket.get(tablePageKey(summary.run, plan.name, page));
            if (!object || !("text" in object)) {
              throw new BackupError("rows-missing", `page ${page} of a copied table is missing`);
            }
            return restoreRows(db, plan as TablePlan, await object.text());
          });
        }
      }
      continue;
    }

    const stagedItems = group.tables.map((plan) => {
      const stageName = stageTableName(stageCounter, usedLower);
      stageCounter += 1;
      usedLower.add(stageName.toLowerCase());
      return { plan, stageName };
    });

    await step.do(`prepare staged tables ${groupIndex}`, async () => {
      for (const item of stagedItems) {
        await createStageTable(db, item.stageName, item.plan);
      }
      return true;
    });

    for (const item of stagedItems) {
      const pages = recorded.get(item.plan.name)?.pages ?? 0;
      for (let page = 0; page < pages; page += 1) {
        await step.do(`stage table ${item.plan.name} page ${page}`, async () => {
          const object = await env.backupBucket.get(tablePageKey(summary.run, item.plan.name, page));
          if (!object || !("text" in object)) {
            throw new BackupError("rows-missing", `page ${page} of a copied table is missing`);
          }
          return restoreRowsToStage(db, item.stageName, item.plan, await object.text());
        });
      }
    }

    await step.do(`commit staged tables ${groupIndex}`, async () => {
      await commitStagedTables(db, stagedItems);
      return true;
    });
  }

  const expectedSequences = summary.sequences;
  if (expectedSequences && expectedSequences.length > 0) {
    await step.do("restore database sequences", async () => {
      await restoreSequences(db, expectedSequences);
      return expectedSequences.length;
    });
  }

  await step.do("restore indexes, triggers and views", async () => {
    await createRest(db, (await schemaOf(env, summary.run)).entries);
    return true;
  });

  if (derived.length > 0 && policy.derivedMode !== "external-rebuild") {
    await step.do("rebuild and verify derived tables", async () => {
      await rebuildDerivedTables(db, derived, { derivedMode: policy.derivedMode });
      return true;
    });
  }

  const read: { name: string; rows: number; hash: string }[] = [];
  for (const plan of copied) {
    read.push({
      name: plan.name,
      ...(await step.do(`read back table ${plan.name}`, () => dumpTable(db, plan as TablePlan, undefined, policy.pageSize))),
    });
  }
  const mismatched = copied
    .filter((plan, index) => {
      const want = recorded.get(plan.name);
      return !want || want.rows !== read[index]!.rows || want.hash !== read[index]!.hash;
    })
    .map((plan) => plan.name);

  const restoredSequences =
    expectedSequences !== undefined
      ? await step.do("read back database sequences", () =>
          readSequences(db, {
            markerTable: policy.markerTable,
            allowedTables: copied.map((plan) => plan.name),
          }),
        )
      : [];
  const mismatchedSequences =
    expectedSequences !== undefined ? diffSequences(expectedSequences, restoredSequences) : [];

  return {
    tables: read.length,
    expectedRows: summary.tables.reduce((sum, table) => sum + table.rows, 0),
    restoredRows: read.reduce((sum, table) => sum + table.rows, 0),
    mismatched,
    mismatchedSequences,
    derived: tables.length - copied.length,
    expectedHash: await rollUp(summary.tables.map((table) => table.hash)),
    restoredHash: await rollUp(read.map((table) => table.hash)),
  };
}

async function restoreInto(
  env: BackupEnv,
  step: BackupStep,
  summary: RunSummary,
  targets: Targets,
  tools: BackupTools,
  sources: readonly string[],
  policy: BackupPolicy,
): Promise<Omit<RestoreOutput, "action" | "seconds" | "cleanedUp"> & { restoredAt: number }> {
  const sourceOut = await restoreBuckets(env, step, summary, targets, sources, policy);
  const d1 = targets.db ? await restoreDatabase(env, step, summary, targets.db, policy) : null;
  const restoredAt = await step.do("restored", async () => tools.now());
  const sourcesOk = sources.every((source) => {
    const s = sourceOut[source];
    if (!targets.buckets[source]) return true;
    return (
      s !== undefined &&
      s.failed === 0 &&
      s.restored.objects === s.expected.objects &&
      s.restored.bytes === s.expected.bytes &&
      s.restored.hash === s.expected.hash
    );
  });
  const d1Ok =
    d1 === null ||
    (d1.mismatched.length === 0 &&
      d1.mismatchedSequences.length === 0 &&
      d1.tables === summary.tables.length &&
      d1.expectedHash === d1.restoredHash);
  return { run: summary.run, ok: sourcesOk && d1Ok, sources: sourceOut, d1, restoredAt };
}

/**
 * Restores a finished run into scratch R2 + scratch D1, verifies every count
 * and SHA-256 hash, cleans up both scratch targets, and writes a dated drill
 * record under `drills/`.
 */
export async function runDrill(
  env: BackupEnv,
  step: BackupStep,
  wanted: string | undefined,
  tools: BackupTools,
  options: BackupRunOptions,
): Promise<RestoreOutput> {
  const sources = validateSources(options.sources);
  const policy = resolveBackupPolicy(options);
  assertSourceBuckets(env, sources);

  const started = await step.do("start", async () => tools.now());
  const summary = await step.do("choose the run", () => chooseRun(env.backupBucket, policy.pageSize, wanted));
  await step.do("prepare the scratch copies", async () => {
    await onlyUnder(env.scratchBucket, [DRILL_PREFIX], "scratch-bucket-not-ours", policy.pageSize);
    const objects = sources.reduce((sum, source) => sum + (summary.sources[source]?.objects ?? 0), 0);
    const bytes = sources.reduce((sum, source) => sum + (summary.sources[source]?.bytes ?? 0), 0);
    const sizes = await Promise.all(
      [env.backupBucket, ...sources.map((s) => env.sourceBuckets[s]!)].map((bucket) =>
        measure(bucket, undefined, policy.pageSize),
      ),
    );
    const used = sizes.reduce((sum, size) => sum + size.bytes, 0);
    if (used + bytes > policy.storageCapBytes) {
      throw new BackupError(
        "storage-cap",
        `restoring ${bytes} bytes beside the ${used} stored would pass the free-tier storage cap`,
      );
    }
    if (objects > policy.maxWritesPerRun) {
      throw new BackupError("write-cap", `restoring ${objects} objects would pass the write cap`);
    }
    const tables = await userTables(env.scratchDb);
    if (tables.length > 0 && !tables.includes(policy.markerTable)) {
      throw new BackupError(
        "scratch-database-not-ours",
        `the scratch database holds ${tables.length} tables and no drill marker`,
      );
    }
    await deleteUnder(env.scratchBucket, DRILL_PREFIX, policy.pageSize);
    await dropAll(env.scratchDb);
    await env.scratchDb.prepare(`CREATE TABLE ${quoteSqlIdentifier(policy.markerTable)} (run TEXT NOT NULL)`).run();
    return true;
  });

  const buckets = Object.fromEntries(
    sources.map((source) => [
      source,
      { bucket: env.scratchBucket, key: (key: string) => drillKey(source, key) },
    ]),
  ) as Record<string, Target>;

  const result = await restoreInto(
    env,
    step,
    summary,
    { buckets, db: env.scratchDb },
    tools,
    sources,
    policy,
  );
  const cleanedUp = await step.do("empty the scratch copies", async () => {
    await deleteUnder(env.scratchBucket, DRILL_PREFIX, policy.pageSize);
    await dropAll(env.scratchDb);
    return (await isEmpty(env.scratchBucket)) && (await userTables(env.scratchDb)).length === 0;
  });
  const finished = await step.do("finish", async () => tools.now());
  const { restoredAt, ...rest } = result;
  const output: RestoreOutput = {
    action: "drill",
    ...rest,
    ok: rest.ok && cleanedUp,
    seconds: { restore: seconds(started, restoredAt), total: seconds(started, finished) },
    cleanedUp,
  };
  await step.do("record the drill", async () => {
    await env.backupBucket.put(
      drillRecordKey(finished),
      JSON.stringify({ finished: new Date(finished).toISOString(), ...output }),
      { httpMetadata: { contentType: "application/json" } },
    );
    return true;
  });
  return output;
}

/** Restores selected parts into empty target buckets or database. Refuses non-empty targets. */
export async function runRestore(
  env: BackupEnv,
  step: BackupStep,
  wanted: string,
  only: readonly string[],
  tools: BackupTools,
  options: BackupRunOptions,
): Promise<RestoreOutput> {
  const sources = validateSources(options.sources);
  const policy = resolveBackupPolicy(options);
  assertSourceBuckets(env, sources);

  const started = await step.do("start", async () => tools.now());
  const summary = await step.do("choose the run", () => chooseRun(env.backupBucket, policy.pageSize, wanted));
  await step.do("check every target is empty", async () => {
    for (const source of sources) {
      if (only.includes(source) && !(await isEmpty(env.sourceBuckets[source]!))) {
        throw new BackupError(
          "target-not-empty",
          `the ${source} bucket is not empty; a restore only fills an empty one`,
        );
      }
    }
    if (only.includes("d1") && (await userTables(env.db)).length > 0) {
      throw new BackupError("target-not-empty", "the database is not empty; a restore only fills an empty one");
    }
    return true;
  });

  const buckets = Object.fromEntries(
    sources
      .filter((source) => only.includes(source))
      .map((source) => [source, { bucket: env.sourceBuckets[source]!, key: (key: string) => key }]),
  );
  const result = await restoreInto(
    env,
    step,
    summary,
    { buckets, db: only.includes("d1") ? env.db : null },
    tools,
    sources,
    policy,
  );
  const finished = await step.do("finish", async () => tools.now());
  const { restoredAt, ...rest } = result;
  return {
    action: "restore",
    ...rest,
    seconds: { restore: seconds(started, restoredAt), total: seconds(started, finished) },
    cleanedUp: false,
  };
}

/** Dispatches a backup, restore drill, or empty-target restore. */
export function runBackupWorkflow(
  env: BackupEnv,
  step: BackupStep,
  params: BackupParams,
  run: string,
  tools: BackupTools,
  options: BackupRunOptions,
): Promise<BackupOutput | RestoreOutput> {
  if (params.action === "drill") return runDrill(env, step, params.run, tools, options);
  if (params.action === "restore") return runRestore(env, step, params.run, params.only, tools, options);
  return runBackup(env, step, run, tools, options);
}
