// SPDX-License-Identifier: Apache-2.0
// Minimal structural declarations for workerd test harness (zero @cloudflare/workers-types dep).

interface D1Result<T = unknown> {
  results?: readonly T[] | undefined;
}

interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = unknown>(colName?: string): Promise<T | null>;
  run(): Promise<unknown>;
}

interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
  exec(query: string): Promise<unknown>;
}

interface R2ObjectBody {
  text(): Promise<string>;
}

interface R2Bucket {
  put(key: string, value: string): Promise<unknown>;
  get(key: string): Promise<R2ObjectBody | null>;
}

declare module "cloudflare:test" {
  export const SELF: {
    fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  };
  export const env: Record<string, unknown>;
}
