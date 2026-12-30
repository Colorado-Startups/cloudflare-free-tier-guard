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

  it("restores parent/child tables when parent key uses a standalone CREATE UNIQUE INDEX without replaying triggers (#30)", async () => {
    const b = getEnv();
    await b.db.prepare("CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT NOT NULL)").run();
    await b.db.prepare("CREATE TABLE accounts (id INTEGER PRIMARY KEY, code TEXT NOT NULL)").run();
    await b.db.prepare("CREATE UNIQUE INDEX idx_accounts_code ON accounts(code)").run();
    await b.db
      .prepare("CREATE TABLE invoices (id INTEGER PRIMARY KEY, account_code TEXT NOT NULL REFERENCES accounts(code))")
      .run();
    await b.db
      .prepare("CREATE TRIGGER trg_invoice_audit AFTER INSERT ON invoices BEGIN INSERT INTO audit_log (note) VALUES (NEW.account_code); END")
      .run();
    await b.db.prepare("INSERT INTO accounts (id, code) VALUES (1, 'ACME')").run();
    await b.db.prepare("INSERT INTO invoices (id, account_code) VALUES (10, 'ACME')").run();

    const tools = { hash: digestBody, now: () => Date.parse("2026-12-01T00:00:00.000Z") };
    const opts = { sources: ["files"] };
    const backed = await runBackup(b, directStep, "20261201T000000Z-uirq", tools, opts);
    const drill = await runDrill(b, directStep, backed.run, tools, opts);
    expect(drill.ok).toBe(true);
    expect(drill.d1?.mismatched).toEqual([]);

    await dropAll(b.db);
    const restored = await runRestore(b, directStep, backed.run, ["d1"], tools, opts);
    expect(restored.ok).toBe(true);
    const audits = await b.db.prepare("SELECT COUNT(*) AS n FROM audit_log").all<{ n: number }>();
    expect(audits.results?.[0]?.n).toBe(1);
  });

  it("restores self-referencing and cyclic FK tables with pageSize 1 via SCC staging (#31)", async () => {
    const b = getEnv();
    await b.db
      .prepare("CREATE TABLE nodes (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES nodes(id), label TEXT NOT NULL)")
      .run();
    await b.db.batch([
      b.db.prepare("PRAGMA defer_foreign_keys = true"),
      b.db.prepare("INSERT INTO nodes (id, parent_id, label) VALUES (1, 2, 'child-first')"),
      b.db.prepare("INSERT INTO nodes (id, parent_id, label) VALUES (2, NULL, 'root-second')"),
    ]);

    const tools = { hash: digestBody, now: () => Date.parse("2026-12-01T00:00:00.000Z") };
    const opts = { sources: ["files"], pageSize: 1 };
    const backed = await runBackup(b, directStep, "20261201T000000Z-self", tools, opts);
    const drill = await runDrill(b, directStep, backed.run, tools, opts);
    expect(drill.ok).toBe(true);
    expect(drill.d1?.mismatched).toEqual([]);

    await dropAll(b.db);
    const restored = await runRestore(b, directStep, backed.run, ["d1"], tools, opts);
    expect(restored.ok).toBe(true);
    const nodes = await b.db.prepare("SELECT id, parent_id, label FROM nodes ORDER BY id").all<{ id: number; parent_id: number | null; label: string }>();
    expect(nodes.results).toEqual([
      { id: 1, parent_id: 2, label: "child-first" },
      { id: 2, parent_id: null, label: "root-second" },
    ]);

    // Multi-table FK cycle across teams <-> members with pageSize 1.
    await dropAll(b.db);
    await b.db.prepare("CREATE TABLE teams (id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL REFERENCES members(id))").run();
    await b.db.prepare("CREATE TABLE members (id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL REFERENCES teams(id))").run();
    await b.db.batch([
      b.db.prepare("PRAGMA defer_foreign_keys = true"),
      b.db.prepare("INSERT INTO teams (id, lead_id) VALUES (1, 10), (2, 20)"),
      b.db.prepare("INSERT INTO members (id, team_id) VALUES (10, 1), (20, 2)"),
    ]);
    const cycBacked = await runBackup(b, directStep, "20261201T000000Z-cyc", tools, opts);
    const cycDrill = await runDrill(b, directStep, cycBacked.run, tools, opts);
    expect(cycDrill.ok).toBe(true);
    expect(cycDrill.d1?.mismatched).toEqual([]);

    await dropAll(b.db);
    const cycRestored = await runRestore(b, directStep, cycBacked.run, ["d1"], tools, opts);
    expect(cycRestored.ok).toBe(true);
    expect((await b.db.prepare("SELECT id, lead_id FROM teams ORDER BY id").all()).results).toEqual([
      { id: 1, lead_id: 10 },
      { id: 2, lead_id: 20 },
    ]);
    expect((await b.db.prepare("SELECT id, team_id FROM members ORDER BY id").all()).results).toEqual([
      { id: 10, team_id: 1 },
      { id: 20, team_id: 2 },
    ]);
  });

  it("rebuilds and verifies external-content FTS5 tables on drill and restore, and rejects unsupported derived tables (#32)", async () => {
    const b = getEnv();
    await b.db.prepare("CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL)").run();
    await b.db
      .prepare("CREATE VIRTUAL TABLE docs_fts USING fts5(title, body, content='docs', content_rowid='id')")
      .run();
    await b.db
      .prepare("CREATE TRIGGER docs_ai AFTER INSERT ON docs BEGIN INSERT INTO docs_fts(rowid, title, body) VALUES (new.id, new.title, new.body); END")
      .run();
    await b.db.prepare("INSERT INTO docs (id, title, body) VALUES (1, 'Denver Guide', 'Colorado startup resources')").run();

    const tools = { hash: digestBody, now: () => Date.parse("2026-12-01T00:00:00.000Z") };
    const opts = { sources: ["files"], derivedTables: ["docs_fts"] };
    const backed = await runBackup(b, directStep, "20261201T000000Z-fts1", tools, opts);
    expect(backed.d1.derived).toBe(1);

    // Intercept right before scratch cleanup to verify real MATCH queries work inside runDrill.
    let drillMatchRows: { id: number; title: string }[] = [];
    const inspectDrillStep: BackupStep = {
      async do<T>(name: string, fn: () => Promise<T>): Promise<T> {
        if (name === "empty the scratch copies") {
          const res = await b.scratchDb
            .prepare("SELECT d.id, d.title FROM docs_fts JOIN docs d ON d.id = docs_fts.rowid WHERE docs_fts MATCH 'colorado'")
            .all<{ id: number; title: string }>();
          drillMatchRows = [...(res.results ?? [])];
        }
        return fn();
      },
    };
    const drill = await runDrill(b, inspectDrillStep, backed.run, tools, opts);
    expect(drill.ok).toBe(true);
    expect(drillMatchRows).toEqual([{ id: 1, title: "Denver Guide" }]);

    await dropAll(b.db);
    const restored = await runRestore(b, directStep, backed.run, ["d1"], tools, opts);
    expect(restored.ok).toBe(true);
    const restoredMatch = await b.db
      .prepare("SELECT d.id, d.title FROM docs_fts JOIN docs d ON d.id = docs_fts.rowid WHERE docs_fts MATCH 'colorado'")
      .all<{ id: number; title: string }>();
    expect(restoredMatch.results).toEqual([{ id: 1, title: "Denver Guide" }]);

    // Reject contentless FTS5, internal-content FTS5, and regular tables listed as derived.
    await dropAll(b.db);
    await b.db.prepare("CREATE VIRTUAL TABLE no_content_fts USING fts5(title, content='')").run();
    await expect(
      runBackup(b, directStep, "20261201T000000Z-fts2", tools, { sources: ["files"], derivedTables: ["no_content_fts"] }),
    ).rejects.toThrow("unsupported-derived-table");

    await dropAll(b.db);
    await b.db.prepare("CREATE VIRTUAL TABLE internal_fts USING fts5(title)").run();
    await expect(
      runBackup(b, directStep, "20261201T000000Z-fts3", tools, { sources: ["files"], derivedTables: ["internal_fts"] }),
    ).rejects.toThrow("unsupported-derived-table");

    await dropAll(b.db);
    await b.db.prepare("CREATE TABLE plain_table (id INTEGER PRIMARY KEY)").run();
    await expect(
      runBackup(b, directStep, "20261201T000000Z-fts4", tools, { sources: ["files"], derivedTables: ["plain_table"] }),
    ).rejects.toThrow("unsupported-derived-table");
  });

  it("preserves and verifies sqlite_sequence high-water marks for AUTOINCREMENT tables (#33)", async () => {
    const b = getEnv();
    await b.db.prepare("CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL)").run();
    await b.db.prepare("INSERT INTO events (id, label) VALUES (1, 'first')").run();
    await b.db.prepare("INSERT INTO events (id, label) VALUES (50, 'peak')").run();
    await b.db.prepare("DELETE FROM events WHERE id = 50").run();

    // Also test an AUTOINCREMENT table where every row was deleted before backup.
    await b.db.prepare("CREATE TABLE emptied (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL)").run();
    await b.db.prepare("INSERT INTO emptied (id, label) VALUES (25, 'gone')").run();
    await b.db.prepare("DELETE FROM emptied WHERE id = 25").run();

    const tools = { hash: digestBody, now: () => Date.parse("2026-12-01T00:00:00.000Z") };
    const opts = { sources: ["files"] };
    const backed = await runBackup(b, directStep, "20261201T000000Z-seq1", tools, opts);
    const summaryObj = await b.backupBucket.get(summaryKey(backed.run));
    if (!summaryObj || !("json" in summaryObj)) {
      throw new Error("summary.json missing");
    }
    const summary = await summaryObj.json<{ sequences?: { name: string; seq: number }[] }>();
    expect(summary.sequences).toEqual([
      { name: "emptied", seq: 25 },
      { name: "events", seq: 50 },
    ]);

    // Positive drill verifies sequence values match before cleanup.
    let scratchSeqs: unknown[] = [];
    const inspectSeqStep: BackupStep = {
      async do<T>(name: string, fn: () => Promise<T>): Promise<T> {
        if (name === "empty the scratch copies") {
          const res = await b.scratchDb.prepare("SELECT name, seq FROM sqlite_sequence ORDER BY name").all();
          scratchSeqs = [...(res.results ?? [])];
        }
        return fn();
      },
    };
    const drill = await runDrill(b, inspectSeqStep, backed.run, tools, opts);
    expect(drill.ok).toBe(true);
    expect(drill.d1?.mismatched).toEqual([]);
    expect(drill.d1?.mismatchedSequences).toEqual([]);
    expect(scratchSeqs).toEqual([
      { name: "emptied", seq: 25 },
      { name: "events", seq: 50 },
    ]);

    // Negative drill detects corrupted sqlite_sequence before read-back verification.
    const tamperSeqStep: BackupStep = {
      async do<T>(name: string, fn: () => Promise<T>): Promise<T> {
        if (name === "read back database sequences") {
          await b.scratchDb.prepare("UPDATE sqlite_sequence SET seq = 1 WHERE name = 'events'").run();
        }
        return fn();
      },
    };
    const tamperedDrill = await runDrill(b, tamperSeqStep, backed.run, tools, opts);
    expect(tamperedDrill.ok).toBe(false);
    expect(tamperedDrill.d1?.mismatchedSequences).toEqual(["events"]);

    // Restore into empty DB preserves IDs 51 and 26 on next insert.
    await dropAll(b.db);
    const restored = await runRestore(b, directStep, backed.run, ["d1"], tools, opts);
    expect(restored.ok).toBe(true);
    expect(restored.d1?.mismatchedSequences).toEqual([]);

    await b.db.prepare("INSERT INTO events (label) VALUES ('next')").run();
    const nextEvent = await b.db.prepare("SELECT id, label FROM events ORDER BY id").all();
    expect(nextEvent.results).toEqual([
      { id: 1, label: "first" },
      { id: 51, label: "next" },
    ]);

    await b.db.prepare("INSERT INTO emptied (label) VALUES ('after-empty')").run();
    const nextEmptied = await b.db.prepare("SELECT id, label FROM emptied ORDER BY id").all();
    expect(nextEmptied.results).toEqual([{ id: 26, label: "after-empty" }]);
  });

  it("supports opt-in external-rebuild mode for internal-content FTS5 and companion tracking tables (#69)", async () => {
    const b = getEnv();
    await b.db.prepare("CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL)").run();
    await b.db
      .prepare("CREATE VIRTUAL TABLE docs_fts USING fts5(doc_id UNINDEXED, title, body)")
      .run();
    await b.db
      .prepare(
        "CREATE TABLE fts_index_state (doc_id INTEGER PRIMARY KEY REFERENCES docs(id), indexed_at TEXT NOT NULL)",
      )
      .run();
    await b.db.prepare("CREATE INDEX idx_fts_state_at ON fts_index_state(indexed_at)").run();
    await b.db
      .prepare("CREATE TABLE fts_cursor (scope TEXT PRIMARY KEY, cursor TEXT) WITHOUT ROWID")
      .run();
    await b.db
      .prepare("INSERT INTO docs (id, title, body) VALUES (1, 'Boulder Guide', 'Colorado startup handbook')")
      .run();
    await b.db
      .prepare("INSERT INTO docs_fts (doc_id, title, body) VALUES (1, 'Boulder Guide', 'Colorado startup handbook')")
      .run();
    await b.db
      .prepare("INSERT INTO fts_index_state (doc_id, indexed_at) VALUES (1, '2026-12-01T00:00:00Z')")
      .run();
    await b.db
      .prepare("INSERT INTO fts_cursor (scope, cursor) VALUES ('docs', '1')")
      .run();

    const tools = { hash: digestBody, now: () => Date.parse("2026-12-01T00:00:00.000Z") };
    const derivedTables = ["docs_fts", "fts_index_state", "fts_cursor"];

    // Default mode stays fail-closed for internal-content FTS5 and companion tables.
    await expect(
      runBackup(b, directStep, "20261201T000000Z-ext0", tools, {
        sources: ["files"],
        derivedTables,
      }),
    ).rejects.toThrow("unsupported-derived-table");

    // Opt-in external-rebuild backs up only non-derived tables and succeeds.
    const extOpts = {
      sources: ["files"],
      derivedTables,
      derivedMode: "external-rebuild" as const,
    };
    const backed = await runBackup(b, directStep, "20261201T000000Z-ext1", tools, extOpts);
    expect(backed.ok).toBe(true);
    expect(backed.d1.tables).toBe(1);
    expect(backed.d1.derived).toBe(3);
    expect(backed.d1.rows).toBe(1);

    // Drill creates derived tables empty in scratchDb without invoking FTS5 rebuild.
    let scratchCounts = { fts: -1, state: -1, cursor: -1, docs: -1 };
    const inspectDrillStep: BackupStep = {
      async do<T>(name: string, fn: () => Promise<T>): Promise<T> {
        if (name === "empty the scratch copies") {
          const docs = await b.scratchDb.prepare("SELECT COUNT(*) AS n FROM docs").all<{ n: number }>();
          const fts = await b.scratchDb.prepare("SELECT COUNT(*) AS n FROM docs_fts").all<{ n: number }>();
          const state = await b.scratchDb
            .prepare("SELECT COUNT(*) AS n FROM fts_index_state")
            .all<{ n: number }>();
          const cursor = await b.scratchDb.prepare("SELECT COUNT(*) AS n FROM fts_cursor").all<{ n: number }>();
          scratchCounts = {
            docs: docs.results?.[0]?.n ?? -1,
            fts: fts.results?.[0]?.n ?? -1,
            state: state.results?.[0]?.n ?? -1,
            cursor: cursor.results?.[0]?.n ?? -1,
          };
        }
        return fn();
      },
    };
    const drill = await runDrill(b, inspectDrillStep, backed.run, tools, extOpts);
    expect(drill.ok).toBe(true);
    expect(drill.cleanedUp).toBe(true);
    expect(drill.d1?.mismatched).toEqual([]);
    expect(drill.d1?.derived).toBe(3);
    expect(scratchCounts).toEqual({ docs: 1, fts: 0, state: 0, cursor: 0 });

    // Default derivedMode refuses to drill or restore an external-rebuild snapshot before touching target DB.
    await expect(
      runDrill(b, directStep, backed.run, tools, { sources: ["files"], derivedTables }),
    ).rejects.toThrow("unsupported-derived-table");
    await dropAll(b.db);
    await expect(
      runRestore(b, directStep, backed.run, ["d1"], tools, { sources: ["files"], derivedTables }),
    ).rejects.toThrow("unsupported-derived-table");
    expect(await userTables(b.db)).toEqual([]);

    // Empty-target restore retry in external-rebuild mode succeeds without dropping anything.
    const restored = await runRestore(b, directStep, backed.run, ["d1"], tools, extOpts);
    expect(restored.ok).toBe(true);
    expect(restored.d1?.restoredHash).toBe(backed.d1.hash);
    expect(restored.d1?.derived).toBe(3);

    expect((await b.db.prepare("SELECT COUNT(*) AS n FROM docs_fts").all<{ n: number }>()).results?.[0]?.n).toBe(0);
    expect(
      (await b.db.prepare("SELECT COUNT(*) AS n FROM fts_index_state").all<{ n: number }>()).results?.[0]?.n,
    ).toBe(0);
    expect((await b.db.prepare("SELECT COUNT(*) AS n FROM fts_cursor").all<{ n: number }>()).results?.[0]?.n).toBe(0);

    // External indexer can populate internal-content FTS5 + companion state and query with MATCH.
    await b.db
      .prepare("INSERT INTO docs_fts (doc_id, title, body) VALUES (1, 'Boulder Guide', 'Colorado startup handbook')")
      .run();
    await b.db
      .prepare("INSERT INTO fts_index_state (doc_id, indexed_at) VALUES (1, '2026-12-02T00:00:00Z')")
      .run();
    const matched = await b.db
      .prepare("SELECT doc_id FROM docs_fts WHERE docs_fts MATCH 'handbook'")
      .all<{ doc_id: number }>();
    expect(matched.results).toEqual([{ doc_id: 1 }]);

    // Unlisted virtual tables still fail closed even when derivedMode is external-rebuild.
    await dropAll(b.db);
    await b.db.prepare("CREATE VIRTUAL TABLE unlisted_fts USING fts5(body)").run();
    await expect(
      runBackup(b, directStep, "20261201T000000Z-ext2", tools, extOpts),
    ).rejects.toThrow("unknown-virtual-table");

    // Default mode still rejects WITHOUT ROWID companion tables even when listed in derivedTables.
    await dropAll(b.db);
    await b.db.prepare("CREATE TABLE fts_cursor (scope TEXT PRIMARY KEY, cursor TEXT) WITHOUT ROWID").run();
    await expect(
      runBackup(b, directStep, "20261201T000000Z-ext3", tools, {
        sources: ["files"],
        derivedTables: ["fts_cursor"],
      }),
    ).rejects.toThrow("without-rowid");
  });
});
