// SPDX-License-Identifier: Apache-2.0
// Streaming body caps, constant-time equality, Origin/CSRF verification, and bounded LRU rate limiting.
// Zero node:* imports.

export const DEFAULT_MAX_BODY_BYTES = 512 * 1024;
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const encoder = new TextEncoder();

export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const payloadA = encoder.encode(`${a.length}:${a}`);
  const payloadB = encoder.encode(`${b.length}:${b}`);
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest("SHA-256", payloadA),
    crypto.subtle.digest("SHA-256", payloadB),
  ]);
  const viewA = new Uint8Array(digestA);
  const viewB = new Uint8Array(digestB);
  let diff = a.length ^ b.length;
  for (let i = 0; i < viewA.length; i += 1) {
    diff |= viewA[i]! ^ viewB[i]!;
  }
  return diff === 0;
}

export type BoundedBodyResult =
  | { readonly ok: true; readonly bytes: Uint8Array; readonly text: string }
  | { readonly ok: false; readonly status: 400 | 413; readonly error: string };

export async function readBoundedBody(
  request: Request,
  maxBytes: number = DEFAULT_MAX_BODY_BYTES,
): Promise<BoundedBodyResult> {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError("maxBytes must be a positive integer");
  }
  const lenHeader = request.headers.get("content-length");
  if (lenHeader !== null) {
    const trimmed = lenHeader.trim();
    if (!/^\d+$/.test(trimmed)) {
      return { ok: false, status: 400, error: "invalid_content_length" };
    }
    const declared = Number(trimmed);
    if (!Number.isSafeInteger(declared) || declared > maxBytes) {
      return { ok: false, status: 413, error: "payload_too_large" };
    }
  }
  if (!request.body) {
    return { ok: true, bytes: new Uint8Array(0), text: "" };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel("payload_too_large").catch(() => {});
        return { ok: false, status: 413, error: "payload_too_large" };
      }
      chunks.push(chunk);
    }
  } catch {
    return { ok: false, status: 400, error: "unreadable_body" };
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(merged);
    return { ok: true, bytes: merged, text };
  } catch {
    return { ok: false, status: 400, error: "invalid_utf8" };
  }
}

export interface CsrfCheckOptions {
  readonly allowedFetchSites?: readonly string[] | undefined;
  readonly allowMissingOrigin?: boolean | undefined;
  readonly csrfHeader?: string | undefined;
  readonly verifyCsrf?: ((token: string, request: Request) => boolean | Promise<boolean>) | undefined;
  readonly expectedCsrf?: string | undefined;
}

export type CsrfCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: 403; readonly error: string };

export async function checkOriginAndCsrf(
  request: Request,
  allowedOrigin: string,
  opts: CsrfCheckOptions = {},
): Promise<CsrfCheckResult> {
  const method = String(request.method || "GET").toUpperCase();
  if (!MUTATING_METHODS.has(method)) {
    return { ok: true };
  }
  const allowedSites =
    Array.isArray(opts.allowedFetchSites) && opts.allowedFetchSites.length > 0
      ? opts.allowedFetchSites
      : ["same-origin"];
  const sfs = request.headers.get("sec-fetch-site");
  if (sfs !== null && !allowedSites.includes(sfs)) {
    return { ok: false, status: 403, error: "forbidden_fetch_site" };
  }
  const reqOrigin = request.headers.get("origin");
  if (reqOrigin === null) {
    if (opts.allowMissingOrigin !== true) {
      return { ok: false, status: 403, error: "missing_origin" };
    }
  } else if (reqOrigin !== allowedOrigin) {
    return { ok: false, status: 403, error: "invalid_origin" };
  }

  const csrfHeader = opts.csrfHeader || "x-csrf-token";
  if (typeof opts.verifyCsrf === "function" || typeof opts.expectedCsrf === "string") {
    const token = request.headers.get(csrfHeader) || "";
    if (!token) {
      return { ok: false, status: 403, error: "invalid_csrf" };
    }
    const valid =
      typeof opts.verifyCsrf === "function"
        ? await opts.verifyCsrf(token, request)
        : await timingSafeEqual(token, opts.expectedCsrf ?? "");
    if (!valid) {
      return { ok: false, status: 403, error: "invalid_csrf" };
    }
  }
  return { ok: true };
}

export interface RateLimiterOptions {
  readonly maxRequests?: number | undefined;
  readonly windowMs?: number | undefined;
  readonly maxKeys?: number | undefined;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly resetMs: number;
  readonly retryAfterSec: number;
}

export interface RateLimiter {
  check(rawKey: string, now?: number): RateLimitDecision;
  size(): number;
}

export function createRateLimiter(options: RateLimiterOptions = {}): RateLimiter {
  const maxRequests = options.maxRequests ?? 120;
  const windowMs = options.windowMs ?? 60_000;
  const maxKeys = options.maxKeys ?? 2048;
  if (!Number.isInteger(maxRequests) || maxRequests <= 0) {
    throw new RangeError("maxRequests must be a positive integer");
  }
  if (!Number.isInteger(windowMs) || windowMs <= 0) {
    throw new RangeError("windowMs must be a positive integer");
  }
  if (!Number.isInteger(maxKeys) || maxKeys <= 0) {
    throw new RangeError("maxKeys must be a positive integer");
  }
  const buckets = new Map<string, { count: number; resetAt: number }>();

  function prune(now: number): void {
    for (const [k, entry] of buckets) {
      if (entry.resetAt <= now) buckets.delete(k);
    }
    while (buckets.size >= maxKeys) {
      const oldest = buckets.keys().next().value;
      if (oldest === undefined) break;
      buckets.delete(oldest);
    }
  }

  return {
    check(rawKey: string, now: number = Date.now()): RateLimitDecision {
      const key = String(rawKey || "anonymous");
      let entry = buckets.get(key);
      if (entry && entry.resetAt <= now) {
        buckets.delete(key);
        entry = undefined;
      }
      if (!entry) {
        if (buckets.size >= maxKeys) prune(now);
        entry = { count: 1, resetAt: now + windowMs };
        buckets.set(key, entry);
        return {
          allowed: true,
          remaining: Math.max(0, maxRequests - 1),
          resetMs: entry.resetAt - now,
          retryAfterSec: 0,
        };
      }
      buckets.delete(key);
      buckets.set(key, entry);
      if (entry.count >= maxRequests) {
        const resetMs = Math.max(0, entry.resetAt - now);
        return {
          allowed: false,
          remaining: 0,
          resetMs,
          retryAfterSec: Math.max(1, Math.ceil(resetMs / 1000)),
        };
      }
      entry.count += 1;
      const resetMs = Math.max(0, entry.resetAt - now);
      return {
        allowed: true,
        remaining: Math.max(0, maxRequests - entry.count),
        resetMs,
        retryAfterSec: 0,
      };
    },
    size(): number {
      return buckets.size;
    },
  };
}
