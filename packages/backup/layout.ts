// SPDX-License-Identifier: Apache-2.0
// Layout, key builders, manifest parsing, hashing, and free-tier policy guards
// for D1 + R2 Cloudflare Workflow backups.
// Zero node:* imports: compatible with Cloudflare Workers (workerd) and Node >=24.

import { CLOUDFLARE_FREE_TIER_LIMITS } from "../core/limits.js";

export const OBJECTS_PREFIX = "objects/";
export const RUNS_PREFIX = "runs/";
export const DRILL_PREFIX = "drill/";
export const DRILLS_PREFIX = "drills/";

export const SOURCE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const SQL_IDENTIFIER_RE = /^[a-z_][a-z0-9_]{0,63}$/i;
export const RUN_ID_RE = /^\d{8}T\d{6}Z(?:-[a-z0-9]{1,8})?$/;

const MAX_KEY_BYTES = 1024;
const MAX_PAGES = 9000;
const ETAG_RE = /^[0-9A-Za-z-]{1,64}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();

export const DERIVED_TABLE_MODES = ["fts5-rebuild", "external-rebuild"] as const;
export type DerivedTableMode = (typeof DERIVED_TABLE_MODES)[number];

export interface BackupPolicy {
  readonly storageCapBytes: number;
  readonly maxWritesPerRun: number;
  readonly keepDays: number;
  readonly keepRuns: number;
  readonly pageSize: number;
  readonly markerTable: string;
  readonly shaMetaKey: string;
  readonly derivedTables: readonly string[];
  readonly derivedMode: DerivedTableMode;
}

export const DEFAULT_BACKUP_POLICY: BackupPolicy = Object.freeze({
  storageCapBytes: CLOUDFLARE_FREE_TIER_LIMITS.r2.storageGbSafeCap * 1_000_000_000,
  maxWritesPerRun: CLOUDFLARE_FREE_TIER_LIMITS.r2.classAOpsPerMonthSafeCap,
  keepDays: 35,
  keepRuns: 3,
  pageSize: 1000,
  markerTable: "backup_drill_scratch",
  shaMetaKey: "backup-sha256",
  derivedTables: Object.freeze([]),
  derivedMode: "fts5-rebuild",
});

export const BACKUP_ERROR_CODES = [
  "backup-bucket-not-ours",
  "bad-config",
  "bad-etag",
  "bad-manifest",
  "bad-params",
  "bad-row",
  "bad-run",
  "copy-without-hash",
  "derived-table",
  "inconsistent-snapshot",
  "key-too-long",
  "manifest-missing",
  "no-run",
  "rows-missing",
  "schema-missing",
  "scratch-bucket-not-ours",
  "scratch-database-not-ours",
  "size-mismatch",
  "storage-cap",
  "target-not-empty",
  "too-many-columns",
  "too-many-pages",
  "unknown-value",
  "unknown-virtual-table",
  "unsupported-derived-table",
  "without-rowid",
  "write-cap",
] as const;

export type BackupCode = (typeof BACKUP_ERROR_CODES)[number];

/** Error carrying a stable machine code and count-only diagnostic text (no keys or PII). */
export class BackupError extends Error {
  readonly code: BackupCode;

  constructor(code: BackupCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "BackupError";
    this.code = code;
  }
}

function assertPositiveSafeInteger(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new BackupError("bad-config", `${label} must be a positive safe integer`);
  }
  return value;
}

export function validateSources(sources: readonly string[]): readonly string[] {
  if (!Array.isArray(sources) || sources.length === 0) {
    throw new BackupError("bad-config", "sources must be a non-empty array");
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const source of sources) {
    if (typeof source !== "string" || !SOURCE_NAME_RE.test(source)) {
      throw new BackupError("bad-config", "each source name must match /^[a-z0-9][a-z0-9_-]{0,31}$/");
    }
    if (source === "d1") {
      throw new BackupError("bad-config", "source name 'd1' is reserved");
    }
    if (seen.has(source)) {
      throw new BackupError("bad-config", "source names must be unique");
    }
    seen.add(source);
    out.push(source);
  }
  return Object.freeze(out);
}

export function assertValidDerivedMode(mode: unknown): DerivedTableMode {
  if (mode !== "fts5-rebuild" && mode !== "external-rebuild") {
    throw new BackupError("bad-config", "derivedMode must be 'fts5-rebuild' or 'external-rebuild'");
  }
  return mode;
}

export function resolveBackupPolicy(overrides: Partial<BackupPolicy> = {}): BackupPolicy {
  const markerTable = overrides.markerTable ?? DEFAULT_BACKUP_POLICY.markerTable;
  if (typeof markerTable !== "string" || !SQL_IDENTIFIER_RE.test(markerTable)) {
    throw new BackupError("bad-config", "markerTable must match /^[a-z_][a-z0-9_]{0,63}$/i");
  }
  const shaMetaKey = overrides.shaMetaKey ?? DEFAULT_BACKUP_POLICY.shaMetaKey;
  if (typeof shaMetaKey !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(shaMetaKey)) {
    throw new BackupError("bad-config", "shaMetaKey must be a safe ASCII metadata key");
  }
  const derivedRaw = overrides.derivedTables ?? DEFAULT_BACKUP_POLICY.derivedTables;
  if (!Array.isArray(derivedRaw) || derivedRaw.some((t) => typeof t !== "string" || !SQL_IDENTIFIER_RE.test(t))) {
    throw new BackupError("bad-config", "derivedTables must contain valid SQL identifiers");
  }
  const derivedMode = assertValidDerivedMode(overrides.derivedMode ?? DEFAULT_BACKUP_POLICY.derivedMode);
  return Object.freeze({
    storageCapBytes: assertPositiveSafeInteger(
      overrides.storageCapBytes ?? DEFAULT_BACKUP_POLICY.storageCapBytes,
      "storageCapBytes",
    ),
    maxWritesPerRun: assertPositiveSafeInteger(
      overrides.maxWritesPerRun ?? DEFAULT_BACKUP_POLICY.maxWritesPerRun,
      "maxWritesPerRun",
    ),
    keepDays: assertPositiveSafeInteger(overrides.keepDays ?? DEFAULT_BACKUP_POLICY.keepDays, "keepDays"),
    keepRuns: assertPositiveSafeInteger(overrides.keepRuns ?? DEFAULT_BACKUP_POLICY.keepRuns, "keepRuns"),
    pageSize: assertPositiveSafeInteger(overrides.pageSize ?? DEFAULT_BACKUP_POLICY.pageSize, "pageSize"),
    markerTable,
    shaMetaKey,
    derivedTables: Object.freeze([...new Set(derivedRaw)]),
    derivedMode,
  });
}

/** Deterministic UTC run ID with instance-ID suffix so simultaneous runs stay distinct. */
export function runIdAt(when: Date, instanceId: string): string {
  const stamp = when.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");
  const suffix = String(instanceId ?? "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8);
  return suffix ? `${stamp}-${suffix}` : stamp;
}

/** Parses the UTC start timestamp embedded in a run ID. */
export function runStarted(run: string): Date {
  if (!RUN_ID_RE.test(run)) throw new BackupError("bad-run", "not a run id");
  const s = run.slice(0, 16);
  return new Date(
    `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`,
  );
}

function keyed(key: string): string {
  if (encoder.encode(key).length > MAX_KEY_BYTES) {
    throw new BackupError("key-too-long", "an object key with its backup prefix passes 1,024 bytes");
  }
  return key;
}

export function blobKey(source: string, etag: string, key: string): string {
  if (!ETAG_RE.test(etag)) throw new BackupError("bad-etag", "an object has an invalid etag");
  return keyed(`${OBJECTS_PREFIX}${source}/${etag}/${key}`);
}

export function drillKey(source: string, key: string): string {
  return keyed(`${DRILL_PREFIX}${source}/${key}`);
}

function pad(page: number): string {
  if (!Number.isInteger(page) || page < 0 || page >= MAX_PAGES) {
    throw new BackupError("too-many-pages", `page ${page} is past the ${MAX_PAGES}-page limit`);
  }
  return String(page).padStart(4, "0");
}

export const runPrefix = (run: string): string => `${RUNS_PREFIX}${run}/`;
export const manifestKey = (run: string, source: string, page: number): string =>
  `${runPrefix(run)}objects/${source}/${pad(page)}.jsonl`;
export const schemaKey = (run: string): string => `${runPrefix(run)}d1/schema.json`;
export const tablePageKey = (run: string, table: string, page: number): string =>
  `${runPrefix(run)}d1/${table}/${pad(page)}.jsonl`;
export const summaryKey = (run: string): string => `${runPrefix(run)}summary.json`;
export const drillRecordKey = (finished: number): string =>
  `${DRILLS_PREFIX}${runIdAt(new Date(finished), "")}.json`;

export interface ManifestLine {
  readonly k: string;
  readonly e: string;
  readonly n: number;
  readonly s: string;
}

export function linesText(lines: readonly unknown[]): string {
  return lines.map((line) => `${JSON.stringify(line)}\n`).join("");
}

export function parseManifest(text: string): ManifestLine[] {
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const value = JSON.parse(line) as Partial<ManifestLine>;
      if (
        typeof value.k !== "string" ||
        typeof value.e !== "string" ||
        !Number.isInteger(value.n) ||
        typeof value.s !== "string" ||
        !SHA256_RE.test(value.s)
      ) {
        throw new BackupError("bad-manifest", "a manifest line is not key, etag, size and SHA-256");
      }
      return { k: value.k, e: value.e, n: value.n!, s: value.s };
    });
}

export function hex(bytes: ArrayBuffer | ArrayBufferView): string {
  const view =
    bytes instanceof ArrayBuffer
      ? new Uint8Array(bytes)
      : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from(view, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

export async function sha256Hex(text: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}

export function rollUp(hashes: readonly string[]): Promise<string> {
  return sha256Hex(hashes.join("\n"));
}

export interface SourceRecord {
  readonly objects: number;
  readonly bytes: number;
  readonly pages: number;
  readonly hash: string;
}

export interface TableRecord {
  readonly name: string;
  readonly rows: number;
  readonly pages: number;
  readonly hash: string;
}

export interface SequenceRecord {
  readonly name: string;
  readonly seq: number;
}

export interface RunSummary {
  readonly version: 1;
  readonly run: string;
  readonly sources: Record<string, SourceRecord>;
  readonly tables: TableRecord[];
  readonly sequences?: readonly SequenceRecord[] | undefined;
}

export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}
