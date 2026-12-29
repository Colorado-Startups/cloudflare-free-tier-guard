// SPDX-License-Identifier: Apache-2.0
// Minimal structural declarations for workerd test harness (zero @cloudflare/workers-types dep).

interface D1Meta {
  changes?: number | undefined;
}

interface D1Result<T = unknown> {
  results?: readonly T[] | undefined;
  meta?: D1Meta | undefined;
}

interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = unknown>(colName?: string): Promise<T | null>;
  all<T = unknown>(): Promise<D1Result<T>>;
  raw<T = unknown[]>(): Promise<T[]>;
  run(): Promise<D1Result>;
}

interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
  exec(query: string): Promise<unknown>;
}

interface R2Object {
  key: string;
  size: number;
  etag: string;
  httpMetadata?: unknown;
  customMetadata?: Record<string, string>;
  checksums?: { sha256?: ArrayBuffer };
}

interface R2ObjectBody extends R2Object {
  body: ReadableStream<Uint8Array>;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
}

interface R2Objects {
  objects: R2Object[];
  truncated: boolean;
  cursor?: string;
  delimitedPrefixes?: string[];
}

interface R2Bucket {
  list(options?: { prefix?: string; delimiter?: string; cursor?: string; limit?: number }): Promise<R2Objects>;
  head(key: string): Promise<R2Object | null>;
  get(key: string): Promise<R2ObjectBody | null>;
  get(key: string, options: { onlyIf?: { etagMatches?: string } }): Promise<R2ObjectBody | R2Object | null>;
  put(
    key: string,
    value: ReadableStream<Uint8Array> | string | ArrayBuffer | ArrayBufferView,
    options?: { sha256?: string; httpMetadata?: unknown; customMetadata?: Record<string, string> },
  ): Promise<R2Object>;
  delete(keys: string | string[]): Promise<void>;
}

interface SqlStorageCursor<T = Record<string, unknown>> {
  readonly rowsRead: number;
  readonly rowsWritten: number;
  readonly columnNames: string[];
  toArray(): T[];
}

interface SqlStorage {
  readonly databaseSize: number;
  exec(query: string, ...bindings: unknown[]): SqlStorageCursor;
}

interface DurableObjectStorage {
  readonly sql: SqlStorage;
  transactionSync<T>(closure: () => T): T;
}

interface DurableObjectState {
  readonly storage: DurableObjectStorage;
  acceptWebSocket(ws: WebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): WebSocket[];
  setWebSocketAutoResponse?(pair: unknown): void;
}

interface DurableObjectId {
  toString(): string;
}

interface DurableObjectStub {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

interface DurableObjectNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): DurableObjectStub;
}

declare module "cloudflare:test" {
  export const SELF: {
    fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  };
  export const env: Record<string, unknown>;
}
