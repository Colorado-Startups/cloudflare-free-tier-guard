// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BACKUP_ERROR_CODES,
  BackupError,
  DEFAULT_BACKUP_POLICY,
  DERIVED_TABLE_MODES,
  assertValidDerivedMode,
  assertValidMarkerTable,
  backupConfigProblems,
  blobKey,
  copyPage,
  createBackupWorkflowStepAdapter,
  decodeValue,
  digestBody,
  encodeValue,
  groupRestoreTables,
  parseBackupParams,
  parseExternalContentFts5,
  parseManifest,
  rebuildDerivedTables,
  resolveBackupPolicy,
  runIdAt,
  runStarted,
  sha256Hex,
  utf8ByteLength,
  validateSources,
} from "../../dist/packages/backup/index.js";

test("policy defaults, source validation, and markerTable validation fail closed", () => {
  assert.equal(DEFAULT_BACKUP_POLICY.storageCapBytes, 9_000_000_000);
  assert.equal(DEFAULT_BACKUP_POLICY.maxWritesPerRun, 100_000);
  assert.ok(BACKUP_ERROR_CODES.includes("storage-cap"));
  assert.ok(BACKUP_ERROR_CODES.includes("inconsistent-snapshot"));
  assert.ok(BACKUP_ERROR_CODES.includes("target-not-empty"));
  assert.ok(BACKUP_ERROR_CODES.includes("unsupported-derived-table"));

  assert.deepEqual(validateSources(["files", "assets"]), ["files", "assets"]);
  assert.throws(() => validateSources([]), BackupError);
  assert.throws(() => validateSources(["d1"]), BackupError);
  assert.throws(() => validateSources(["files", "files"]), BackupError);
  assert.throws(() => validateSources(["BAD/NAME"]), BackupError);

  assert.equal(assertValidMarkerTable("backup_drill_scratch"), "backup_drill_scratch");
  assert.throws(() => assertValidMarkerTable("bad; DROP TABLE users"), BackupError);
  assert.throws(() => resolveBackupPolicy({ storageCapBytes: 0 }), BackupError);
  assert.throws(() => resolveBackupPolicy({ keepRuns: -1 }), BackupError);
  assert.throws(() => resolveBackupPolicy({ pageSize: 1.5 }), BackupError);
});

test("run IDs, keys, manifest parsing, BLOB encoding, and digestBody fallback", async () => {
  const id = runIdAt(new Date("2026-12-01T12:34:56.789Z"), "ABC-1234-xyz");
  assert.equal(id, "20261201T123456Z-abc1234x");
  assert.equal(runStarted(id).toISOString(), "2026-12-01T12:34:56.000Z");
  assert.throws(() => runStarted("not-a-run-id"), BackupError);

  assert.equal(blobKey("files", "etag-1", "a/b.pdf"), "objects/files/etag-1/a/b.pdf");
  assert.throws(() => blobKey("files", "bad/etag", "a.pdf"), BackupError);

  const hash = await sha256Hex("hello");
  const parsed = parseManifest(`${JSON.stringify({ k: "a.txt", e: "e1", n: 5, s: hash })}\n`);
  assert.deepEqual(parsed, [{ k: "a.txt", e: "e1", n: 5, s: hash }]);
  assert.throws(() => parseManifest(`${JSON.stringify({ k: "a", e: "e", n: 1, s: "bad" })}\n`), BackupError);

  const bytes = new Uint8Array([0, 1, 2, 255]);
  const encoded = encodeValue(bytes);
  assert.deepEqual(decodeValue(encoded), bytes);
  assert.equal(encodeValue(null), null);
  assert.equal(encodeValue(42), 42);
  assert.throws(() => encodeValue({ bad: true }), BackupError);

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("hello"));
      controller.close();
    },
  });
  assert.equal(await digestBody(stream), hash);
});

test("parseBackupParams and step adapter preserve RPC-safe direct step.do invocation", async () => {
  assert.deepEqual(parseBackupParams(undefined, ["files"]), { action: "backup" });
  assert.deepEqual(parseBackupParams({ action: "drill" }, ["files"]), { action: "drill" });
  assert.deepEqual(
    parseBackupParams({ action: "restore", run: "20261201T000000Z-abc", only: ["files", "d1", "files"] }, ["files"]),
    { action: "restore", run: "20261201T000000Z-abc", only: ["files", "d1"] },
  );
  assert.throws(() => parseBackupParams({ action: "restore", run: "20261201T000000Z", only: ["unknown"] }, ["files"]), BackupError);
  assert.throws(() => parseBackupParams({ action: "backup", extra: true }, ["files"]), BackupError);

  let calledWith = null;
  const stub = {
    do(name, config, fn) {
      calledWith = { name, config, receiver: this };
      return fn();
    },
  };
  const step = createBackupWorkflowStepAdapter(stub);
  assert.equal(await step.do("test-step", async () => 99), 99);
  assert.equal(calledWith.name, "test-step");
  assert.equal(calledWith.receiver, stub);
});

test("backupConfigProblems validates isolation, routes, crons, workflow name, and observability", () => {
  const primary = {
    name: "app-worker",
    r2_buckets: [{ binding: "FILES", bucket_name: "app-files" }],
    d1_databases: [{ binding: "DB", database_name: "app-db", database_id: "db-1" }],
  };
  const goodBackup = {
    name: "app-backup",
    workers_dev: false,
    preview_urls: false,
    r2_buckets: [
      { binding: "FILES", bucket_name: "app-files" },
      { binding: "BACKUP", bucket_name: "app-backups" },
      { binding: "SCRATCH", bucket_name: "app-scratch" },
    ],
    d1_databases: [
      { binding: "DB", database_name: "app-db", database_id: "db-1" },
      { binding: "SCRATCH_DB", database_name: "app-scratch-db", database_id: "db-2" },
    ],
    workflows: [{ name: "app-backup", class_name: "AppBackup" }],
    observability: { traces: { enabled: false }, logs: { invocation_logs: false } },
  };
  const opts = { sourceBuckets: ["FILES"], workflowClass: "AppBackup" };
  assert.deepEqual(backupConfigProblems(goodBackup, primary, opts), []);

  const withoutDbNames = {
    ...goodBackup,
    d1_databases: [
      { binding: "DB", database_id: "db-1" },
      { binding: "SCRATCH_DB", database_id: "db-2" },
    ],
  };
  assert.deepEqual(backupConfigProblems(withoutDbNames, primary, opts), []);

  const badBackup = {
    ...goodBackup,
    workers_dev: true,
    routes: ["example.com/*"],
    triggers: { crons: ["0 0 * * *"] },
    r2_buckets: [
      { binding: "FILES", bucket_name: "app-files" },
      { binding: "BACKUP", bucket_name: "app-files" },
      { binding: "SCRATCH", bucket_name: "app-files" },
    ],
    d1_databases: [
      { binding: "DB", database_name: "app-db", database_id: "db-1" },
      { binding: "SCRATCH_DB", database_name: "app-db", database_id: "db-1" },
    ],
    observability: { traces: { enabled: true }, logs: { invocation_logs: true } },
  };
  const problems = backupConfigProblems(badBackup, primary, opts);
  assert.ok(problems.some((p) => p.includes("BACKUP is one of the primary")));
  assert.ok(problems.some((p) => p.includes("SCRATCH_DB")));
  assert.ok(problems.some((p) => p.includes("workers.dev")));
  assert.ok(problems.some((p) => p.includes("no route")));
  assert.ok(problems.some((p) => p.includes("cron trigger")));
  assert.ok(problems.some((p) => p.includes("traces stay off")));
  assert.ok(problems.some((p) => p.includes("invocation logs stay off")));
});

test("copyPage charges serialized manifest UTF-8 bytes against storage budget (#27)", async () => {
  const objBytes = new TextEncoder().encode("hi");
  let puts = 0;
  const makeBucket = (objects) => ({
    async list() {
      return { objects, truncated: false };
    },
    async head() {
      return null;
    },
    async get() {
      return {
        key: "a.txt",
        size: objBytes.byteLength,
        etag: "etag1",
        body: new ReadableStream({
          start(c) {
            c.enqueue(objBytes);
            c.close();
          },
        }),
      };
    },
    async put(key, value) {
      puts += 1;
      const size = typeof value === "string" ? utf8ByteLength(value) : objBytes.byteLength;
      return { key, size, etag: "etag1" };
    },
    async delete() {},
  });

  const source = makeBucket([{ key: "a.txt", size: objBytes.byteLength, etag: "etag1" }]);
  const backup = makeBucket([]);

  // Object bytes (2) fit within budget (10), but manifest JSONL line exceeds remaining 8 bytes:
  // must fail closed BEFORE uploading any blobs so retries cannot overshoot.
  await assert.rejects(
    () =>
      copyPage(source, backup, "files", "20261201T000000Z-m1", 0, undefined, digestBody, {
        bytes: 10,
        writes: 5,
      }),
    (err) => err instanceof BackupError && err.code === "storage-cap",
  );
  assert.equal(puts, 0);

  // Generous budget succeeds and reports exact manifestBytes.
  const ok = await copyPage(source, backup, "files", "20261201T000000Z-m1", 0, undefined, digestBody, {
    bytes: 1_000,
    writes: 5,
  });
  assert.equal(ok.copiedBytes, 2);
  assert.ok(ok.manifestBytes > 64);
});

test("parseExternalContentFts5 detects external-content FTS5 and rejects contentless/internal/non-FTS5 (#32)", () => {
  assert.deepEqual(
    parseExternalContentFts5("CREATE VIRTUAL TABLE docs_fts USING fts5(title, body, content='docs', content_rowid='id')"),
    { kind: "fts5", contentTable: "docs" },
  );
  assert.deepEqual(
    parseExternalContentFts5('CREATE VIRTUAL TABLE IF NOT EXISTS "docs_fts" USING fts5(title, content="my_docs", tokenize=\'unicode61 tokenchars "-"\')'),
    { kind: "fts5", contentTable: "my_docs" },
  );
  assert.deepEqual(
    parseExternalContentFts5("CREATE VIRTUAL TABLE docs_fts USING fts5(title, content=docs)"),
    { kind: "fts5", contentTable: "docs" },
  );
  assert.equal(parseExternalContentFts5("CREATE VIRTUAL TABLE docs_fts USING fts5(title, content='')"), null);
  assert.equal(parseExternalContentFts5("CREATE VIRTUAL TABLE docs_fts USING fts5(title, body)"), null);
  assert.equal(parseExternalContentFts5("CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT)"), null);
});

test("groupRestoreTables keeps acyclic tables unstaged and stages self-referencing and cyclic SCCs (#31)", () => {
  const parents = { name: "parents", columns: ["id"], rowidAlias: "id", derived: false, foreignKeys: [] };
  const children = {
    name: "children",
    columns: ["id", "parent_id"],
    rowidAlias: "id",
    derived: false,
    foreignKeys: [{ table: "parents", from: ["parent_id"], to: ["id"] }],
  };
  const acyclic = groupRestoreTables([children, parents]);
  assert.equal(acyclic.length, 2);
  assert.equal(acyclic[0].staged, false);
  assert.equal(acyclic[0].tables[0].name, "parents");
  assert.equal(acyclic[1].staged, false);
  assert.equal(acyclic[1].tables[0].name, "children");

  const nodes = {
    name: "nodes",
    columns: ["id", "parent_id"],
    rowidAlias: "id",
    derived: false,
    foreignKeys: [{ table: "nodes", from: ["parent_id"], to: ["id"] }],
  };
  const selfGroups = groupRestoreTables([nodes]);
  assert.equal(selfGroups.length, 1);
  assert.equal(selfGroups[0].staged, true);
  assert.deepEqual(selfGroups[0].tables.map((t) => t.name), ["nodes"]);

  const teams = {
    name: "teams",
    columns: ["id", "lead_id"],
    rowidAlias: "id",
    derived: false,
    foreignKeys: [{ table: "members", from: ["lead_id"], to: ["id"] }],
  };
  const members = {
    name: "members",
    columns: ["id", "team_id"],
    rowidAlias: "id",
    derived: false,
    foreignKeys: [{ table: "teams", from: ["team_id"], to: ["id"] }],
  };
  const cyclic = groupRestoreTables([teams, members]);
  assert.equal(cyclic.length, 1);
  assert.equal(cyclic[0].staged, true);
  assert.deepEqual(new Set(cyclic[0].tables.map((t) => t.name)), new Set(["teams", "members"]));
});

test("derivedMode defaults to fts5-rebuild and supports opt-in external-rebuild (#69)", async () => {
  assert.deepEqual(DERIVED_TABLE_MODES, ["fts5-rebuild", "external-rebuild"]);
  assert.equal(DEFAULT_BACKUP_POLICY.derivedMode, "fts5-rebuild");
  assert.equal(assertValidDerivedMode("fts5-rebuild"), "fts5-rebuild");
  assert.equal(assertValidDerivedMode("external-rebuild"), "external-rebuild");
  assert.throws(() => assertValidDerivedMode("invalid"), BackupError);
  assert.equal(resolveBackupPolicy().derivedMode, "fts5-rebuild");
  assert.equal(resolveBackupPolicy({ derivedMode: "external-rebuild" }).derivedMode, "external-rebuild");
  assert.throws(() => resolveBackupPolicy({ derivedMode: "unknown" }), BackupError);

  let preparedCount = 0;
  const fakeDb = {
    prepare() {
      preparedCount += 1;
      throw new Error("rebuildDerivedTables must not run SQL in external-rebuild mode");
    },
    async batch() {
      throw new Error("unexpected batch");
    },
  };
  const externalPlan = [{ name: "docs_fts", columns: [], rowidAlias: null, derived: true, externalRebuild: true }];
  await assert.rejects(
    () => rebuildDerivedTables(fakeDb, externalPlan),
    (err) => err instanceof BackupError && err.code === "unsupported-derived-table",
  );
  await assert.rejects(
    () => rebuildDerivedTables(fakeDb, externalPlan, { derivedMode: "invalid" }),
    (err) => err instanceof BackupError && err.code === "bad-config",
  );
  await rebuildDerivedTables(fakeDb, externalPlan, { derivedMode: "external-rebuild" });
  assert.equal(preparedCount, 0);
});
