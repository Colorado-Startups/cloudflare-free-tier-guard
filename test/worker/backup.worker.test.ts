// SPDX-License-Identifier: Apache-2.0
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  BackupError,
  deleteUnder,
  digestBody,
  dropAll,
  isEmpty,
  measure,
  pruneRuns,
  runBackup,
  runDrill,
  runRestore,
  summaryKey,
  userTables,
  type BackupD1DatabaseLike,
  type BackupEnv,
  type BackupR2BucketLike,
  type BackupStep,
} from "../../packages/backup/index.ts";

const directStep: BackupStep = {
  do: async <T>(_name: string, fn: () => Promise<T>): Promise<T> => fn(),
};

function getEnv(): BackupEnv {
  return {
    db: env.DB as unknown as BackupD1DatabaseLike,
    sourceBuckets: { files: env.SOURCE_BUCKET as unknown as BackupR2BucketLike },
    backupBucket: env.BACKUP_BUCKET as unknown as BackupR2BucketLike,
    scratchBucket: env.SCRATCH_BUCKET as unknown as BackupR2BucketLike,
    scratchDb: env.SCRATCH_DB as unknown as BackupD1DatabaseLike,
  };
}

async function clearAll(): Promise<void> {
  const b = getEnv();
  await dropAll(b.db);
  await dropAll(b.scratchDb);
  await deleteUnder(b.sourceBuckets.files!, "");
  await deleteUnder(b.backupBucket, "");
  await deleteUnder(b.scratchBucket, "");
}

async function seedSource(): Promise<void> {
  const b = getEnv();
  await b.db.prepare("CREATE TABLE parents (id INTEGER PRIMARY KEY, title TEXT NOT NULL)").run();
  await b.db
    .prepare("CREATE TABLE children (id TEXT PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parents(id), payload BLOB NOT NULL)")
    .run();
  await b.db.prepare("CREATE INDEX idx_children_parent ON children(parent_id)").run();
  await b.db.prepare("CREATE VIEW v_titles AS SELECT title FROM parents").run();
  await b.db.prepare("INSERT INTO parents (id, title) VALUES (1, 'Alpha'), (2, 'Beta')").run();
  await b.db
    .prepare("INSERT INTO children (id, parent_id, payload) VALUES ('c1', 1, ?)")
    .bind(new Uint8Array([1, 2, 3, 4]))
    .run();
  await b.sourceBuckets.files!.put("docs/readme.txt", "hello backup world", {
    httpMetadata: { contentType: "text/plain" },
    customMetadata: { tag: "v1" },
  });
}

describe("D1 + R2 backup Workflow in workerd", () => {
  beforeEach(async () => {
    await clearAll();
  });

  it("backs up FK-ordered D1 tables, BLOBs, views, and R2 objects with dedup on repeat run", async () => {
    await seedSource();
    const b = getEnv();
    const tools = { hash: digestBody, now: () => Date.parse("2026-12-01T00:00:00.000Z") };
    const opts = { sources: ["files"], keepDays: 35, keepRuns: 3 };

    const first = await runBackup(b, directStep, "20261201T000000Z-run1", tools, opts);
    expect(first.ok).toBe(true);
    expect(first.sources.files?.objects).toBe(1);
    expect(first.sources.files?.copied).toBe(1);
    expect(first.d1.tables).toBe(2);
    expect(first.d1.rows).toBe(3);

    const second = await runBackup(b, directStep, "20261202T000000Z-run2", tools, opts);
    expect(second.ok).toBe(true);
    expect(second.sources.files?.copied).toBe(0);
    expect(second.d1.hash).toBe(first.d1.hash);
  });

  it("runs a full SHA-256 restore drill into scratch bindings, records result, and cleans up", async () => {
    await seedSource();
    const b = getEnv();
    let tick = Date.parse("2026-12-01T00:00:00.000Z");
    const tools = { hash: digestBody, now: () => (tick += 1000) };
    const opts = { sources: ["files"] };

    const backed = await runBackup(b, directStep, "20261201T000000Z-drill1", tools, opts);
    const drill = await runDrill(b, directStep, backed.run, tools, opts);
    expect(drill.ok).toBe(true);
    expect(drill.cleanedUp).toBe(true);
    expect(drill.d1?.mismatched).toEqual([]);
    expect(drill.d1?.restoredRows).toBe(3);
    expect(drill.sources.files?.failed).toBe(0);
    expect(await isEmpty(b.scratchBucket)).toBe(true);
    expect(await userTables(b.scratchDb)).toEqual([]);

    const drillRecords = await b.backupBucket.list({ prefix: "drills/" });
    expect(drillRecords.objects.length).toBe(1);
  });

  it("refuses restore into non-empty target and succeeds into empty target", async () => {
    await seedSource();
    const b = getEnv();
    const tools = { hash: digestBody, now: () => Date.parse("2026-12-01T00:00:00.000Z") };
    const opts = { sources: ["files"] };

    const backed = await runBackup(b, directStep, "20261201T000000Z-rest1", tools, opts);
    await expect(runRestore(b, directStep, backed.run, ["d1"], tools, opts)).rejects.toThrow(BackupError);
    await expect(runRestore(b, directStep, backed.run, ["files"], tools, opts)).rejects.toThrow("target-not-empty");

    await dropAll(b.db);
    await deleteUnder(b.sourceBuckets.files!, "");
    const restored = await runRestore(b, directStep, backed.run, ["files", "d1"], tools, opts);
    expect(restored.ok).toBe(true);
    expect(restored.d1?.restoredHash).toBe(backed.d1.hash);
    expect(await userTables(b.db)).toContain("parents");
    expect(await userTables(b.db)).toContain("children");
  });

  it("enforces storageCapBytes and prunes old runs without deleting objects/", async () => {
    await seedSource();
    const b = getEnv();
    const tools = { hash: digestBody, now: () => Date.parse("2026-12-01T00:00:00.000Z") };

    await expect(
      runBackup(b, directStep, "20261201T000000Z-cap", tools, { sources: ["files"], storageCapBytes: 5 }),
    ).rejects.toThrow("storage-cap");

    await runBackup(b, directStep, "20260101T000000Z-old1", tools, { sources: ["files"], keepDays: 35, keepRuns: 2 });
    const latest = await runBackup(b, directStep, "20261201T000000Z-new1", tools, {
      sources: ["files"],
      keepDays: 35,
      keepRuns: 2,
    });
    expect(latest.pruned).toBe(0);
    const pruned = await pruneRuns(b.backupBucket, "20261201T000000Z-new1", Date.parse("2026-12-02T00:00:00.000Z"), {
      keepDays: 35,
      keepRuns: 1,
    });
    expect(pruned).toBe(1);
    const objects = await b.backupBucket.list({ prefix: "objects/" });
    expect(objects.objects.length).toBeGreaterThanOrEqual(1);
  });

  it("charges manifests, schema, row pages, and summary against R2 byte and write caps (#27)", async () => {
    await seedSource();
    const b = getEnv();
    const tools = { hash: digestBody, now: () => Date.parse("2026-12-01T00:00:00.000Z") };

    // Empty source bucket + tiny byte cap fails closed before writing summary.json.
    await deleteUnder(b.sourceBuckets.files!, "");
    await expect(
      runBackup(b, directStep, "20261201T000000Z-ecap", tools, {
        sources: ["files"],
        storageCapBytes: 10,
      }),
    ).rejects.toThrow("storage-cap");
    expect(await b.backupBucket.head(summaryKey("20261201T000000Z-ecap"))).toBeNull();

    // Tight write cap (2 writes cannot cover manifest + schema + 2 table pages + summary).
    await expect(
      runBackup(b, directStep, "20261201T000000Z-wcap", tools, {
        sources: ["files"],
        maxWritesPerRun: 2,
      }),
    ).rejects.toThrow("write-cap");
    expect(await b.backupBucket.head(summaryKey("20261201T000000Z-wcap"))).toBeNull();

    // Full backup reports exact serialized bytes across all written artifacts.
    await clearAll();
    await seedSource();
    const srcSize = await measure(b.sourceBuckets.files!);
    const backed = await runBackup(b, directStep, "20261201T000000Z-full", tools, { sources: ["files"] });
    const backupSize = await measure(b.backupBucket);
    expect(backed.storage.usedBytes).toBe(srcSize.bytes + backupSize.bytes);
  });

  it("backs up and restores a table with a declared non-unique rowid column across pages (#28)", async () => {
    const b = getEnv();
    await b.db.prepare("CREATE TABLE notes (rowid INTEGER NOT NULL, label TEXT NOT NULL)").run();
    await b.db
      .prepare("INSERT INTO notes (rowid, label) VALUES (1, 'a'), (1, 'b'), (1, 'c'), (2, 'd'), (2, 'e')")
      .run();
    const tools = { hash: digestBody, now: () => Date.parse("2026-12-01T00:00:00.000Z") };
    const opts = { sources: ["files"], pageSize: 2 };

    const backed = await runBackup(b, directStep, "20261201T000000Z-rowid", tools, opts);
    expect(backed.d1.rows).toBe(5);

    const drill = await runDrill(b, directStep, backed.run, tools, opts);
    expect(drill.ok).toBe(true);
    expect(drill.d1?.restoredRows).toBe(5);
    expect(drill.d1?.mismatched).toEqual([]);

    await dropAll(b.db);
    const restored = await runRestore(b, directStep, backed.run, ["d1"], tools, opts);
    expect(restored.ok).toBe(true);
    const rows = await b.db
      .prepare("SELECT rowid, label FROM notes ORDER BY _rowid_")
      .all<{ rowid: number; label: string }>();
    expect(rows.results).toEqual([
      { rowid: 1, label: "a" },
      { rowid: 1, label: "b" },
      { rowid: 1, label: "c" },
      { rowid: 2, label: "d" },
      { rowid: 2, label: "e" },
    ]);

    // Shadowing all three rowid aliases without an INTEGER PRIMARY KEY fails closed.
    await dropAll(b.db);
    await b.db.prepare("CREATE TABLE shadowed (rowid TEXT, _rowid_ TEXT, oid TEXT)").run();
    await expect(
      runBackup(b, directStep, "20261201T000000Z-shad", tools, opts),
    ).rejects.toThrow("without-rowid");
  });

  it("refuses to publish summary.json when concurrent parent/child writes produce an orphan (#29)", async () => {
    await seedSource();
    const b = getEnv();
    const tools = { hash: digestBody, now: () => Date.parse("2026-12-01T00:00:00.000Z") };
    const opts = { sources: ["files"] };

    const racingStep: BackupStep = {
      async do<T>(name: string, fn: () => Promise<T>): Promise<T> {
        const res = await fn();
        if (name === "copy table parents") {
          // Concurrent transaction inserts parent(3) and child('c2', 3) between table reads.
          await b.db.batch([
            b.db.prepare("INSERT INTO parents (id, title) VALUES (3, 'Gamma')"),
            b.db.prepare("INSERT INTO children (id, parent_id, payload) VALUES ('c2', 3, ?)").bind(new Uint8Array([9])),
          ]);
        }
        return res;
      },
    };

    await expect(
      runBackup(b, racingStep, "20261201T000000Z-race", tools, opts),
    ).rejects.toThrow("inconsistent-snapshot");
    expect(await b.backupBucket.head(summaryKey("20261201T000000Z-race"))).toBeNull();
    await expect(runDrill(b, directStep, "20261201T000000Z-race", tools, opts)).rejects.toThrow("no-run");
  });
});
