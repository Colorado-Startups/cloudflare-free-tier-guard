// SPDX-License-Identifier: Apache-2.0
// D1 backup and restore helpers: schema inspection, FK-ordered paging in rowid
// order, BLOB base64 round-trip encoding, and deterministic per-table SHA-256 hashes.
// Zero node:* imports: compatible with Cloudflare Workers (workerd) and Node >=24.

import {
  BackupError,
  DEFAULT_BACKUP_POLICY,
  SQL_IDENTIFIER_RE,
  assertValidDerivedMode,
  linesText,
  rollUp,
  sha256Hex,
  tablePageKey,
  type DerivedTableMode,
  type SequenceRecord,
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

export interface DerivedRebuildSpec {
  readonly kind: "fts5";
  readonly contentTable: string;
}

export interface RestoreGroup {
  readonly tables: readonly TablePlan[];
  readonly staged: boolean;
}

export interface TablePlan {
  readonly name: string;
  readonly columns: readonly string[];
  readonly rowidAlias: string | null;
  readonly rowidColumn?: string | null | undefined;
  readonly primaryKey?: readonly string[] | undefined;
  readonly foreignKeys?: readonly ForeignKeySpec[] | undefined;
  readonly derived: boolean;
  readonly derivedRebuild?: DerivedRebuildSpec | undefined;
  readonly externalRebuild?: boolean | undefined;
}

export interface Schema {
  readonly entries: readonly SchemaEntry[];
  readonly tables: readonly TablePlan[];
}

export interface D1Options {
  readonly derivedTables?: readonly string[] | undefined;
  readonly derivedMode?: DerivedTableMode | undefined;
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
const isUniqueIndex = (entry: SchemaEntry): boolean =>
  entry.type === "index" && /^\s*CREATE\s+UNIQUE\s+INDEX\b/i.test(entry.sql);

function unquoteSqlLiteral(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0]!;
    const last = trimmed[trimmed.length - 1]!;
    if ((first === "'" && last === "'") || (first === '"' && last === '"') || (first === "`" && last === "`")) {
      const inner = trimmed.slice(1, -1);
      return inner.replace(new RegExp(first + first, "g"), first);
    }
    if (first === "[" && last === "]") {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function splitTopLevelSqlArgs(argsText: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < argsText.length; i += 1) {
    const ch = argsText[i]!;
    if (quote !== null) {
      if (quote === "[") {
        if (ch === "]") quote = null;
      } else if (ch === quote) {
        if (argsText[i + 1] === quote) {
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`" || ch === "[") {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")" && depth > 0) {
      depth -= 1;
    } else if (ch === "," && depth === 0) {
      parts.push(argsText.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(argsText.slice(start));
  return parts;
}

/**
 * Parses an external-content FTS5 `CREATE VIRTUAL TABLE` statement.
 * Returns null for non-FTS5, internal-content, or contentless (`content=''`) tables.
 */
export function parseExternalContentFts5(sql: string): DerivedRebuildSpec | null {
  const match = /^\s*CREATE\s+VIRTUAL\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[a-z0-9_]+)\s*\.\s*)?(?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[a-z0-9_]+)\s+USING\s+fts5\s*\(/i.exec(
    sql,
  );
  if (!match) return null;
  const openIdx = match[0].length - 1;
  let depth = 0;
  let quote: string | null = null;
  let closeIdx = -1;
  for (let i = openIdx; i < sql.length; i += 1) {
    const ch = sql[i]!;
    if (quote !== null) {
      if (quote === "[") {
        if (ch === "]") quote = null;
      } else if (ch === quote) {
        if (sql[i + 1] === quote) {
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`" || ch === "[") {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }
  if (closeIdx === -1) return null;
  const args = splitTopLevelSqlArgs(sql.slice(openIdx + 1, closeIdx));
  for (const arg of args) {
    const option = /^\s*content\s*=\s*([\s\S]+?)\s*$/i.exec(arg);
    if (!option) continue;
    const contentTable = unquoteSqlLiteral(option[1]!);
    if (!contentTable) return null;
    return { kind: "fts5", contentTable };
  }
  return null;
}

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
  const derivedMode = assertValidDerivedMode(opts.derivedMode ?? DEFAULT_BACKUP_POLICY.derivedMode);
  const markerTable = assertValidMarkerTable(opts.markerTable ?? DEFAULT_BACKUP_POLICY.markerTable);
  const entries = (await ownEntries(db)).filter((entry) => entry.name !== markerTable);
  const plans = new Map<string, TablePlan>();
  const parents = new Map<string, string[]>();
  const rawFks = new Map<string, { id: number; table: string; from: string[]; to: (string | null)[] }[]>();

  for (const table of entries.filter((entry) => entry.type === "table")) {
    const virtual = isVirtual(table.sql);
    const derived = derivedTables.includes(table.name);
    if (/WITHOUT\s+ROWID/i.test(table.sql) && !(derived && derivedMode === "external-rebuild")) {
      throw new BackupError("without-rowid", "a table has no rowid, which the backup pages by");
    }
    if (virtual && !derived) {
      throw new BackupError("unknown-virtual-table", "a virtual table has no backup rule (derivedTables)");
    }
    if (derived) {
      if (derivedMode === "external-rebuild") {
        plans.set(table.name, {
          name: table.name,
          columns: [],
          rowidAlias: null,
          rowidColumn: null,
          derived,
          externalRebuild: true,
        });
        continue;
      }
      const derivedRebuild = parseExternalContentFts5(table.sql);
      if (derivedRebuild === null) {
        throw new BackupError(
          "unsupported-derived-table",
          "a derived table has no supported rebuild rule",
        );
      }
      plans.set(table.name, {
        name: table.name,
        columns: [],
        rowidAlias: null,
        rowidColumn: null,
        derived,
        derivedRebuild,
      });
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
  for (const plan of plans.values()) {
    if (!plan.derived || plan.externalRebuild) continue;
    const contentPlan = plan.derivedRebuild
      ? plansByLower.get(plan.derivedRebuild.contentTable.toLowerCase())
      : undefined;
    if (!contentPlan || contentPlan.derived) {
      throw new BackupError(
        "unsupported-derived-table",
        "derived FTS5 content table is missing or derived",
      );
    }
  }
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

/** Creates tables and standalone unique indexes needed by foreign keys, empty. */
export async function createTables(db: BackupD1DatabaseLike, entries: readonly SchemaEntry[]): Promise<void> {
  const tables = entries.filter((entry) => entry.type === "table");
  for (let i = 0; i < tables.length; i += BATCH_SIZE) {
    await db.batch(tables.slice(i, i + BATCH_SIZE).map((entry) => db.prepare(entry.sql)));
  }
  const uniqueIndexes = entries.filter(isUniqueIndex);
  for (let i = 0; i < uniqueIndexes.length; i += BATCH_SIZE) {
    await db.batch(uniqueIndexes.slice(i, i + BATCH_SIZE).map((entry) => db.prepare(entry.sql)));
  }
}

/** Creates non-unique indexes, triggers, and views after rows are inserted so triggers do not fire on restored rows. */
export async function createRest(db: BackupD1DatabaseLike, entries: readonly SchemaEntry[]): Promise<void> {
  const rest = entries.filter((entry) => entry.type !== "table" && !isUniqueIndex(entry));
  for (let i = 0; i < rest.length; i += BATCH_SIZE) {
    await db.batch(rest.slice(i, i + BATCH_SIZE).map((entry) => db.prepare(entry.sql)));
  }
}

/**
 * Rebuilds and verifies supported derived tables (external-content FTS5).
 * When `derivedMode` is `"external-rebuild"`, returns immediately so tables
 * stay empty for an external indexer. Fails closed with `unsupported-derived-table`
 * by default if a derived table lacks a supported rebuild rule.
 */
export async function rebuildDerivedTables(
  db: BackupD1DatabaseLike,
  derivedPlans: readonly TablePlan[],
  opts: Pick<D1Options, "derivedMode"> = {},
): Promise<void> {
  const derivedMode = assertValidDerivedMode(opts.derivedMode ?? DEFAULT_BACKUP_POLICY.derivedMode);
  if (derivedMode === "external-rebuild") {
    return;
  }
  for (const plan of derivedPlans) {
    if (plan.derivedRebuild?.kind !== "fts5") {
      throw new BackupError(
        "unsupported-derived-table",
        "a derived table has no supported rebuild rule",
      );
    }
    const quoted = quoteSqlIdentifier(plan.name);
    await db.prepare(`INSERT INTO ${quoted}(${quoted}) VALUES('rebuild')`).run();
    await db.prepare(`INSERT INTO ${quoted}(${quoted}) VALUES('integrity-check')`).run();
  }
}

/**
 * Groups non-derived tables into strongly connected components (Tarjan) in
 * parents-first topological order. Marks self-referencing tables and multi-table
 * FK cycles as `staged: true` so all rows load atomically inside one `db.batch`.
 */
export function groupRestoreTables(tables: readonly TablePlan[]): RestoreGroup[] {
  const active = tables.filter((plan) => !plan.derived);
  const byLower = new Map(active.map((plan) => [plan.name.toLowerCase(), plan]));
  const indexMap = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: TablePlan[] = [];
  const groups: RestoreGroup[] = [];
  let nextIndex = 0;

  const visit = (plan: TablePlan): void => {
    const key = plan.name.toLowerCase();
    indexMap.set(key, nextIndex);
    lowlink.set(key, nextIndex);
    nextIndex += 1;
    stack.push(plan);
    onStack.add(key);

    for (const fk of plan.foreignKeys ?? []) {
      const parentKey = fk.table.toLowerCase();
      const parent = byLower.get(parentKey);
      if (!parent || parentKey === key) continue;
      if (!indexMap.has(parentKey)) {
        visit(parent);
        lowlink.set(key, Math.min(lowlink.get(key)!, lowlink.get(parentKey)!));
      } else if (onStack.has(parentKey)) {
        lowlink.set(key, Math.min(lowlink.get(key)!, indexMap.get(parentKey)!));
      }
    }

    if (lowlink.get(key) === indexMap.get(key)) {
      const component: TablePlan[] = [];
      for (;;) {
        const node = stack.pop()!;
        const nodeKey = node.name.toLowerCase();
        onStack.delete(nodeKey);
        component.push(node);
        if (nodeKey === key) break;
      }
      const selfRef =
        component.length === 1 &&
        (component[0]!.foreignKeys ?? []).some(
          (fk) => fk.table.toLowerCase() === component[0]!.name.toLowerCase(),
        );
      groups.push({ tables: component, staged: component.length > 1 || selfRef });
    }
  };

  for (const plan of active) {
    if (!indexMap.has(plan.name.toLowerCase())) {
      visit(plan);
    }
  }
  return groups;
}

export function stageTableName(index: number, usedLower: ReadonlySet<string>): string {
  let candidate = `__backup_stage_${index}`;
  let suffix = 0;
  while (usedLower.has(candidate.toLowerCase())) {
    suffix += 1;
    candidate = `__backup_stage_${index}_${suffix}`;
  }
  return candidate;
}

function stageRowidColumn(plan: TablePlan): string {
  const colsLower = new Set(plan.columns.map((column) => column.toLowerCase()));
  let candidate = "__backup_rowid";
  let suffix = 0;
  while (colsLower.has(candidate.toLowerCase())) {
    suffix += 1;
    candidate = `__backup_rowid_${suffix}`;
  }
  return candidate;
}

/** Creates an idempotent untyped staging table for a self-referencing or cyclic FK restore group. */
export async function createStageTable(
  db: BackupD1DatabaseLike,
  stageName: string,
  plan: TablePlan,
): Promise<void> {
  const ridCol = quoteSqlIdentifier(stageRowidColumn(plan));
  const dataCols = plan.columns.map((column) => quoteSqlIdentifier(column));
  const defs = [`${ridCol} INTEGER PRIMARY KEY`, ...dataCols];
  await db.prepare(`CREATE TABLE IF NOT EXISTS ${quoteSqlIdentifier(stageName)} (${defs.join(", ")})`).run();
}

/** Loads one NDJSON page into an untyped staging table with `INSERT OR REPLACE` for retry safety. */
export async function restoreRowsToStage(
  db: BackupD1DatabaseLike,
  stageName: string,
  plan: TablePlan,
  text: string,
): Promise<number> {
  const rows = text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => (JSON.parse(line) as unknown[]).map(decodeValue));
  const columns = [stageRowidColumn(plan), ...plan.columns];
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
      return row;
    });
    statements.push(
      db
        .prepare(
          `INSERT OR REPLACE INTO ${quoteSqlIdentifier(stageName)} (${columns.map(quoteSqlIdentifier).join(", ")}) VALUES ${chunk.map(() => tuple).join(", ")}`,
        )
        .bind(...values),
    );
  }
  for (let i = 0; i < statements.length; i += BATCH_SIZE) {
    await db.batch(statements.slice(i, i + BATCH_SIZE));
  }
  return rows.length;
}

/**
 * Atomically copies all staged tables in an SCC into their target tables under
 * `PRAGMA defer_foreign_keys = true`, then drops the staging tables in the same batch.
 */
export async function commitStagedTables(
  db: BackupD1DatabaseLike,
  items: readonly { readonly plan: TablePlan; readonly stageName: string }[],
): Promise<void> {
  if (items.length === 0) return;
  const statements: BackupD1PreparedStatementLike[] = [db.prepare("PRAGMA defer_foreign_keys = true")];
  for (const { plan, stageName } of items) {
    const rowidColumn = resolveRowidColumn(plan);
    const stageRidCol = stageRowidColumn(plan);
    const targetCols = plan.rowidAlias ? plan.columns : [rowidColumn, ...plan.columns];
    const stageCols = plan.rowidAlias ? plan.columns : [stageRidCol, ...plan.columns];
    statements.push(
      db.prepare(
        `INSERT INTO ${quoteSqlIdentifier(plan.name)} (${targetCols.map(quoteSqlIdentifier).join(", ")}) ` +
          `SELECT ${stageCols.map(quoteSqlIdentifier).join(", ")} FROM ${quoteSqlIdentifier(stageName)} ` +
          `ORDER BY ${quoteSqlIdentifier(stageRidCol)}`,
      ),
    );
  }
  for (const { stageName } of items) {
    statements.push(db.prepare(`DROP TABLE IF EXISTS ${quoteSqlIdentifier(stageName)}`));
  }
  await db.batch(statements);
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

/**
 * Reads `sqlite_sequence` high-water marks for `AUTOINCREMENT` tables,
 * excluding internal tables, the marker table, and any table outside
 * `allowedTables` (when supplied).
 */
export async function readSequences(
  db: BackupD1DatabaseLike,
  opts: { readonly markerTable?: string | undefined; readonly allowedTables?: readonly string[] | undefined } = {},
): Promise<SequenceRecord[]> {
  const markerTable =
    opts.markerTable !== undefined ? assertValidMarkerTable(opts.markerTable) : DEFAULT_BACKUP_POLICY.markerTable;
  const present = await db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'")
    .all<{ present: number }>();
  if ((present.results ?? []).length === 0) {
    return [];
  }
  const allowedLower =
    opts.allowedTables !== undefined ? new Set(opts.allowedTables.map((name) => name.toLowerCase())) : null;
  const res = await db.prepare("SELECT name, seq FROM sqlite_sequence ORDER BY name").all<{ name: unknown; seq: unknown }>();
  const merged = new Map<string, number>();
  for (const row of res.results ?? []) {
    if (typeof row.name !== "string" || row.name.length === 0) continue;
    if (isInternal(row.name) || row.name === markerTable) continue;
    if (allowedLower !== null && !allowedLower.has(row.name.toLowerCase())) continue;
    if (typeof row.seq !== "number" || !Number.isSafeInteger(row.seq)) {
      throw new BackupError("bad-row", "sqlite_sequence value must be a safe integer");
    }
    const prev = merged.get(row.name);
    merged.set(row.name, prev === undefined ? row.seq : Math.max(prev, row.seq));
  }
  return [...merged.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, seq]) => ({ name, seq }));
}

/**
 * Restores `sqlite_sequence` high-water marks using `DELETE` + `INSERT` in
 * `db.batch` (since `sqlite_sequence` has no primary key or unique constraint).
 */
export async function restoreSequences(
  db: BackupD1DatabaseLike,
  sequences: readonly SequenceRecord[],
): Promise<void> {
  if (sequences.length === 0) return;
  for (const entry of sequences) {
    if (
      typeof entry.name !== "string" ||
      entry.name.length === 0 ||
      isInternal(entry.name) ||
      typeof entry.seq !== "number" ||
      !Number.isSafeInteger(entry.seq)
    ) {
      throw new BackupError("bad-row", "invalid sqlite_sequence record");
    }
  }
  const present = await db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'")
    .all<{ present: number }>();
  if ((present.results ?? []).length === 0) {
    throw new BackupError("bad-row", "target database has no sqlite_sequence table for recorded sequences");
  }
  const statements: BackupD1PreparedStatementLike[] = [];
  for (const entry of sequences) {
    statements.push(
      db.prepare("DELETE FROM sqlite_sequence WHERE name = ?1").bind(entry.name),
      db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?1, ?2)").bind(entry.name, entry.seq),
    );
  }
  for (let i = 0; i < statements.length; i += BATCH_SIZE) {
    await db.batch(statements.slice(i, i + BATCH_SIZE));
  }
}

/** Returns sorted table names whose `sqlite_sequence` value differs between `expected` and `actual`. */
export function diffSequences(
  expected: readonly SequenceRecord[],
  actual: readonly SequenceRecord[],
): string[] {
  const expectedMap = new Map(expected.map((entry) => [entry.name, entry.seq]));
  const actualMap = new Map(actual.map((entry) => [entry.name, entry.seq]));
  const names = new Set([...expectedMap.keys(), ...actualMap.keys()]);
  return [...names]
    .filter((name) => expectedMap.get(name) !== actualMap.get(name))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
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

async function forEachTablePageRow(
  backup: BackupR2BucketLike,
  run: string,
  plan: TablePlan,
  record: TableRecord,
  visit: (row: unknown[]) => void,
): Promise<void> {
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
      visit(parsed);
    }
  }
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
  sequences?: readonly SequenceRecord[] | undefined,
): Promise<void> {
  const current = await readSchema(db, opts);
  if (JSON.stringify(current.entries) !== JSON.stringify(schema.entries)) {
    throw new BackupError("inconsistent-snapshot", "database schema changed during backup");
  }
  if (sequences !== undefined) {
    const currentSequences = await readSequences(db, {
      markerTable: opts.markerTable,
      allowedTables: schema.tables.filter((table) => !table.derived).map((table) => table.name),
    });
    if (diffSequences(sequences, currentSequences).length > 0) {
      throw new BackupError("inconsistent-snapshot", "database sequences changed during backup");
    }
  }

  const plansByLower = new Map(schema.tables.map((plan) => [plan.name.toLowerCase(), plan]));
  const recordsByLower = new Map(records.map((record) => [record.name.toLowerCase(), record]));
  const parentKeyCache = new Map<string, Set<string>>();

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
    const pkIndexes = pkCols.map((col) => colIdx.get(col.toLowerCase()));
    if (pkIndexes.some((idx) => idx === undefined)) {
      throw new BackupError("inconsistent-snapshot", "primary key column missing from table plan");
    }

    const fkChecks: { childIndexes: number[]; parentKeys: Set<string> }[] = [];
    for (const fk of fks) {
      const parentLower = fk.table.toLowerCase();
      const parentPlan = plansByLower.get(parentLower);
      const parentRecord = recordsByLower.get(parentLower);
      if (!parentPlan || parentPlan.derived || !parentRecord) {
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
        const keys = new Set<string>();
        await forEachTablePageRow(backup, run, parentPlan, parentRecord, (prow) => {
          keys.add(JSON.stringify(parentIndexes.map((idx) => prow[idx!])));
        });
        parentKeys = keys;
        parentKeyCache.set(cacheKey, parentKeys);
      }
      fkChecks.push({ childIndexes: childIndexes as number[], parentKeys });
    }

    const seenPk = pkCols.length > 0 ? new Set<string>() : null;
    await forEachTablePageRow(backup, run, plan, record, (row) => {
      if (seenPk !== null) {
        const tuple = pkIndexes.map((idx) => row[idx!]);
        if (!tuple.some((value) => value === null)) {
          const key = JSON.stringify(tuple);
          if (seenPk.has(key)) {
            throw new BackupError("inconsistent-snapshot", "duplicate primary key detected in backup snapshot");
          }
          seenPk.add(key);
        }
      }
      for (const check of fkChecks) {
        const tuple = check.childIndexes.map((idx) => row[idx]);
        // SQLite MATCH SIMPLE: NULL in any FK column skips the constraint check.
        if (tuple.some((value) => value === null)) continue;
        if (!check.parentKeys.has(JSON.stringify(tuple))) {
          throw new BackupError("inconsistent-snapshot", "foreign key reference missing in backup snapshot");
        }
      }
    });
  }
}
