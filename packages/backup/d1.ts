// SPDX-License-Identifier: Apache-2.0
// D1 backup and restore helpers: schema inspection, FK-ordered paging in rowid
// order, BLOB base64 round-trip encoding, and deterministic per-table SHA-256 hashes.
// Zero node:* imports: compatible with Cloudflare Workers (workerd) and Node >=24.

import {
  BackupError,
  DEFAULT_BACKUP_POLICY,
  SQL_IDENTIFIER_RE,
  linesText,
  rollUp,
  sha256Hex,
  tablePageKey,
  type TableRecord,
} from "./layout.js";
import type { BackupR2BucketLike } from "./r2.js";

export interface BackupD1Result<T = unknown> {
  readonly results?: readonly T[] | undefined;
}

export interface BackupD1PreparedStatementLike {
  bind(...values: unknown[]): BackupD1PreparedStatementLike;
  all<T = unknown>(): Promise<BackupD1Result<T>>;
  raw<T = unknown[]>(): Promise<T[]>;
  run(): Promise<unknown>;
}

export interface BackupD1DatabaseLike {
  prepare(query: string): BackupD1PreparedStatementLike;
  batch<T = unknown>(statements: BackupD1PreparedStatementLike[]): Promise<BackupD1Result<T>[]>;
}

export interface SchemaEntry {
  readonly type: string;
  readonly name: string;
  readonly table: string;
  readonly sql: string;
}

export interface ForeignKeySpec {
  readonly table: string;
  readonly from: readonly string[];
  readonly to: readonly string[];
}

export interface TablePlan {
  readonly name: string;
  readonly columns: readonly string[];
  readonly rowidAlias: string | null;
  readonly rowidColumn?: string | null | undefined;
  readonly primaryKey?: readonly string[] | undefined;
  readonly foreignKeys?: readonly ForeignKeySpec[] | undefined;
  readonly derived: boolean;
}

export interface Schema {
  readonly entries: readonly SchemaEntry[];
  readonly tables: readonly TablePlan[];
}

export interface D1Options {
  readonly derivedTables?: readonly string[] | undefined;
  readonly markerTable?: string | undefined;
  readonly pageSize?: number | undefined;
}

const FTS5_SHADOWS = ["_data", "_idx", "_content", "_docsize", "_config"] as const;
const HIDDEN_ROWID_ALIASES = ["rowid", "_rowid_", "oid"] as const;
const MAX_PARAMS = 100;
const BATCH_SIZE = 50;

interface MasterRow {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}

export function quoteSqlIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export function assertValidMarkerTable(markerTable: string): string {
  if (typeof markerTable !== "string" || !SQL_IDENTIFIER_RE.test(markerTable)) {
    throw new BackupError("bad-config", "markerTable must match /^[a-z_][a-z0-9_]{0,63}$/i");
  }
  return markerTable;
}

const isInternal = (name: string): boolean => name.startsWith("_cf_") || name.startsWith("sqlite_");
const isVirtual = (sql: string): boolean => /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(sql);

async function readMaster(db: BackupD1DatabaseLike): Promise<MasterRow[]> {
  const res = await db
    .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY rowid")
    .all<MasterRow>();
  return [...(res.results ?? [])];
}

function shadowsOf(rows: readonly MasterRow[]): Set<string> {
  const virtual = rows.filter((row) => row.type === "table" && row.sql !== null && isVirtual(row.sql));
  return new Set(virtual.flatMap((row) => FTS5_SHADOWS.map((suffix) => `${row.name}${suffix}`)));
}

async function ownEntries(db: BackupD1DatabaseLike): Promise<SchemaEntry[]> {
  const rows = await readMaster(db);
  const shadows = shadowsOf(rows);
  return rows
    .filter(
      (row) => row.sql !== null && !isInternal(row.name) && !isInternal(row.tbl_name) && !shadows.has(row.name),
    )
    .map((row) => ({ type: row.type, name: row.name, table: row.tbl_name, sql: row.sql! }));
}

async function parentsOf(db: BackupD1DatabaseLike, table: string): Promise<string[]> {
  const res = await db
    .prepare('SELECT DISTINCT "table" AS parent FROM pragma_foreign_key_list(?1)')
    .bind(table)
    .all<{ parent: string }>();
  return (res.results ?? []).map((row) => row.parent);
}

function parentsFirst(names: readonly string[], parents: ReadonlyMap<string, readonly string[]>): string[] {
  const byLower = new Map(names.map((name) => [name.toLowerCase(), name]));
  const ordered: string[] = [];
  const placed = new Set<string>();
  const visit = (name: string, path: Set<string>): void => {
    if (placed.has(name) || path.has(name)) return;
    path.add(name);
    for (const parent of parents.get(name) ?? []) {
      const known = byLower.get(parent.toLowerCase());
      if (known && known !== name) visit(known, path);
    }
    placed.add(name);
    ordered.push(name);
  };
  for (const name of names) visit(name, new Set());
  return ordered;
}

interface ForeignKeyRow {
  id: number;
  seq: number;
  table: string;
  from: string;
  to: string | null;
}

async function foreignKeysOf(
  db: BackupD1DatabaseLike,
  table: string,
): Promise<{ id: number; table: string; from: string[]; to: (string | null)[] }[]> {
  const res = await db
    .prepare('SELECT id, seq, "table", "from", "to" FROM pragma_foreign_key_list(?1) ORDER BY id, seq')
    .bind(table)
    .all<ForeignKeyRow>();
  const grouped = new Map<number, { id: number; table: string; from: string[]; to: (string | null)[] }>();
  for (const row of res.results ?? []) {
    let entry = grouped.get(row.id);
    if (!entry) {
      entry = { id: row.id, table: row.table, from: [], to: [] };
      grouped.set(row.id, entry);
    }
    entry.from.push(row.from);
    entry.to.push(row.to);
  }
  return [...grouped.values()];
}

function resolveRowidColumn(plan: TablePlan): string {
  const declaredLower = new Set(plan.columns.map((column) => column.toLowerCase()));
  if (plan.rowidColumn) {
    if (plan.rowidAlias && plan.rowidColumn === plan.rowidAlias && plan.columns.includes(plan.rowidAlias)) {
      return plan.rowidColumn;
    }
    if (
      (HIDDEN_ROWID_ALIASES as readonly string[]).includes(plan.rowidColumn) &&
      !declaredLower.has(plan.rowidColumn.toLowerCase())
    ) {
      return plan.rowidColumn;
    }
    throw new BackupError("without-rowid", "table plan has no verified SQLite rowid alias");
  }
  if (plan.rowidAlias) return plan.rowidAlias;
  const unshadowed = HIDDEN_ROWID_ALIASES.find((alias) => !declaredLower.has(alias));
  if (!unshadowed) {
    throw new BackupError("without-rowid", "a table shadows rowid, _rowid_, and oid with no INTEGER PRIMARY KEY");
  }
  return unshadowed;
}

/** Reads the database schema, excluding internal tables, FTS5 shadow tables, and the marker table. */
export async function readSchema(db: BackupD1DatabaseLike, opts: D1Options = {}): Promise<Schema> {
  const derivedTables = opts.derivedTables ?? DEFAULT_BACKUP_POLICY.derivedTables;
  const markerTable = assertValidMarkerTable(opts.markerTable ?? DEFAULT_BACKUP_POLICY.markerTable);
  const entries = (await ownEntries(db)).filter((entry) => entry.name !== markerTable);
  const plans = new Map<string, TablePlan>();
  const parents = new Map<string, string[]>();
  const rawFks = new Map<string, { id: number; table: string; from: string[]; to: (string | null)[] }[]>();

  for (const table of entries.filter((entry) => entry.type === "table")) {
    if (/WITHOUT\s+ROWID/i.test(table.sql)) {
      throw new BackupError("without-rowid", "a table has no rowid, which the backup pages by");
    }
    const virtual = isVirtual(table.sql);
    if (virtual && !derivedTables.includes(table.name)) {
      throw new BackupError("unknown-virtual-table", "a virtual table has no backup rule (derivedTables)");
    }
    const derived = derivedTables.includes(table.name);
    if (derived) {
      plans.set(table.name, { name: table.name, columns: [], rowidAlias: null, rowidColumn: null, derived });
      continue;
    }
    const infoRes = await db
      .prepare("SELECT name, type, pk FROM pragma_table_info(?1)")
      .bind(table.name)
      .all<{ name: string; type: string; pk: number }>();
    const info = infoRes.results ?? [];
    const primaryKey = info
      .filter((column) => column.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((column) => column.name);
    let rowidAlias: string | null = null;
    if (primaryKey.length === 1) {
      const pkCol = info.find((column) => column.name === primaryKey[0]);
      if (pkCol && pkCol.type.toUpperCase() === "INTEGER") {
        // An INTEGER PRIMARY KEY DESC creates a 'pk' autoindex and is NOT a rowid alias.
        const pkIndexRes = await db
          .prepare("SELECT origin FROM pragma_index_list(?1) WHERE origin = 'pk'")
          .bind(table.name)
          .all<{ origin: string }>();
        if ((pkIndexRes.results ?? []).length === 0) {
          rowidAlias = pkCol.name;
        }
      }
    }
    const declaredLower = new Set(info.map((column) => column.name.toLowerCase()));
    const rowidColumn = rowidAlias ?? HIDDEN_ROWID_ALIASES.find((alias) => !declaredLower.has(alias)) ?? null;
    if (rowidColumn === null) {
      throw new BackupError("without-rowid", "a table shadows rowid, _rowid_, and oid with no INTEGER PRIMARY KEY");
    }
    plans.set(table.name, {
      name: table.name,
      columns: info.map((column) => column.name),
      rowidAlias,
      rowidColumn,
      primaryKey,
      derived,
    });
    const fks = await foreignKeysOf(db, table.name);
    rawFks.set(table.name, fks);
    parents.set(table.name, [...new Set(fks.map((fk) => fk.table))]);
  }

  const plansByLower = new Map([...plans.values()].map((plan) => [plan.name.toLowerCase(), plan]));
  for (const [name, fks] of rawFks) {
    const plan = plans.get(name)!;
    const resolved: ForeignKeySpec[] = fks.map((fk) => {
      const parentPlan = plansByLower.get(fk.table.toLowerCase());
      const to = fk.to.map((col, idx) => col ?? parentPlan?.primaryKey?.[idx] ?? "");
      return { table: fk.table, from: fk.from, to };
    });
    plans.set(name, { ...plan, foreignKeys: resolved });
  }

  return {
    entries,
    tables: parentsFirst([...plans.keys()], parents).map((name) => plans.get(name)!),
  };
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** Encodes a SQLite column value as JSON (`Uint8Array`/BLOB -> `{ $b: base64 }`). */
export function encodeValue(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "number") return value;
  if (value instanceof ArrayBuffer) return { $b: toBase64(new Uint8Array(value)) };
  if (ArrayBuffer.isView(value)) {
    return { $b: toBase64(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)) };
  }
  if (Array.isArray(value)) return { $b: toBase64(Uint8Array.from(value as number[])) };
  throw new BackupError("unknown-value", "a column holds a value the backup cannot copy");
}

/** Decodes a column value previously encoded by `encodeValue`. */
export function decodeValue(value: unknown): unknown {
  if (value !== null && typeof value === "object") {
    const blob = (value as { $b?: unknown }).$b;
    if (typeof blob !== "string") throw new BackupError("bad-row", "a copied row holds an unknown value");
    return Uint8Array.from(atob(blob), (char) => char.charCodeAt(0));
  }
  return value;
}

export interface DumpedTable {
  readonly rows: number;
  readonly pages: number;
  readonly hash: string;
}

/** Reads a table in true SQLite rowid order, `pageSize` rows at a time, rolling up SHA-256 hashes per page. */
export async function dumpTable(
  db: BackupD1DatabaseLike,
  plan: TablePlan,
  onPage?: (text: string, page: number) => Promise<void>,
  pageSize: number = DEFAULT_BACKUP_POLICY.pageSize,
): Promise<DumpedTable> {
  if (plan.derived) throw new BackupError("derived-table", "a derived table is rebuilt, never copied");
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) {
    throw new BackupError("bad-config", "pageSize must be a positive safe integer");
  }
  const rowidSql = quoteSqlIdentifier(resolveRowidColumn(plan));
  const select = `SELECT ${rowidSql} AS "__rowid", ${plan.columns.map(quoteSqlIdentifier).join(", ")} FROM ${quoteSqlIdentifier(plan.name)}`;
  const hashes: string[] = [];
  let rows = 0;
  let last: number | null = null;
  for (;;) {
    const statement: BackupD1PreparedStatementLike =
      last === null
        ? db.prepare(`${select} ORDER BY ${rowidSql} LIMIT ${pageSize}`)
        : db.prepare(`${select} WHERE ${rowidSql} > ?1 ORDER BY ${rowidSql} LIMIT ${pageSize}`).bind(last);
    const got = await statement.raw<unknown[]>();
    if (got.length === 0) break;
    let prev: number | null = last;
    for (const row of got) {
      const rid = row[0];
      if (typeof rid !== "number" || !Number.isSafeInteger(rid) || (prev !== null && rid <= prev)) {
        throw new BackupError("bad-row", "table rowid values must be strictly increasing safe integers");
      }
      prev = rid;
    }
    const text = linesText(got.map((row) => row.map(encodeValue)));
    hashes.push(await sha256Hex(text));
    await onPage?.(text, hashes.length - 1);
    rows += got.length;
    last = prev;
    if (got.length < pageSize) break;
  }
  return { rows, pages: hashes.length, hash: await rollUp(hashes) };
}

/** Creates tables in creation order, empty. */
export async function createTables(db: BackupD1DatabaseLike, entries: readonly SchemaEntry[]): Promise<void> {
  const tables = entries.filter((entry) => entry.type === "table");
  for (let i = 0; i < tables.length; i += BATCH_SIZE) {
    await db.batch(tables.slice(i, i + BATCH_SIZE).map((entry) => db.prepare(entry.sql)));
  }
}

/** Creates indexes, triggers, and views after rows are inserted so triggers do not fire on restored rows. */
export async function createRest(db: BackupD1DatabaseLike, entries: readonly SchemaEntry[]): Promise<void> {
  const rest = entries.filter((entry) => entry.type !== "table");
  for (let i = 0; i < rest.length; i += BATCH_SIZE) {
    await db.batch(rest.slice(i, i + BATCH_SIZE).map((entry) => db.prepare(entry.sql)));
  }
}

/** Inserts one backed-up NDJSON page with original rowids preserved and deferred foreign keys. */
export async function restoreRows(db: BackupD1DatabaseLike, plan: TablePlan, text: string): Promise<number> {
  const rows = text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => (JSON.parse(line) as unknown[]).map(decodeValue));
  const rowidColumn = resolveRowidColumn(plan);
  const columns = plan.rowidAlias ? plan.columns : [rowidColumn, ...plan.columns];
  const perStatement = Math.floor(MAX_PARAMS / columns.length);
  if (perStatement < 1) {
    throw new BackupError("too-many-columns", "a table has more columns than one D1 query can bind");
  }
  const statements: BackupD1PreparedStatementLike[] = [];
  for (let i = 0; i < rows.length; i += perStatement) {
    const chunk = rows.slice(i, i + perStatement);
    const tuple = `(${columns.map(() => "?").join(", ")})`;
    const values = chunk.flatMap((row) => {
      if (row.length !== plan.columns.length + 1) {
        throw new BackupError("bad-row", "a copied row has the wrong number of values");
      }
      return plan.rowidAlias ? row.slice(1) : row;
    });
    statements.push(
      db
        .prepare(
          `INSERT INTO ${quoteSqlIdentifier(plan.name)} (${columns.map(quoteSqlIdentifier).join(", ")}) VALUES ${chunk.map(() => tuple).join(", ")}`,
        )
        .bind(...values),
    );
  }
  for (let i = 0; i < statements.length; i += BATCH_SIZE) {
    await db.batch([db.prepare("PRAGMA defer_foreign_keys = true"), ...statements.slice(i, i + BATCH_SIZE)]);
  }
  return rows.length;
}

/** Lists non-internal user tables. */
export async function userTables(db: BackupD1DatabaseLike): Promise<string[]> {
  const rows = await readMaster(db);
  return rows.filter((row) => row.type === "table" && !isInternal(row.name)).map((row) => row.name);
}

/** Drops every non-internal view and table, children first. Returns how many tables were dropped. */
export async function dropAll(db: BackupD1DatabaseLike): Promise<number> {
  const rows = (await readMaster(db)).filter((row) => !isInternal(row.name));
  const shadows = shadowsOf(rows);
  const tables = rows.filter((row) => row.type === "table" && !shadows.has(row.name)).map((row) => row.name);
  const parents = new Map<string, string[]>();
  for (const table of tables) {
    const row = rows.find((candidate) => candidate.name === table)!;
    if (row.sql === null || !isVirtual(row.sql)) parents.set(table, await parentsOf(db, table));
  }
  const statements = [
    db.prepare("PRAGMA defer_foreign_keys = true"),
    ...rows
      .filter((row) => row.type === "view")
      .map((row) => db.prepare(`DROP VIEW IF EXISTS ${quoteSqlIdentifier(row.name)}`)),
    ...parentsFirst(tables, parents)
      .reverse()
      .map((table) => db.prepare(`DROP TABLE IF EXISTS ${quoteSqlIdentifier(table)}`)),
  ];
  if (statements.length > 1) await db.batch(statements);
  return tables.length;
}

function columnIndexMap(plan: TablePlan): Map<string, number> {
  return new Map(plan.columns.map((column, index) => [column.toLowerCase(), index + 1]));
}

async function readTablePageRows(
  backup: BackupR2BucketLike,
  run: string,
  plan: TablePlan,
  record: TableRecord,
): Promise<unknown[][]> {
  const rows: unknown[][] = [];
  for (let page = 0; page < record.pages; page += 1) {
    const object = await backup.get(tablePageKey(run, plan.name, page));
    if (!object || !("text" in object)) {
      throw new BackupError("rows-missing", `page ${page} of a copied table is missing`);
    }
    const text = await object.text();
    for (const line of text.split("\n")) {
      if (line === "") continue;
      const parsed = JSON.parse(line) as unknown[];
      if (!Array.isArray(parsed) || parsed.length !== plan.columns.length + 1) {
        throw new BackupError("bad-row", "a copied row has the wrong number of values");
      }
      rows.push(parsed);
    }
  }
  return rows;
}

/**
 * Verifies schema stability, primary-key uniqueness, and foreign-key referential
 * integrity across the backed-up NDJSON pages before publishing `summary.json`.
 */
export async function verifyBackupConsistency(
  db: BackupD1DatabaseLike,
  backup: BackupR2BucketLike,
  run: string,
  schema: Schema,
  records: readonly TableRecord[],
  opts: D1Options = {},
): Promise<void> {
  const current = await readSchema(db, opts);
  if (JSON.stringify(current.entries) !== JSON.stringify(schema.entries)) {
    throw new BackupError("inconsistent-snapshot", "database schema changed during backup");
  }

  const plansByLower = new Map(schema.tables.map((plan) => [plan.name.toLowerCase(), plan]));
  const recordsByLower = new Map(records.map((record) => [record.name.toLowerCase(), record]));
  const rowsCache = new Map<string, unknown[][]>();
  const parentKeyCache = new Map<string, Set<string>>();

  const loadRows = async (lowerName: string): Promise<unknown[][]> => {
    const cached = rowsCache.get(lowerName);
    if (cached) return cached;
    const plan = plansByLower.get(lowerName);
    const record = recordsByLower.get(lowerName);
    if (!plan || plan.derived || !record) {
      throw new BackupError("inconsistent-snapshot", "referenced table is missing from backup snapshot");
    }
    const loaded = await readTablePageRows(backup, run, plan, record);
    rowsCache.set(lowerName, loaded);
    return loaded;
  };

  for (const plan of schema.tables) {
    if (plan.derived) continue;
    const lowerName = plan.name.toLowerCase();
    const record = recordsByLower.get(lowerName);
    if (!record) {
      throw new BackupError("inconsistent-snapshot", "table record is missing from backup snapshot");
    }
    const pkCols = plan.primaryKey ?? [];
    const fks = plan.foreignKeys ?? [];
    if (pkCols.length === 0 && fks.length === 0) continue;

    const colIdx = columnIndexMap(plan);
    const rows = await loadRows(lowerName);

    if (pkCols.length > 0) {
      const pkIndexes = pkCols.map((col) => colIdx.get(col.toLowerCase()));
      if (pkIndexes.some((idx) => idx === undefined)) {
        throw new BackupError("inconsistent-snapshot", "primary key column missing from table plan");
      }
      const seen = new Set<string>();
      for (const row of rows) {
        const tuple = pkIndexes.map((idx) => row[idx!]);
        if (tuple.some((value) => value === null)) continue;
        const key = JSON.stringify(tuple);
        if (seen.has(key)) {
          throw new BackupError("inconsistent-snapshot", "duplicate primary key detected in backup snapshot");
        }
        seen.add(key);
      }
    }

    for (const fk of fks) {
      const parentLower = fk.table.toLowerCase();
      const parentPlan = plansByLower.get(parentLower);
      if (!parentPlan || parentPlan.derived || !recordsByLower.has(parentLower)) {
        throw new BackupError("inconsistent-snapshot", "foreign key parent table missing from backup snapshot");
      }
      if (fk.from.length === 0 || fk.from.length !== fk.to.length || fk.to.some((col) => col === "")) {
        throw new BackupError("inconsistent-snapshot", "foreign key columns could not be resolved");
      }
      const childIndexes = fk.from.map((col) => colIdx.get(col.toLowerCase()));
      const parentColIdx = columnIndexMap(parentPlan);
      const parentIndexes = fk.to.map((col) => parentColIdx.get(col.toLowerCase()));
      if (childIndexes.some((idx) => idx === undefined) || parentIndexes.some((idx) => idx === undefined)) {
        throw new BackupError("inconsistent-snapshot", "foreign key column missing from table plan");
      }
      const cacheKey = `${parentLower}\0${fk.to.map((col) => col.toLowerCase()).join("\0")}`;
      let parentKeys = parentKeyCache.get(cacheKey);
      if (!parentKeys) {
        const parentRows = await loadRows(parentLower);
        parentKeys = new Set<string>();
        for (const prow of parentRows) {
          parentKeys.add(JSON.stringify(parentIndexes.map((idx) => prow[idx!])));
        }
        parentKeyCache.set(cacheKey, parentKeys);
      }
      for (const row of rows) {
        const tuple = childIndexes.map((idx) => row[idx!]);
        // SQLite MATCH SIMPLE: NULL in any FK column skips the constraint check.
        if (tuple.some((value) => value === null)) continue;
        if (!parentKeys.has(JSON.stringify(tuple))) {
          throw new BackupError("inconsistent-snapshot", "foreign key reference missing in backup snapshot");
        }
      }
    }
  }
}
