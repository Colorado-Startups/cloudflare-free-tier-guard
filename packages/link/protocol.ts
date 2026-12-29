// SPDX-License-Identifier: Apache-2.0
// Transport-only protocol limits, frame validation, and safe error helpers
// for the hibernating Durable Object WebSocket /link relay (CFG-8).
// Zero runtime dependencies and zero node:* imports.

import { jsonResponse } from "../edge/headers.js";

const encoder = new TextEncoder();
const UNSAFE_HEADER_VALUE_CHARS = /[\r\n\u0000-\u001f\u007f]/;
const VALID_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export interface LinkLimits {
  readonly maxBodyBytes: number;
  readonly maxFrameBytes: number;
  readonly waitTimeoutMs: number;
  readonly maxConcurrentAsks: number;
  readonly maxPendingHandshakes: number;
  readonly maxHeaderCount: number;
  readonly maxHeaderValueBytes: number;
  readonly perIpMaxRequests: number;
  readonly perIpWindowMs: number;
  readonly perIpMaxKeys: number;
  readonly perIpMaxUpgrades: number;
  readonly pingRequest: string;
  readonly pongResponse: string;
  readonly forwardHeaders: readonly string[];
  readonly returnHeaders: readonly string[];
  readonly allowedMethods: readonly string[];
}

export const DEFAULT_LINK_LIMITS: LinkLimits = Object.freeze({
  maxBodyBytes: 512 * 1024,
  maxFrameBytes: 1_048_576,
  waitTimeoutMs: 5 * 60_000,
  maxConcurrentAsks: 64,
  maxPendingHandshakes: 4,
  maxHeaderCount: 32,
  maxHeaderValueBytes: 4_096,
  perIpMaxRequests: 120,
  perIpWindowMs: 60_000,
  perIpMaxKeys: 2_048,
  perIpMaxUpgrades: 20,
  pingRequest: "ping",
  pongResponse: "pong",
  forwardHeaders: Object.freeze([
    "content-type",
    "accept",
    "mcp-session-id",
    "mcp-protocol-version",
    "last-event-id",
  ]),
  returnHeaders: Object.freeze([
    "content-type",
    "mcp-session-id",
    "cache-control",
  ]),
  allowedMethods: Object.freeze(["GET", "POST", "DELETE"]),
});

export interface LinkHelloFrame {
  readonly type: "hello";
  readonly nonce: string;
}

export interface LinkReadyFrame {
  readonly type: "ready";
}

export interface LinkRequestFrame {
  readonly type: "request";
  readonly id: number;
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

export interface LinkCancelFrame {
  readonly type: "cancel";
  readonly id: number;
}

export type LinkServerFrame =
  | LinkHelloFrame
  | LinkReadyFrame
  | LinkRequestFrame
  | LinkCancelFrame;

export interface LinkAuthFrame {
  readonly type: "auth";
  readonly mac?: string | undefined;
  readonly token?: string | undefined;
  readonly [key: string]: unknown;
}

export interface LinkHeadFrame {
  readonly type: "head";
  readonly id: number;
  readonly status: number;
  readonly headers?: Record<string, string> | undefined;
}

export interface LinkChunkFrame {
  readonly type: "chunk";
  readonly id: number;
  readonly data: string;
}

export interface LinkEndFrame {
  readonly type: "end";
  readonly id: number;
}

export interface LinkFailFrame {
  readonly type: "fail";
  readonly id: number;
  readonly reason?: string | undefined;
}

export type LinkClientFrame =
  | LinkAuthFrame
  | LinkHeadFrame
  | LinkChunkFrame
  | LinkEndFrame
  | LinkFailFrame;

export type LinkFrameParseResult =
  | { readonly ok: true; readonly frame: Record<string, unknown> }
  | { readonly ok: false; readonly closeCode: 1003 | 1007 | 1009; readonly error: string };

export type LinkClientFrameValidationResult =
  | { readonly ok: true; readonly kind: "auth"; readonly frame: LinkAuthFrame }
  | { readonly ok: true; readonly kind: "head"; readonly frame: LinkHeadFrame }
  | { readonly ok: true; readonly kind: "chunk"; readonly frame: LinkChunkFrame }
  | { readonly ok: true; readonly kind: "end"; readonly frame: LinkEndFrame }
  | { readonly ok: true; readonly kind: "fail"; readonly frame: LinkFailFrame }
  | { readonly ok: true; readonly kind: "custom"; readonly frame: Record<string, unknown> }
  | { readonly ok: false; readonly error: string };

export interface LinkHeaderFilterOptions {
  readonly maxCount?: number | undefined;
  readonly maxValueBytes?: number | undefined;
}

export interface LinkJsonRpcErrorOptions {
  readonly code?: number | undefined;
  readonly retryAfterSeconds?: number | undefined;
  readonly headers?: HeadersInit | undefined;
}

function assertPositiveSafeInteger(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive safe integer`);
  }
  return value;
}

function assertNonNegativeSafeInteger(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

function normalizeHeaderAllowlist(values: readonly string[] | undefined, fallback: readonly string[], label: string): readonly string[] {
  const source = values ?? fallback;
  if (!Array.isArray(source)) {
    throw new RangeError(`${label} must be an array of header names`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of source) {
    if (typeof item !== "string") {
      throw new RangeError(`${label} entries must be strings`);
    }
    const lower = item.trim().toLowerCase();
    if (!lower || !VALID_HEADER_NAME.test(lower)) {
      throw new RangeError(`${label} contains invalid header name`);
    }
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(lower);
    }
  }
  return Object.freeze(out);
}

function normalizeAllowedMethods(values: readonly string[] | undefined): readonly string[] {
  const source = values ?? DEFAULT_LINK_LIMITS.allowedMethods;
  if (!Array.isArray(source) || source.length === 0) {
    throw new RangeError("allowedMethods must be a non-empty array of HTTP methods");
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of source) {
    if (typeof item !== "string") {
      throw new RangeError("allowedMethods entries must be strings");
    }
    const upper = item.trim().toUpperCase();
    if (!/^[A-Z]+$/.test(upper)) {
      throw new RangeError("allowedMethods contains invalid HTTP method");
    }
    if (!seen.has(upper)) {
      seen.add(upper);
      out.push(upper);
    }
  }
  return Object.freeze(out);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Validates and deeply freezes relay limits merged with `DEFAULT_LINK_LIMITS`.
 */
export function normalizeLinkLimits(overrides: Partial<LinkLimits> = {}): LinkLimits {
  const pingRequest = overrides.pingRequest ?? DEFAULT_LINK_LIMITS.pingRequest;
  const pongResponse = overrides.pongResponse ?? DEFAULT_LINK_LIMITS.pongResponse;
  if (typeof pingRequest !== "string" || pingRequest.length === 0) {
    throw new RangeError("pingRequest must be a non-empty string");
  }
  if (typeof pongResponse !== "string" || pongResponse.length === 0) {
    throw new RangeError("pongResponse must be a non-empty string");
  }

  return Object.freeze({
    maxBodyBytes: assertPositiveSafeInteger(
      overrides.maxBodyBytes ?? DEFAULT_LINK_LIMITS.maxBodyBytes,
      "maxBodyBytes",
    ),
    maxFrameBytes: assertPositiveSafeInteger(
      overrides.maxFrameBytes ?? DEFAULT_LINK_LIMITS.maxFrameBytes,
      "maxFrameBytes",
    ),
    waitTimeoutMs: assertPositiveSafeInteger(
      overrides.waitTimeoutMs ?? DEFAULT_LINK_LIMITS.waitTimeoutMs,
      "waitTimeoutMs",
    ),
    maxConcurrentAsks: assertPositiveSafeInteger(
      overrides.maxConcurrentAsks ?? DEFAULT_LINK_LIMITS.maxConcurrentAsks,
      "maxConcurrentAsks",
    ),
    maxPendingHandshakes: assertPositiveSafeInteger(
      overrides.maxPendingHandshakes ?? DEFAULT_LINK_LIMITS.maxPendingHandshakes,
      "maxPendingHandshakes",
    ),
    maxHeaderCount: assertPositiveSafeInteger(
      overrides.maxHeaderCount ?? DEFAULT_LINK_LIMITS.maxHeaderCount,
      "maxHeaderCount",
    ),
    maxHeaderValueBytes: assertPositiveSafeInteger(
      overrides.maxHeaderValueBytes ?? DEFAULT_LINK_LIMITS.maxHeaderValueBytes,
      "maxHeaderValueBytes",
    ),
    perIpMaxRequests: assertPositiveSafeInteger(
      overrides.perIpMaxRequests ?? DEFAULT_LINK_LIMITS.perIpMaxRequests,
      "perIpMaxRequests",
    ),
    perIpWindowMs: assertPositiveSafeInteger(
      overrides.perIpWindowMs ?? DEFAULT_LINK_LIMITS.perIpWindowMs,
      "perIpWindowMs",
    ),
    perIpMaxKeys: assertPositiveSafeInteger(
      overrides.perIpMaxKeys ?? DEFAULT_LINK_LIMITS.perIpMaxKeys,
      "perIpMaxKeys",
    ),
    perIpMaxUpgrades: assertPositiveSafeInteger(
      overrides.perIpMaxUpgrades ?? DEFAULT_LINK_LIMITS.perIpMaxUpgrades,
      "perIpMaxUpgrades",
    ),
    pingRequest,
    pongResponse,
    forwardHeaders: normalizeHeaderAllowlist(
      overrides.forwardHeaders,
      DEFAULT_LINK_LIMITS.forwardHeaders,
      "forwardHeaders",
    ),
    returnHeaders: normalizeHeaderAllowlist(
      overrides.returnHeaders,
      DEFAULT_LINK_LIMITS.returnHeaders,
      "returnHeaders",
    ),
    allowedMethods: normalizeAllowedMethods(overrides.allowedMethods),
  });
}

/**
 * Parses a raw WebSocket message into a JSON frame object with a non-empty `type`.
 */
export function parseLinkFrame(
  raw: unknown,
  maxFrameBytes: number = DEFAULT_LINK_LIMITS.maxFrameBytes,
): LinkFrameParseResult {
  const limit = assertPositiveSafeInteger(maxFrameBytes, "maxFrameBytes");
  if (typeof raw !== "string") {
    return { ok: false, closeCode: 1003, error: "text_frames_only" };
  }
  if (encoder.encode(raw).byteLength > limit) {
    return { ok: false, closeCode: 1009, error: "frame_too_large" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, closeCode: 1007, error: "invalid_json" };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, closeCode: 1007, error: "frame_must_be_object" };
  }
  if (typeof parsed.type !== "string" || parsed.type.length === 0) {
    return { ok: false, closeCode: 1007, error: "missing_frame_type" };
  }
  return { ok: true, frame: parsed };
}

/**
 * Copies allowlisted headers from a `Headers` instance or plain object while
 * dropping entries with invalid names, control chars, or oversized values.
 */
export function filterRelayHeaders(
  source: Headers | Record<string, unknown> | undefined,
  allowlist: readonly string[],
  opts: LinkHeaderFilterOptions = {},
): Record<string, string> {
  const maxCount = assertPositiveSafeInteger(
    opts.maxCount ?? DEFAULT_LINK_LIMITS.maxHeaderCount,
    "maxCount",
  );
  const maxValueBytes = assertPositiveSafeInteger(
    opts.maxValueBytes ?? DEFAULT_LINK_LIMITS.maxHeaderValueBytes,
    "maxValueBytes",
  );
  const out: Record<string, string> = {};
  if (!source) return out;

  const allowed = new Set(allowlist.map((name) => name.toLowerCase()));
  let count = 0;

  if (source instanceof Headers) {
    for (const name of allowed) {
      if (count >= maxCount) break;
      const value = source.get(name);
      if (value === null) continue;
      if (UNSAFE_HEADER_VALUE_CHARS.test(value)) continue;
      if (encoder.encode(value).byteLength > maxValueBytes) continue;
      out[name] = value;
      count += 1;
    }
    return out;
  }

  for (const [key, rawValue] of Object.entries(source)) {
    if (count >= maxCount) break;
    const lower = key.toLowerCase();
    if (!allowed.has(lower) || !VALID_HEADER_NAME.test(lower)) continue;
    if (typeof rawValue !== "string") continue;
    if (UNSAFE_HEADER_VALUE_CHARS.test(rawValue)) continue;
    if (encoder.encode(rawValue).byteLength > maxValueBytes) continue;
    out[lower] = rawValue;
    count += 1;
  }
  return out;
}

function isPositiveSafeId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * Validates a parsed client WebSocket frame against relay protocol rules.
 * Unknown frame types pass through as `kind: "custom"` for caller `onMessage` hooks.
 */
export function validateLinkClientFrame(
  frame: Record<string, unknown>,
  limits: Partial<LinkLimits> = {},
): LinkClientFrameValidationResult {
  const maxFrameBytes = assertPositiveSafeInteger(
    limits.maxFrameBytes ?? DEFAULT_LINK_LIMITS.maxFrameBytes,
    "maxFrameBytes",
  );
  const maxHeaderCount = assertPositiveSafeInteger(
    limits.maxHeaderCount ?? DEFAULT_LINK_LIMITS.maxHeaderCount,
    "maxHeaderCount",
  );
  const maxHeaderValueBytes = assertPositiveSafeInteger(
    limits.maxHeaderValueBytes ?? DEFAULT_LINK_LIMITS.maxHeaderValueBytes,
    "maxHeaderValueBytes",
  );
  const returnHeaders = limits.returnHeaders ?? DEFAULT_LINK_LIMITS.returnHeaders;

  switch (frame.type) {
    case "auth":
      return { ok: true, kind: "auth", frame: frame as LinkAuthFrame };
    case "head": {
      if (!isPositiveSafeId(frame.id)) {
        return { ok: false, error: "invalid_head_id" };
      }
      if (
        typeof frame.status !== "number" ||
        !Number.isInteger(frame.status) ||
        frame.status < 200 ||
        frame.status > 599
      ) {
        return { ok: false, error: "invalid_head_status" };
      }
      let headers: Record<string, string> | undefined;
      if (frame.headers !== undefined) {
        if (!isPlainObject(frame.headers)) {
          return { ok: false, error: "invalid_head_headers" };
        }
        const entries = Object.entries(frame.headers);
        if (entries.length > maxHeaderCount) {
          return { ok: false, error: "too_many_head_headers" };
        }
        for (const [k, v] of entries) {
          if (!VALID_HEADER_NAME.test(k) || typeof v !== "string") {
            return { ok: false, error: "invalid_head_header_entry" };
          }
          if (UNSAFE_HEADER_VALUE_CHARS.test(v)) {
            return { ok: false, error: "unsafe_head_header_value" };
          }
          if (encoder.encode(v).byteLength > maxHeaderValueBytes) {
            return { ok: false, error: "head_header_value_too_large" };
          }
        }
        headers = filterRelayHeaders(frame.headers, returnHeaders, {
          maxCount: maxHeaderCount,
          maxValueBytes: maxHeaderValueBytes,
        });
      }
      return {
        ok: true,
        kind: "head",
        frame: {
          type: "head",
          id: frame.id,
          status: frame.status,
          ...(headers !== undefined ? { headers } : {}),
        },
      };
    }
    case "chunk": {
      if (!isPositiveSafeId(frame.id)) {
        return { ok: false, error: "invalid_chunk_id" };
      }
      if (typeof frame.data !== "string") {
        return { ok: false, error: "invalid_chunk_data" };
      }
      if (encoder.encode(frame.data).byteLength > maxFrameBytes) {
        return { ok: false, error: "chunk_too_large" };
      }
      return {
        ok: true,
        kind: "chunk",
        frame: {
          type: "chunk",
          id: frame.id,
          data: frame.data,
        },
      };
    }
    case "end": {
      if (!isPositiveSafeId(frame.id)) {
        return { ok: false, error: "invalid_end_id" };
      }
      return { ok: true, kind: "end", frame: { type: "end", id: frame.id } };
    }
    case "fail": {
      if (!isPositiveSafeId(frame.id)) {
        return { ok: false, error: "invalid_fail_id" };
      }
      if (frame.reason !== undefined && typeof frame.reason !== "string") {
        return { ok: false, error: "invalid_fail_reason" };
      }
      return {
        ok: true,
        kind: "fail",
        frame: {
          type: "fail",
          id: frame.id,
          ...(frame.reason !== undefined ? { reason: frame.reason } : {}),
        },
      };
    }
    default:
      return { ok: true, kind: "custom", frame };
  }
}

/**
 * Returns a hardened JSON-RPC 2.0 error response with `no-store`, `nosniff`,
 * optional validated `Retry-After`, and optional caller headers (e.g. `WWW-Authenticate`).
 */
export function createLinkJsonRpcErrorResponse(
  status: number,
  message: string,
  options: LinkJsonRpcErrorOptions = {},
): Response {
  const code = options.code ?? -32000;
  const headers = new Headers(options.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  if (options.retryAfterSeconds !== undefined) {
    assertNonNegativeSafeInteger(options.retryAfterSeconds, "retryAfterSeconds");
    headers.set("Retry-After", String(options.retryAfterSeconds));
  }
  return jsonResponse(
    { jsonrpc: "2.0", id: null, error: { code, message } },
    status,
    headers,
  );
}
