// SPDX-License-Identifier: Apache-2.0
// SEP-2127 MCP Server Card builder and Worker handler with deterministic ETag/304 and CORS.
// Zero node:* imports.

import { applySecurityHeaders } from "./headers.js";
import { assertSafeHttpsUrl, requireSafeText, stripTrailingSlashes } from "./url.js";

export const SERVER_CARD_SCHEMA = "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json";
export const SERVER_CARD_MEDIA_TYPE = "application/mcp-server-card+json; charset=utf-8";
export const SERVER_CARD_CACHE_CONTROL = "public, max-age=3600";

export const SERVER_CARD_CORS_HEADERS: readonly (readonly [string, string])[] = Object.freeze([
  Object.freeze(["access-control-allow-origin", "*"] as const),
  Object.freeze(["access-control-allow-methods", "GET, HEAD, OPTIONS"] as const),
  Object.freeze(["access-control-allow-headers", "Accept, Content-Type, If-None-Match"] as const),
  Object.freeze(["access-control-expose-headers", "ETag"] as const),
]);

const OWNER_SLUG_RE = /^[A-Za-z0-9.-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;

function fnv1aHex(input: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function makeServerCardEtag(body: unknown): string {
  if (body === undefined || body === null) {
    throw new TypeError("makeServerCardEtag expects a non-null string or JSON value");
  }
  const text = typeof body === "string" ? body : JSON.stringify(body);
  if (typeof text !== "string") {
    throw new TypeError("makeServerCardEtag value is not serializable");
  }
  return `"sc-${fnv1aHex(text, 0x811c9dc5)}${fnv1aHex(text, 0x9e3779b1)}"`;
}

function stripWeakTagPrefix(tag: string): string {
  const clean = tag.trim();
  if (clean.length >= 2 && (clean[0] === "W" || clean[0] === "w") && clean[1] === "/") {
    return clean.slice(2);
  }
  return clean;
}

export function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (typeof ifNoneMatch !== "string" || !ifNoneMatch.trim()) {
    return false;
  }
  const target = stripWeakTagPrefix(String(etag || ""));
  if (!target) {
    return false;
  }
  return ifNoneMatch.split(",").some((part) => {
    const trimmed = part.trim();
    return trimmed === "*" || stripWeakTagPrefix(trimmed) === target;
  });
}

export interface ServerCardRemoteInput {
  readonly type: "streamable-http";
  readonly url: string;
}

export interface ServerCardInput {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly version: string;
  readonly remoteUrl?: string | undefined;
  readonly remotes?: readonly ServerCardRemoteInput[] | undefined;
}

export interface ServerCard {
  readonly $schema: string;
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly version: string;
  readonly remotes: readonly ServerCardRemoteInput[];
}

export function buildServerCard(input: ServerCardInput): ServerCard {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("buildServerCard expects an options object");
  }
  const name = requireSafeText(input.name, "serverCard.name");
  if (!OWNER_SLUG_RE.test(name)) {
    throw new TypeError("serverCard.name must match owner/slug (alphanumeric, dot, underscore, hyphen)");
  }
  const title = requireSafeText(input.title, "serverCard.title");
  const description = requireSafeText(input.description, "serverCard.description");
  const version = requireSafeText(input.version, "serverCard.version");

  let normalizedRemotes: ServerCardRemoteInput[];
  if (Array.isArray(input.remotes)) {
    if (input.remotes.length === 0) {
      throw new TypeError("serverCard.remotes must be a non-empty array");
    }
    normalizedRemotes = input.remotes.map((remote, idx) => {
      if (!remote || typeof remote !== "object" || Array.isArray(remote)) {
        throw new TypeError(`serverCard.remotes[${idx}] must be an object`);
      }
      if (remote.type !== "streamable-http") {
        throw new TypeError(`serverCard.remotes[${idx}].type must be streamable-http`);
      }
      const url = assertSafeHttpsUrl(remote.url, `serverCard.remotes[${idx}].url`);
      return Object.freeze({ type: "streamable-http" as const, url });
    });
  } else {
    const remoteUrl = assertSafeHttpsUrl(input.remoteUrl, "serverCard.remoteUrl");
    normalizedRemotes = [Object.freeze({ type: "streamable-http" as const, url: remoteUrl })];
  }

  return Object.freeze({
    $schema: SERVER_CARD_SCHEMA,
    name,
    title,
    description,
    version,
    remotes: Object.freeze(normalizedRemotes),
  });
}

function applyCors(headers: Headers): Headers {
  for (const [key, value] of SERVER_CARD_CORS_HEADERS) {
    headers.set(key, value);
  }
  return headers;
}

export interface ServerCardHandlerOptions {
  readonly basePath?: string | undefined;
  readonly defaultTarget?: string | undefined;
  readonly cacheControl?: string | undefined;
  readonly checkRateLimit?: ((
    request: Request,
    context: { target: string; path: string; runtimeCtx: unknown },
  ) => boolean | Promise<boolean>) | undefined;
}

export function createServerCardHandler(
  cardsByTarget: Readonly<Record<string, ServerCardInput>>,
  opts: ServerCardHandlerOptions = {},
): (request: Request, runtimeCtx?: unknown) => Promise<Response | null> {
  if (!cardsByTarget || typeof cardsByTarget !== "object" || Array.isArray(cardsByTarget)) {
    throw new TypeError("createServerCardHandler requires a card map object");
  }
  const rawBase = stripTrailingSlashes(String(opts.basePath || "/mcp").trim() || "/mcp") || "/mcp";
  const basePath = rawBase.startsWith("/") ? rawBase : `/${rawBase}`;
  const defaultTarget = typeof opts.defaultTarget === "string" ? opts.defaultTarget : "default";
  const cacheControl =
    typeof opts.cacheControl === "string" && opts.cacheControl.trim()
      ? opts.cacheControl.trim()
      : SERVER_CARD_CACHE_CONTROL;

  const serialized = new Map<string, { body: string; etag: string; path: string }>();
  for (const [target, card] of Object.entries(cardsByTarget)) {
    if (!target || target.includes("/")) {
      throw new TypeError(`Invalid server card target key: ${target}`);
    }
    const normalizedCard = buildServerCard(card);
    const body = `${JSON.stringify(normalizedCard, null, 2)}\n`;
    serialized.set(target, {
      body,
      etag: makeServerCardEtag(body),
      path: target === defaultTarget ? `${basePath}/server-card` : `${basePath}/${target}/server-card`,
    });
  }

  return async function handleServerCardRequest(request: Request, runtimeCtx: unknown = {}): Promise<Response | null> {
    const url = new URL(request.url);
    const cleanPath = stripTrailingSlashes(url.pathname);
    if (cleanPath !== `${basePath}/server-card` && !cleanPath.startsWith(`${basePath}/`)) {
      return null;
    }

    let target: string | null = null;
    let isServerCardRoute = false;
    if (cleanPath === `${basePath}/server-card`) {
      isServerCardRoute = true;
      target = serialized.has(defaultTarget) ? defaultTarget : null;
    } else {
      const rest = cleanPath.slice(basePath.length + 1);
      const parts = rest.split("/");
      if (!parts.includes("server-card")) {
        return null;
      }
      isServerCardRoute = true;
      if (parts.length === 2 && parts[1] === "server-card" && serialized.has(parts[0]!)) {
        target = parts[0]!;
      }
    }

    if (!isServerCardRoute) {
      return null;
    }

    if (!target) {
      const headers = applyCors(
        new Headers([
          ["content-type", "application/json; charset=utf-8"],
          ["cache-control", "no-store"],
        ]),
      );
      return applySecurityHeaders(
        new Response(JSON.stringify({ error: "Unknown MCP server card" }), { status: 404, headers }),
        { cacheControl: "no-store" },
      );
    }

    const entry = serialized.get(target)!;
    if (typeof opts.checkRateLimit === "function") {
      const limited = await opts.checkRateLimit(request, { target, path: entry.path, runtimeCtx });
      if (limited) {
        const headers = applyCors(
          new Headers([
            ["content-type", "application/json; charset=utf-8"],
            ["retry-after", "60"],
          ]),
        );
        return applySecurityHeaders(
          new Response(JSON.stringify({ error: "Too many requests. Try again in a minute." }), { status: 429, headers }),
          { cacheControl: "no-store" },
        );
      }
    }

    if (request.method === "OPTIONS") {
      const headers = applyCors(new Headers([["cache-control", cacheControl]]));
      return applySecurityHeaders(new Response(null, { status: 204, headers }), { cacheControl });
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      const headers = applyCors(new Headers([["allow", "GET, HEAD, OPTIONS"]]));
      return applySecurityHeaders(new Response(null, { status: 405, headers }), { cacheControl: "no-store" });
    }

    const headers = applyCors(
      new Headers([
        ["content-type", SERVER_CARD_MEDIA_TYPE],
        ["cache-control", cacheControl],
        ["etag", entry.etag],
      ]),
    );

    if (etagMatches(request.headers.get("if-none-match"), entry.etag)) {
      return applySecurityHeaders(new Response(null, { status: 304, headers }), { cacheControl });
    }

    return applySecurityHeaders(
      new Response(request.method === "HEAD" ? null : entry.body, { status: 200, headers }),
      { cacheControl },
    );
  };
}
