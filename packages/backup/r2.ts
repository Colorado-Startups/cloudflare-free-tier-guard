// SPDX-License-Identifier: Apache-2.0
// R2 backup and restore helpers: immutable versioned object copying, free-tier
// byte/write caps, prefix isolation checks, and SHA-256 restore verification.
// Zero node:* imports: compatible with Cloudflare Workers (workerd) and Node >=24.

import {
  BackupError,
  DEFAULT_BACKUP_POLICY,
  blobKey,
  hex,
  linesText,
  manifestKey,
  mapLimit,
  parseManifest,
  sha256Hex,
  utf8ByteLength,
  type BackupCode,
  type ManifestLine,
} from "./layout.js";

export interface BackupR2ObjectLike {
  readonly key: string;
  readonly size: number;
  readonly etag: string;
  readonly httpMetadata?: unknown;
  readonly customMetadata?: Readonly<Record<string, string>> | undefined;
  readonly checksums?: { readonly sha256?: ArrayBuffer | undefined } | undefined;
}

export interface BackupR2ObjectBodyLike extends BackupR2ObjectLike {
  readonly body: ReadableStream<Uint8Array>;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
}

export interface BackupR2ObjectsLike {
  readonly objects: readonly BackupR2ObjectLike[];
  readonly truncated: boolean;
  readonly cursor?: string | undefined;
  readonly delimitedPrefixes?: readonly string[] | undefined;
}

export interface BackupR2BucketLike {
  list(options?: {
    prefix?: string | undefined;
    delimiter?: string | undefined;
    cursor?: string | undefined;
    limit?: number | undefined;
  }): Promise<BackupR2ObjectsLike>;
  head(key: string): Promise<BackupR2ObjectLike | null>;
  get(
    key: string,
    options?: { onlyIf?: { etagMatches?: string | undefined } | undefined },
  ): Promise<BackupR2ObjectBodyLike | BackupR2ObjectLike | null>;
  put(
    key: string,
    value: ReadableStream<Uint8Array> | string | ArrayBuffer | ArrayBufferView,
    options?: {
      sha256?: string | undefined;
      httpMetadata?: unknown;
      customMetadata?: Record<string, string> | undefined;
    },
  ): Promise<BackupR2ObjectLike>;
  delete(keys: string | string[]): Promise<void>;
}

export type HashBody = (body: ReadableStream<Uint8Array>) => Promise<string>;

/**
 * Computes lowercase hex SHA-256 of a `ReadableStream`. Uses native
 * `crypto.DigestStream` on Cloudflare Workers (`workerd`) and falls back to
 * Web Crypto `crypto.subtle.digest` when running outside `workerd`.
 */
export const digestBody: HashBody = async (body) => {
  const digestCtor = (
    globalThis.crypto as unknown as {
      DigestStream?: new (algorithm: string) => WritableStream<Uint8Array> & {
        digest: Promise<ArrayBuffer>;
      };
    }
  ).DigestStream;
  if (typeof digestCtor === "function") {
    const digest = new digestCtor("SHA-256");
    await body.pipeTo(digest);
    return hex(await digest.digest);
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return hex(await crypto.subtle.digest("SHA-256", merged));
};

const CONCURRENCY = 8;

export interface Measure {
  readonly objects: number;
  readonly bytes: number;
}

export async function measure(
  bucket: BackupR2BucketLike,
  prefix?: string,
  pageSize: number = DEFAULT_BACKUP_POLICY.pageSize,
): Promise<Measure> {
  let objects = 0;
  let bytes = 0;
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix, cursor, limit: pageSize });
    objects += listed.objects.length;
    bytes += listed.objects.reduce((sum, object) => sum + object.size, 0);
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return { objects, bytes };
}

/** Refuses a bucket holding anything outside `allowed` top-level prefixes. */
export async function onlyUnder(
  bucket: BackupR2BucketLike,
  allowed: readonly string[],
  code: BackupCode,
  pageSize: number = DEFAULT_BACKUP_POLICY.pageSize,
): Promise<void> {
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ delimiter: "/", cursor, limit: pageSize });
    const stray =
      listed.objects.length +
      (listed.delimitedPrefixes ?? []).filter((prefix) => !allowed.includes(prefix)).length;
    if (stray > 0) {
      throw new BackupError(
        code,
        `the bucket holds ${stray} top-level ${stray === 1 ? "entry" : "entries"} the backup did not write`,
      );
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
}

export async function isEmpty(bucket: BackupR2BucketLike): Promise<boolean> {
  return (await bucket.list({ limit: 1 })).objects.length === 0;
}

export async function deleteUnder(
  bucket: BackupR2BucketLike,
  prefix: string,
  pageSize: number = DEFAULT_BACKUP_POLICY.pageSize,
): Promise<number> {
  let deleted = 0;
  for (;;) {
    const listed = await bucket.list({ prefix, limit: pageSize });
    if (listed.objects.length === 0) return deleted;
    await bucket.delete(listed.objects.map((object) => object.key));
    deleted += listed.objects.length;
  }
}

export interface BackupBudget {
  readonly bytes: number;
  readonly writes: number;
}

export interface CopiedPage {
  readonly cursor: string | null;
  readonly objects: number;
  readonly bytes: number;
  readonly copied: number;
  readonly copiedBytes: number;
  readonly manifestBytes: number;
  readonly skipped: number;
  readonly hash: string;
}

export interface R2CopyOptions {
  readonly shaMetaKey?: string | undefined;
  readonly pageSize?: number | undefined;
}

type Got = BackupR2ObjectBodyLike | BackupR2ObjectLike | null;
const hasBody = (got: Got): got is BackupR2ObjectBodyLike => got !== null && "body" in got;

/** Copies one page of a source bucket into the immutable backup bucket within budget. */
export async function copyPage(
  source: BackupR2BucketLike,
  backup: BackupR2BucketLike,
  name: string,
  run: string,
  page: number,
  cursor: string | undefined,
  hash: HashBody,
  budget: BackupBudget,
  opts: R2CopyOptions = {},
): Promise<CopiedPage> {
  const shaMetaKey = opts.shaMetaKey ?? DEFAULT_BACKUP_POLICY.shaMetaKey;
  const pageSize = opts.pageSize ?? DEFAULT_BACKUP_POLICY.pageSize;

  const listed = await source.list({ cursor, limit: pageSize });
  const seen = await mapLimit(listed.objects, CONCURRENCY, async (object) => {
    const key = blobKey(name, object.etag, object.key);
    return { object, key, held: await backup.head(key) };
  });

  const fresh = seen.filter((entry) => entry.held === null);
  const freshBytes = fresh.reduce((sum, entry) => sum + entry.object.size, 0);
  const estManifestBytes = utf8ByteLength(
    linesText(
      seen.map(({ object }) => ({
        k: object.key,
        e: object.etag,
        n: object.size,
        s: "0".repeat(64),
      })),
    ),
  );
  if (freshBytes + estManifestBytes > budget.bytes) {
    throw new BackupError(
      "storage-cap",
      `${fresh.length} new objects (${freshBytes} bytes) plus manifest (${estManifestBytes} bytes) would pass the free-tier storage cap`,
    );
  }
  if (fresh.length + 1 > budget.writes) {
    throw new BackupError("write-cap", `${fresh.length} new objects would pass this run's write cap`);
  }

  const lines = await mapLimit(seen, CONCURRENCY, async ({ object, key, held }): Promise<ManifestLine | null> => {
    if (held) {
      const sha = held.customMetadata?.[shaMetaKey];
      if (!sha) throw new BackupError("copy-without-hash", "a backup copy has no recorded SHA-256");
      return { k: object.key, e: object.etag, n: object.size, s: sha };
    }
    const onlyIf = { etagMatches: object.etag };
    const first: Got = await source.get(object.key, { onlyIf });
    if (!hasBody(first)) return null;
    const sha = await hash(first.body);
    const second: Got = await source.get(object.key, { onlyIf });
    if (!hasBody(second)) return null;
    const stored = await backup.put(key, second.body, {
      sha256: sha,
      httpMetadata: second.httpMetadata,
      customMetadata: { ...(second.customMetadata ?? {}), [shaMetaKey]: sha },
    });
    if (stored.size !== object.size) {
      throw new BackupError("size-mismatch", "a backup copy is not the size of its original");
    }
    return { k: object.key, e: object.etag, n: object.size, s: sha };
  });

  const kept = lines.filter((line): line is ManifestLine => line !== null);
  const copied = seen.filter((entry, index) => entry.held === null && lines[index] !== null);
  const copiedBytes = copied.reduce((sum, entry) => sum + entry.object.size, 0);
  const text = linesText(kept);
  const manifestBytes = utf8ByteLength(text);
  if (copiedBytes + manifestBytes > budget.bytes) {
    throw new BackupError(
      "storage-cap",
      `copying ${copiedBytes} object bytes plus ${manifestBytes} manifest bytes would pass the free-tier storage cap`,
    );
  }
  if (copied.length + 1 > budget.writes) {
    throw new BackupError(
      "write-cap",
      `writing ${copied.length} objects plus manifest would pass this run's write cap`,
    );
  }
  await backup.put(manifestKey(run, name, page), text, {
    httpMetadata: { contentType: "application/x-ndjson" },
  });
  return {
    cursor: listed.truncated ? (listed.cursor ?? null) : null,
    objects: kept.length,
    bytes: kept.reduce((sum, line) => sum + line.n, 0),
    copied: copied.length,
    copiedBytes,
    manifestBytes,
    skipped: lines.length - kept.length,
    hash: await sha256Hex(text),
  };
}

export interface RestoredPage {
  readonly objects: number;
  readonly bytes: number;
  readonly failed: number;
  readonly hash: string;
}

/** Restores one manifest page into `target`, verifying SHA-256 and size on every write. */
export async function restorePage(
  backup: BackupR2BucketLike,
  target: BackupR2BucketLike,
  targetKey: (key: string) => string,
  name: string,
  run: string,
  page: number,
  opts: Pick<R2CopyOptions, "shaMetaKey"> = {},
): Promise<RestoredPage> {
  const shaMetaKey = opts.shaMetaKey ?? DEFAULT_BACKUP_POLICY.shaMetaKey;
  const manifest = await backup.get(manifestKey(run, name, page));
  if (!hasBody(manifest)) {
    throw new BackupError("manifest-missing", `page ${page} of a run's manifest is missing`);
  }
  const text = await manifest.text();
  const lines = parseManifest(text);
  const results = await mapLimit(lines, CONCURRENCY, async (line) => {
    const copy = await backup.get(blobKey(name, line.e, line.k));
    if (!hasBody(copy)) return false;
    const custom: Record<string, string> = {};
    for (const [k, v] of Object.entries(copy.customMetadata ?? {})) {
      if (k !== shaMetaKey) custom[k] = v;
    }
    try {
      const stored = await target.put(targetKey(line.k), copy.body, {
        sha256: line.s,
        httpMetadata: copy.httpMetadata,
        customMetadata: custom,
      });
      const sum = stored.checksums?.sha256;
      return stored.size === line.n && sum !== undefined && hex(sum) === line.s;
    } catch {
      return false;
    }
  });
  const restored = lines.filter((_, index) => results[index]);
  return {
    objects: restored.length,
    bytes: restored.reduce((sum, line) => sum + line.n, 0),
    failed: lines.length - restored.length,
    hash: await sha256Hex(text),
  };
}
