// SPDX-License-Identifier: Apache-2.0
// Hardened Streamable HTTP /mcp handler for Cloudflare Workers & Node web servers.
// Auth is strictly verification + RFC 9728 discovery metadata (zero token issuance).
// Zero node:* imports.

import {
  DEFAULT_MAX_BODY_BYTES,
  checkOriginAndCsrf,
  createRateLimiter,
  readBoundedBody,
  timingSafeEqual,
  type CsrfCheckOptions,
  type RateLimiterOptions,
} from "./gates.js";
import { applySecurityHeaders, jsonResponse, rpcError } from "./headers.js";
import { assertSafeHttpsUrl, stripTrailingSlashes } from "./url.js";

export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = Object.freeze([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);

export const LATEST_PROTOCOL_VERSION = "2026-07-28";
export const DEFAULT_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0]!;
export const LEGACY_PROTOCOL_VERSION = "2025-06-18";
export const DUAL_SPEC_PROTOCOL_VERSIONS: readonly string[] = Object.freeze([
  LATEST_PROTOCOL_VERSION,
  ...SUPPORTED_PROTOCOL_VERSIONS,
]);

const JSONRPC_PARSE_ERROR = -32700;
const JSONRPC_INVALID_REQUEST = -32600;
const JSONRPC_METHOD_NOT_FOUND = -32601;
const JSONRPC_INVALID_PARAMS = -32602;
const JSONRPC_INTERNAL_ERROR = -32603;
const MAX_BATCH_SIZE = 50;
const AUTH_MODES = new Set(["none", "bearer", "oauth"]);

export interface McpAuthMetadataConfig {
  readonly mode?: "none" | "bearer" | "oauth" | undefined;
  readonly bearerSecret?: string | undefined;
  readonly verifyBearer?: ((token: string, request: Request) => unknown | Promise<unknown>) | undefined;
  readonly verifyToken?: ((token: string, request: Request) => unknown | Promise<unknown>) | undefined;
  readonly verifySession?: ((request: Request, cookies: Map<string, string>) => unknown | Promise<unknown>) | undefined;
  readonly authorizationServers?: readonly string[] | undefined;
  readonly authorizationServer?: {
    readonly issuer?: string | undefined;
    readonly authorization_endpoint: string;
    readonly token_endpoint: string;
    readonly registration_endpoint?: string | undefined;
    readonly response_types_supported?: readonly string[] | undefined;
    readonly grant_types_supported?: readonly string[] | undefined;
    readonly code_challenge_methods_supported?: readonly string[] | undefined;
    readonly token_endpoint_auth_methods_supported?: readonly string[] | undefined;
    readonly scopes_supported?: readonly string[] | undefined;
  } | undefined;
  readonly scopesSupported?: readonly string[] | undefined;
  readonly resourceName?: string | undefined;
  readonly resourceDocumentation?: string | undefined;
}

export interface McpAuthResult {
  readonly ok: boolean;
  readonly via?: "none" | "bearer" | "session" | "public_discovery" | undefined;
  readonly principal?: unknown;
  readonly status?: number | undefined;
  readonly error?: string | undefined;
  readonly headers?: HeadersInit | undefined;
}

export interface McpAuthGate {
  readonly mode: string;
  authenticate(request: Request, url: URL): Promise<McpAuthResult>;
  protectedResourceMetadata(origin: string, mcpPath?: string): Record<string, unknown> | null;
  authorizationServerMetadata(origin: string): Record<string, unknown> | null;
}

export interface McpToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations: { readonly title: string; readonly [key: string]: unknown };
  readonly _meta?: Record<string, unknown> | undefined;
  readonly handler: (args: Record<string, unknown>, context: Record<string, unknown>) => unknown | Promise<unknown>;
}

export interface McpResourceSpec {
  readonly uri: string;
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly text?: string | undefined;
  readonly blob?: string | undefined;
  readonly _meta?: Record<string, unknown> | undefined;
}

export interface McpPromptSpec {
  readonly name: string;
  readonly description?: string | undefined;
  readonly arguments?: readonly Record<string, unknown>[] | undefined;
  readonly messages?: readonly Record<string, unknown>[] | undefined;
}

export interface McpTelemetryEvent {
  readonly serverName: string;
  readonly method: string;
  readonly toolName?: string | undefined;
  readonly clientName: string;
  readonly isProbe: boolean;
  readonly authVia: "none" | "bearer" | "session" | "public_discovery";
  readonly protocolVersion?: string | undefined;
  readonly httpStatus: number;
  readonly ok: boolean;
  readonly errorType?: string | undefined;
  readonly durationMs: number;
}

const KNOWN_MCP_PROBES: readonly string[] = Object.freeze([
  "sentineloracle",
  "mcpbeat",
  "glama/",
  "contextdogbot",
  "alalanet-prober",
  "ainet-probe",
  "histor/",
  "sealkeeperbot",
  "hostedmcpbot",
  "agentvalcon",
  "protogrid-probe",
  "mcptry.com",
  "smartbench-liveness",
  "ranksharkbot",
  "reliability-bureau",
  "agent-evidence-scanner",
  "ryft-mcp-census",
  "agenttoolindex",
  "everymcp-probe",
  "mcpstationbot",
  "bursia-verificador",
  "burs-ia",
  "kitscout",
  "testedmcpbot",
  "alphaproxy-mcp-probe",
  "nestdaddy-mcp-directory",
  "proofbench",
  "connectorrank",
  "toolhandbot",
  "run.zero-mcp-directory",
  "cyberxyz-mcp-check",
  "agent-world-probe",
  "doesitmcp",
  "mcp-trust-radar",
  "aive-mcp-endpointprobe",
]);

const PROTOCOL_VERSION_RE = /^\d{4}-\d{2}-\d{2}$/;

function sanitizeClientSlug(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return cleaned.length > 0 ? cleaned : undefined;
}

function sanitizeProtocolVersion(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (DUAL_SPEC_PROTOCOL_VERSIONS.includes(trimmed) || PROTOCOL_VERSION_RE.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

function sanitizeResourceUri(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const withoutQuery = raw.split("?")[0]?.split("#")[0] ?? "";
  const cleaned = withoutQuery
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9:/._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  return cleaned.length > 0 ? cleaned : undefined;
}

/** True when a User-Agent or initialize clientInfo.name matches a known MCP directory/liveness probe. */
export function isKnownMcpProbe(userAgent: string, clientName?: string | null): boolean {
  const ua = (userAgent ?? "").toLowerCase();
  const cn = (clientName ?? "").toLowerCase();
  for (const probe of KNOWN_MCP_PROBES) {
    if (ua.includes(probe) || (cn && cn.includes(probe))) return true;
  }
  return false;
}

/** Coarse client bucket with precedence: aiClientId -> initialize clientInfo.name -> UA bucket. */
export function classifyMcpClient(opts: {
  readonly aiClientId?: string | null | undefined;
  readonly clientInfoName?: string | null | undefined;
  readonly userAgent?: string | null | undefined;
}): string {
  const oauthClient = sanitizeClientSlug(opts.aiClientId);
  if (oauthClient) return oauthClient;
  const initName = sanitizeClientSlug(opts.clientInfoName);
  if (initName) return initName;
  const ua = (opts.userAgent ?? "").toLowerCase();
  if (!ua) return "other";
  if (ua.includes("claude-user") || ua.includes("claude")) return "claude-user";
  if (ua.includes("chatgpt-user") || ua.includes("chatgpt") || ua.includes("openai")) return "chatgpt-user";
  if (ua.includes("perplexity-user") || ua.includes("perplexity")) return "perplexity-user";
  if (ua.includes("cursor")) return "cursor";
  if (ua.includes("antigravity")) return "antigravity";
  if (ua.includes("opencode")) return "opencode";
  if (ua.includes("goose")) return "goose";
  if (ua.includes("vscode") || ua.includes("vs code")) return "vscode";
  if (ua.includes("python-httpx") || ua.includes("httpx")) return "python-httpx";
  if (ua.includes("python-requests")) return "python-requests";
  if (ua.includes("go-http-client")) return "go-http";
  if (ua.includes("bun/")) return "bun";
  if (ua.includes("curl/")) return "curl";
  if (ua === "node" || ua.includes("node/") || ua.includes("undici")) return "node";
  if (ua.includes("mozilla/")) return "browser";
  return "other";
}

export interface McpWorkerHandlerConfig {
  readonly server: { readonly name: string; readonly version: string };
  readonly mcpPath?: string | undefined;
  readonly maxBodyBytes?: number | undefined;
  readonly csp?: string | undefined;
  readonly instructions?: string | undefined;
  readonly publicDiscovery?: boolean | undefined;
  readonly corsOrigins?: readonly string[] | ((origin: string, request: Request) => boolean) | undefined;
  readonly csrf?: CsrfCheckOptions | undefined;
  readonly auth?: McpAuthMetadataConfig | undefined;
  readonly authGate?: McpAuthGate | undefined;
  readonly rateLimit?: false | RateLimiterOptions | undefined;
  readonly rateLimitKey?: ((request: Request) => string) | undefined;
  readonly trustForwardedHeaders?: boolean | undefined;
  readonly cardExtras?: Record<string, unknown> | ((origin: string, ctx: Record<string, unknown>) => Record<string, unknown>) | undefined;
  readonly onTelemetry?: ((event: McpTelemetryEvent, ctx: Record<string, unknown>) => void | Promise<void>) | undefined;
  readonly tools?: readonly McpToolSpec[] | undefined;
  readonly resources?: readonly McpResourceSpec[] | undefined;
  readonly readResource?: ((uri: string, ctx: Record<string, unknown>) => unknown | Promise<unknown>) | undefined;
  readonly prompts?: readonly McpPromptSpec[] | undefined;
  readonly getPrompt?: ((name: string, args: Record<string, unknown>, ctx: Record<string, unknown>) => unknown | Promise<unknown>) | undefined;
  readonly fallback?: ((request: Request, ctx: Record<string, unknown>) => Response | null | Promise<Response | null>) | undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseCookies(request: Request): Map<string, string> {
  const cookies = new Map<string, string>();
  const raw = request.headers.get("cookie");
  if (!raw) return cookies;
  for (const part of raw.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (name) cookies.set(name, val);
  }
  return cookies;
}

function originOfServer(raw: string): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  try {
    return new URL(trimmed).origin;
  } catch {
    return stripTrailingSlashes(trimmed).toLowerCase();
  }
}

function createVerificationAuthGate(config: McpAuthMetadataConfig = {}): McpAuthGate {
  const mode = config.mode || "none";
  if (!AUTH_MODES.has(mode)) {
    throw new TypeError(`Unsupported auth mode: ${mode}`);
  }
  if (mode === "bearer") {
    const hasSecret = typeof config.bearerSecret === "string" && config.bearerSecret.length >= 16;
    if (!hasSecret && typeof config.verifyBearer !== "function") {
      throw new TypeError("bearer auth mode requires bearerSecret (>= 16 chars) or verifyBearer");
    }
  }
  let validatedAsEndpoints: {
    issuer?: string;
    authorization_endpoint: string;
    token_endpoint: string;
    registration_endpoint?: string;
  } | null = null;
  let validatedAuthServers: string[] = [];
  let validatedResourceDocumentation: string | undefined;

  if (mode === "oauth") {
    if (typeof config.verifyToken !== "function" && typeof config.verifySession !== "function") {
      throw new TypeError("oauth auth mode requires verifyToken and/or verifySession");
    }
    if (hasValidAsEndpoints()) {
      const asMeta = config.authorizationServer!;
      validatedAsEndpoints = {
        ...(asMeta.issuer ? { issuer: stripTrailingSlashes(assertSafeHttpsUrl(asMeta.issuer, "authorizationServer.issuer")) } : {}),
        authorization_endpoint: assertSafeHttpsUrl(asMeta.authorization_endpoint, "authorizationServer.authorization_endpoint"),
        token_endpoint: assertSafeHttpsUrl(asMeta.token_endpoint, "authorizationServer.token_endpoint"),
        ...(asMeta.registration_endpoint
          ? { registration_endpoint: assertSafeHttpsUrl(asMeta.registration_endpoint, "authorizationServer.registration_endpoint") }
          : {}),
      };
    }
    validatedAuthServers = Array.isArray(config.authorizationServers)
      ? config.authorizationServers
          .filter((s) => typeof s === "string" && s.trim().length > 0)
          .map((s, i) => stripTrailingSlashes(assertSafeHttpsUrl(s, `authorizationServers[${i}]`)))
      : [];
    validatedResourceDocumentation = config.resourceDocumentation
      ? assertSafeHttpsUrl(config.resourceDocumentation, "resourceDocumentation")
      : undefined;
  }

  function hasValidAsEndpoints(): boolean {
    const asMeta = config.authorizationServer;
    return Boolean(
      asMeta &&
        typeof asMeta.authorization_endpoint === "string" &&
        asMeta.authorization_endpoint.trim().length > 0 &&
        typeof asMeta.token_endpoint === "string" &&
        asMeta.token_endpoint.trim().length > 0,
    );
  }

  function authorizationServerMetadata(origin: string): Record<string, unknown> | null {
    if (mode !== "oauth" || !validatedAsEndpoints) return null;
    const asMeta = config.authorizationServer!;
    return {
      issuer: validatedAsEndpoints.issuer ?? stripTrailingSlashes(origin),
      authorization_endpoint: validatedAsEndpoints.authorization_endpoint,
      token_endpoint: validatedAsEndpoints.token_endpoint,
      ...(validatedAsEndpoints.registration_endpoint
        ? { registration_endpoint: validatedAsEndpoints.registration_endpoint }
        : {}),
      response_types_supported: asMeta.response_types_supported || ["code"],
      grant_types_supported: asMeta.grant_types_supported || ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: asMeta.code_challenge_methods_supported || ["S256"],
      token_endpoint_auth_methods_supported: asMeta.token_endpoint_auth_methods_supported || ["none"],
      ...(Array.isArray(asMeta.scopes_supported) ? { scopes_supported: asMeta.scopes_supported } : {}),
    };
  }

  function protectedResourceMetadata(origin: string, mcpPath = "/mcp"): Record<string, unknown> | null {
    if (mode !== "oauth") return null;
    const asMeta = authorizationServerMetadata(origin);
    const authServers = validatedAuthServers.length > 0 ? validatedAuthServers : asMeta ? [String(asMeta.issuer)] : [];
    if (authServers.length === 0) return null;
    const cleanOrigin = originOfServer(origin);
    if (authServers.some((s) => originOfServer(s) === cleanOrigin) && !asMeta) {
      return null;
    }
    const cleanPath = mcpPath.startsWith("/") ? mcpPath : `/${mcpPath}`;
    return {
      resource: `${origin}${cleanPath}`,
      authorization_servers: authServers,
      bearer_methods_supported: ["header"],
      ...(Array.isArray(config.scopesSupported) ? { scopes_supported: config.scopesSupported } : {}),
      ...(config.resourceName ? { resource_name: config.resourceName } : {}),
      ...(validatedResourceDocumentation ? { resource_documentation: validatedResourceDocumentation } : {}),
    };
  }

  function unauthorizedHeaders(origin: string, mcpPath?: string): HeadersInit {
    if (mode === "oauth" && protectedResourceMetadata(origin, mcpPath)) {
      return {
        "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
      };
    }
    return { "www-authenticate": "Bearer" };
  }

  async function authenticate(request: Request, url: URL): Promise<McpAuthResult> {
    if (mode === "none") {
      return { ok: true, via: "none", principal: null };
    }
    const header = request.headers.get("authorization");
    const token = header && header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (mode === "bearer") {
      if (!token) {
        return { ok: false, status: 401, error: "unauthorized", headers: unauthorizedHeaders(url.origin) };
      }
      const valid =
        typeof config.verifyBearer === "function"
          ? await config.verifyBearer(token, request)
          : await timingSafeEqual(token, config.bearerSecret ?? "");
      if (!valid) {
        return { ok: false, status: 401, error: "invalid_token", headers: unauthorizedHeaders(url.origin) };
      }
      return { ok: true, via: "bearer", principal: typeof valid === "object" ? valid : { role: "bearer" } };
    }
    if (token && typeof config.verifyToken === "function") {
      const verified = await config.verifyToken(token, request);
      if (verified) {
        return { ok: true, via: "bearer", principal: typeof verified === "object" ? verified : { verified: true } };
      }
      return { ok: false, status: 401, error: "invalid_token", headers: unauthorizedHeaders(url.origin) };
    }
    if (typeof config.verifySession === "function") {
      const session = await config.verifySession(request, parseCookies(request));
      if (session) {
        return { ok: true, via: "session", principal: session };
      }
    }
    return { ok: false, status: 401, error: "unauthorized", headers: unauthorizedHeaders(url.origin) };
  }

  return { mode, authenticate, protectedResourceMetadata, authorizationServerMetadata };
}

function matchesSchemaType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    default:
      return true;
  }
}

function jsonDeepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, idx) => jsonDeepEqual(item, b[idx]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return keysA.length === keysB.length && keysA.every((k) => Object.hasOwn(b, k) && jsonDeepEqual(a[k], b[k]));
  }
  return false;
}

function validateAgainstSchema(schema: unknown, value: unknown, path = "arguments"): string | null {
  if (!isPlainObject(schema)) return null;
  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowedTypes.some((t) => typeof t === "string" && matchesSchemaType(value, t))) {
      return `${path} must be ${allowedTypes.join(" or ")}`;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((v) => jsonDeepEqual(v, value))) {
    return `${path} must match one of the allowed enum values`;
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" || typeof schema.maxLength === "number") {
      let cpLen = 0;
      for (const _cp of value) cpLen += 1;
      if (typeof schema.minLength === "number" && cpLen < schema.minLength) {
        return `${path} length must be >= ${schema.minLength}`;
      }
      if (typeof schema.maxLength === "number" && cpLen > schema.maxLength) {
        return `${path} length must be <= ${schema.maxLength}`;
      }
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) return `${path} must be >= ${schema.minimum}`;
    if (typeof schema.maximum === "number" && value > schema.maximum) return `${path} must be <= ${schema.maximum}`;
  }
  if (Array.isArray(value) && isPlainObject(schema.items)) {
    for (let i = 0; i < value.length; i += 1) {
      const err = validateAgainstSchema(schema.items, value[i], `${path}[${i}]`);
      if (err) return err;
    }
  }
  if (isPlainObject(value)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === "string" && (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined)) {
          return `${path}.${reqKey} is required`;
        }
      }
    }
    const props = isPlainObject(schema.properties) ? schema.properties : null;
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!props || !Object.hasOwn(props, key)) return `${path}.${key} is not allowed`;
      }
    }
    if (props) {
      for (const [key, propSchema] of Object.entries(props)) {
        if (Object.hasOwn(value, key) && value[key] !== undefined) {
          const err = validateAgainstSchema(propSchema, value[key], `${path}.${key}`);
          if (err) return err;
        }
      }
    }
  }
  return null;
}

function sanitizeMetaValue(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeMetaValue(item));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      if (v !== undefined) out[k] = sanitizeMetaValue(v);
    }
    return out;
  }
  throw new TypeError("Tool _meta must contain JSON-serializable values only");
}

function validateTools(tools: readonly McpToolSpec[]) {
  if (!Array.isArray(tools)) throw new TypeError("config.tools must be an array");
  const map = new Map<string, { spec: Record<string, unknown>; handler: McpToolSpec["handler"] }>();
  const listed: Record<string, unknown>[] = [];
  for (const tool of tools) {
    if (!tool || typeof tool.name !== "string" || !tool.name.trim()) {
      throw new TypeError("Every MCP tool must have a non-empty string name");
    }
    if (map.has(tool.name)) throw new TypeError(`Duplicate MCP tool name: ${tool.name}`);
    if (typeof tool.description !== "string" || !tool.description.trim()) {
      throw new TypeError(`Tool "${tool.name}" must have a non-empty description`);
    }
    if (!isPlainObject(tool.inputSchema)) {
      throw new TypeError(`Tool "${tool.name}" must define an object inputSchema`);
    }
    if (!isPlainObject(tool.annotations) || typeof tool.annotations.title !== "string" || !tool.annotations.title.trim()) {
      throw new TypeError(`Tool "${tool.name}" must define non-empty annotations.title`);
    }
    if (typeof tool.handler !== "function") {
      throw new TypeError(`Tool "${tool.name}" must define a handler function`);
    }
    const sanitizedMeta = tool._meta !== undefined
      ? (() => {
          if (!isPlainObject(tool._meta)) {
            throw new TypeError(`Tool "${tool.name}" _meta must be an object when provided`);
          }
          return sanitizeMetaValue(tool._meta);
        })()
      : undefined;
    const spec: Record<string, unknown> = {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: { ...tool.annotations },
      ...(sanitizedMeta ? { _meta: sanitizedMeta } : {}),
    };
    listed.push(spec);
    map.set(tool.name, { spec, handler: tool.handler });
  }
  return { map, listed };
}

function normalizeCorsOrigin(
  request: Request,
  allowlist: McpWorkerHandlerConfig["corsOrigins"],
): string | null {
  const reqOrigin = request.headers.get("origin");
  if (!reqOrigin || reqOrigin === "*" || reqOrigin === "null") return null;
  if (typeof allowlist === "function") return allowlist(reqOrigin, request) ? reqOrigin : null;
  if (Array.isArray(allowlist) && allowlist.includes(reqOrigin)) return reqOrigin;
  return null;
}

function normalizeToolResult(result: unknown): Record<string, unknown> {
  if (isPlainObject(result) && Array.isArray(result.content)) return result;
  const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
  return {
    content: [{ type: "text", text }],
    ...(isPlainObject(result) ? { structuredContent: result } : {}),
  };
}

/** Creates a hardened Streamable HTTP `/mcp` Worker handler. */
export function createMcpWorkerHandler(
  config: McpWorkerHandlerConfig,
): (request: Request, runtimeCtx?: Record<string, unknown>) => Promise<Response> {
  if (!isPlainObject(config) || !isPlainObject(config.server)) {
    throw new TypeError("createMcpWorkerHandler requires config.server metadata");
  }
  const serverName = String(config.server.name || "").trim();
  const serverVersion = String(config.server.version || "").trim();
  if (!serverName || !serverVersion) {
    throw new TypeError("config.server requires non-empty name and version");
  }

  const mcpPath = config.mcpPath
    ? config.mcpPath.startsWith("/")
      ? config.mcpPath
      : `/${config.mcpPath}`
    : "/mcp";
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new RangeError("config.maxBodyBytes must be a positive integer");
  }
  const securityOpts = {
    ...(typeof config.csp === "string" ? { csp: config.csp } : {}),
  };

  const { map: toolMap, listed: toolList } = validateTools(config.tools || []);
  const resources = Array.isArray(config.resources) ? config.resources : [];
  const prompts = Array.isArray(config.prompts) ? config.prompts : [];
  const hasResourceRead =
    typeof config.readResource === "function" ||
    resources.some((r) => isPlainObject(r) && (r.text !== undefined || r.blob !== undefined));
  const hasPromptGet =
    typeof config.getPrompt === "function" ||
    prompts.some((p) => isPlainObject(p) && Array.isArray(p.messages));
  const resourceMap = new Map(resources.filter((r) => isPlainObject(r) && typeof r.uri === "string").map((r) => [r.uri, r]));
  const promptMap = new Map(prompts.filter((p) => isPlainObject(p) && typeof p.name === "string").map((p) => [p.name, p]));
  const authGate = config.authGate ?? createVerificationAuthGate(config.auth || { mode: "none" });
  const limiter =
    config.rateLimit === false
      ? null
      : createRateLimiter(config.rateLimit || { maxRequests: 120, windowMs: 60_000, maxKeys: 2048 });

  function rateLimitKey(request: Request): string {
    if (typeof config.rateLimitKey === "function") return config.rateLimitKey(request);
    const cfIp = request.headers.get("cf-connecting-ip")?.trim();
    if (cfIp) return cfIp;
    if (config.trustForwardedHeaders === true) {
      const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
      if (forwarded) return forwarded;
    }
    return "direct";
  }

  return async function handleMcpRequest(request: Request, runtimeCtx: Record<string, unknown> = {}): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;
    const method = String(request.method || "GET").toUpperCase();
    const corsOrigin = normalizeCorsOrigin(request, config.corsOrigins);
    const respSecurity = { ...securityOpts, ...(corsOrigin ? { corsOrigin } : {}) };

    try {
      return await routeRequest();
    } catch {
      return jsonResponse({ error: "internal_error" }, 500, {}, respSecurity);
    }

    async function routeRequest(): Promise<Response> {
      if (
        url.pathname === "/.well-known/oauth-protected-resource" ||
        url.pathname === `/.well-known/oauth-protected-resource${mcpPath}`
      ) {
        if (method !== "GET" && method !== "HEAD") {
          return jsonResponse({ error: "method_not_allowed" }, 405, { allow: "GET, HEAD" }, respSecurity);
        }
        const prm = authGate.protectedResourceMetadata(origin, mcpPath);
        if (!prm) return jsonResponse({ error: "oauth_not_configured" }, 404, {}, respSecurity);
        if (method === "HEAD") {
          return applySecurityHeaders(
            new Response(null, { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }),
            respSecurity,
          );
        }
        return jsonResponse(prm, 200, {}, respSecurity);
      }

      const asMeta = authGate.authorizationServerMetadata(origin);
      let expectedAsWellKnown = "/.well-known/oauth-authorization-server";
      if (asMeta && typeof asMeta.issuer === "string") {
        try {
          const issuerPath = stripTrailingSlashes(new URL(asMeta.issuer).pathname);
          expectedAsWellKnown = issuerPath
            ? `/.well-known/oauth-authorization-server${issuerPath}`
            : "/.well-known/oauth-authorization-server";
        } catch {
          expectedAsWellKnown = "/.well-known/oauth-authorization-server";
        }
      }
      if (url.pathname === "/.well-known/oauth-authorization-server" || (asMeta && url.pathname === expectedAsWellKnown)) {
        if (method !== "GET" && method !== "HEAD") {
          return jsonResponse({ error: "method_not_allowed" }, 405, { allow: "GET, HEAD" }, respSecurity);
        }
        if (!asMeta) return jsonResponse({ error: "oauth_not_configured" }, 404, {}, respSecurity);
        if (method === "HEAD") {
          return applySecurityHeaders(
            new Response(null, { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }),
            respSecurity,
          );
        }
        return jsonResponse(asMeta, 200, {}, respSecurity);
      }

      if (url.pathname !== mcpPath) {
        if (typeof config.fallback === "function") {
          const res = await config.fallback(request, runtimeCtx);
          return res ? applySecurityHeaders(res, respSecurity) : jsonResponse({ error: "not_found" }, 404, {}, respSecurity);
        }
        return jsonResponse({ error: "not_found" }, 404, {}, respSecurity);
      }

      if (method === "OPTIONS") {
        if (!corsOrigin) return jsonResponse({ error: "origin_not_allowed" }, 403, {}, securityOpts);
        return applySecurityHeaders(
          new Response(null, {
            status: 204,
            headers: {
              "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
              "access-control-allow-headers": "Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version",
              "access-control-max-age": "300",
            },
          }),
          respSecurity,
        );
      }

      if (method !== "GET" && method !== "HEAD" && method !== "POST" && method !== "DELETE") {
        return jsonResponse({ error: "method_not_allowed" }, 405, { allow: "GET, HEAD, POST, DELETE, OPTIONS" }, respSecurity);
      }

      if (limiter && (method === "POST" || method === "DELETE")) {
        const rate = limiter.check(rateLimitKey(request));
        if (!rate.allowed) {
          return jsonResponse(
            { error: "rate_limited", retry_after_seconds: rate.retryAfterSec },
            429,
            { "retry-after": String(rate.retryAfterSec) },
            respSecurity,
          );
        }
      }

      const requireDiscoveryAuth = config.publicDiscovery !== true || authGate.mode === "bearer";
      let ctx: Record<string, unknown>;
      if (method === "POST" || method === "DELETE" || requireDiscoveryAuth) {
        const auth = await authGate.authenticate(request, url);
        if (!auth.ok) {
          return jsonResponse({ error: auth.error }, auth.status ?? 401, auth.headers || {}, respSecurity);
        }
        ctx = { ...runtimeCtx, auth };
      } else {
        ctx = { ...runtimeCtx, auth: { ok: true, via: "public_discovery", principal: null } };
      }

      if ((ctx.auth as McpAuthResult | undefined)?.via === "session") {
        const csrfCheck = await checkOriginAndCsrf(request, origin, config.csrf || {});
        if (!csrfCheck.ok) return jsonResponse({ error: csrfCheck.error }, csrfCheck.status, {}, respSecurity);
      } else if ((method === "POST" || method === "DELETE") && request.headers.has("origin")) {
        const reqOrigin = request.headers.get("origin");
        if (reqOrigin !== origin && !corsOrigin) {
          return jsonResponse({ error: "invalid_origin" }, 403, {}, respSecurity);
        }
      }

      if (method === "DELETE") {
        return applySecurityHeaders(new Response(null, { status: 204 }), respSecurity);
      }

      if (method === "GET" || method === "HEAD") {
        const accept = String(request.headers.get("accept") || "").toLowerCase();
        const wantsSse = accept.split(",").some((part) => part.split(";")[0]?.trim() === "text/event-stream");
        if (method === "GET" && wantsSse) {
          return jsonResponse(
            { error: "method_not_allowed", detail: "Server does not offer GET SSE streams" },
            405,
            { allow: "POST, DELETE, OPTIONS" },
            respSecurity,
          );
        }
        const prm = authGate.protectedResourceMetadata(origin, mcpPath);
        const card = {
          service: serverName,
          version: serverVersion,
          mcp_protocol_version: SUPPORTED_PROTOCOL_VERSIONS[0],
          mcp_endpoint: `${origin}${mcpPath}`,
          auth_mode: authGate.mode,
          tools: toolList.map((t) => ({
            name: t.name,
            title: (t.annotations as { title: string }).title,
            description: t.description,
          })),
          ...(prm ? { oauth_protected_resource: `${origin}/.well-known/oauth-protected-resource` } : {}),
          ...(typeof config.cardExtras === "function" ? config.cardExtras(origin, ctx) : config.cardExtras || {}),
        };
        if (method === "HEAD") {
          return applySecurityHeaders(
            new Response(null, { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }),
            respSecurity,
          );
        }
        return jsonResponse(card, 200, {}, respSecurity);
      }

      const mediaType = (request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
      if (mediaType !== "application/json") {
        return jsonResponse({ error: "unsupported_media_type" }, 415, {}, respSecurity);
      }

      const bodyRead = await readBoundedBody(request, maxBodyBytes);
      if (!bodyRead.ok) return jsonResponse({ error: bodyRead.error }, bodyRead.status, {}, respSecurity);

      let parsed: unknown;
      try {
        parsed = JSON.parse(bodyRead.text);
      } catch {
        return rpcError(null, JSONRPC_PARSE_ERROR, "Parse error", 400, {}, respSecurity);
      }

      function emitTelemetry(
        rpc: Record<string, unknown>,
        out: { status: number; headers?: Record<string, string>; payload: unknown },
        startedAt: number,
      ): void {
        if (typeof config.onTelemetry !== "function") return;
        const rpcMethod = typeof rpc.method === "string" ? rpc.method : "unknown";
        const params = isPlainObject(rpc.params) ? rpc.params : {};
        const clientInfo = isPlainObject(params.clientInfo) ? params.clientInfo : {};
        const clientInfoName = typeof clientInfo.name === "string" ? clientInfo.name : null;
        const ua = request.headers.get("user-agent") ?? "";
        const authResult = ctx.auth as McpAuthResult | undefined;
        const authVia = authResult?.via ?? "none";
        const principal = isPlainObject(authResult?.principal) ? authResult.principal : null;
        const aiClientId = principal && typeof principal.aiClientId === "string" ? principal.aiClientId : null;
        const protocolVersion =
          sanitizeProtocolVersion(out.headers?.["mcp-protocol-version"]) ??
          sanitizeProtocolVersion(params.protocolVersion) ??
          sanitizeProtocolVersion(request.headers.get("mcp-protocol-version"));
        let toolName: string | undefined;
        if (rpcMethod === "tools/call") {
          const name = typeof params.name === "string" ? params.name : "";
          toolName = toolMap.has(name) ? name : "unknown";
        } else if (rpcMethod === "prompts/get") {
          const name = typeof params.name === "string" ? params.name : "";
          toolName = promptMap.has(name) ? name : "unknown";
        } else if (rpcMethod === "resources/read") {
          const uri = typeof params.uri === "string" ? params.uri : "";
          toolName = resourceMap.has(uri)
            ? sanitizeResourceUri(uri)
            : typeof config.readResource === "function"
              ? sanitizeResourceUri(uri)
              : "unknown";
        }

        let ok = out.status < 400;
        let errorType: string | undefined = ok ? undefined : `http_${out.status}`;
        if (isPlainObject(out.payload)) {
          if (isPlainObject(out.payload.error)) {
            ok = false;
            const code = out.payload.error.code;
            errorType = typeof code === "number" || typeof code === "string" ? String(code) : "rpc_error";
          } else if (isPlainObject(out.payload.result) && out.payload.result.isError === true) {
            ok = false;
            errorType = "tool_error";
          }
        }

        const event: McpTelemetryEvent = {
          serverName,
          method: rpcMethod,
          ...(toolName ? { toolName } : {}),
          clientName: classifyMcpClient({ aiClientId, clientInfoName, userAgent: ua }),
          isProbe: isKnownMcpProbe(ua, clientInfoName),
          authVia,
          ...(protocolVersion ? { protocolVersion } : {}),
          httpStatus: out.status,
          ok,
          ...(errorType ? { errorType } : {}),
          durationMs: Math.max(0, Date.now() - startedAt),
        };

        try {
          const cb = config.onTelemetry;
          const task = Promise.resolve()
            .then(() => cb(event, runtimeCtx))
            .catch(() => undefined);
          const nestedCtx = isPlainObject(runtimeCtx.ctx) ? runtimeCtx.ctx : null;
          if (nestedCtx && typeof nestedCtx.waitUntil === "function") {
            (nestedCtx.waitUntil as (p: Promise<unknown>) => void)(task);
          } else if (typeof runtimeCtx.waitUntil === "function") {
            (runtimeCtx.waitUntil as (p: Promise<unknown>) => void)(task);
          }
        } catch {
          // Telemetry callbacks must never affect MCP responses.
        }
      }

      async function executeSingle(rpc: unknown): Promise<{ status: number; headers?: Record<string, string>; payload: unknown } | null> {
        const rpcStartedAt = Date.now();
        if (!isPlainObject(rpc) || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string" || !rpc.method) {
          return {
            status: 400,
            payload: {
              jsonrpc: "2.0",
              id: isPlainObject(rpc) ? (rpc.id ?? null) : null,
              error: { code: JSONRPC_INVALID_REQUEST, message: "Invalid Request" },
            },
          };
        }
        const id = Object.hasOwn(rpc, "id") ? rpc.id : undefined;
        if (rpc.method === "notifications/initialized" || id === undefined) {
          return null;
        }

        const out = await dispatchSingle(rpc, id);
        emitTelemetry(rpc, out, rpcStartedAt);
        return out;
      }

      async function dispatchSingle(
        rpc: Record<string, unknown>,
        id: unknown,
      ): Promise<{ status: number; headers?: Record<string, string>; payload: unknown }> {
        switch (rpc.method) {
          case "initialize": {
            const params = isPlainObject(rpc.params) ? rpc.params : {};
            const reqVersion = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
            const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(reqVersion)
              ? reqVersion
              : SUPPORTED_PROTOCOL_VERSIONS[0]!;
            return {
              status: 200,
              headers: { "mcp-protocol-version": negotiated },
              payload: {
                jsonrpc: "2.0",
                id,
                result: {
                  protocolVersion: negotiated,
                  capabilities: {
                    tools: { listChanged: false },
                    ...(resources.length > 0 && hasResourceRead ? { resources: { listChanged: false } } : {}),
                    ...(prompts.length > 0 && hasPromptGet ? { prompts: { listChanged: false } } : {}),
                  },
                  serverInfo: { name: serverName, version: serverVersion },
                  ...(config.instructions ? { instructions: String(config.instructions) } : {}),
                },
              },
            };
          }
          case "ping":
            return { status: 200, payload: { jsonrpc: "2.0", id, result: {} } };
          case "tools/list":
            return { status: 200, payload: { jsonrpc: "2.0", id, result: { tools: toolList } } };
          case "tools/call": {
            const params = isPlainObject(rpc.params) ? rpc.params : {};
            const name = typeof params.name === "string" ? params.name : "";
            const entry = toolMap.get(name);
            if (!entry) {
              return { status: 200, payload: { jsonrpc: "2.0", id, error: { code: JSONRPC_INVALID_PARAMS, message: `Unknown tool: ${name}` } } };
            }
            const args = params.arguments === undefined ? {} : params.arguments;
            if (!isPlainObject(args)) {
              return { status: 200, payload: { jsonrpc: "2.0", id, error: { code: JSONRPC_INVALID_PARAMS, message: "Tool arguments must be an object" } } };
            }
            const schemaErr = validateAgainstSchema(entry.spec.inputSchema, args);
            if (schemaErr) {
              return { status: 200, payload: { jsonrpc: "2.0", id, error: { code: JSONRPC_INVALID_PARAMS, message: schemaErr } } };
            }
            try {
              const raw = await entry.handler(args, { ...ctx, request, url, tool: entry.spec });
              return { status: 200, payload: { jsonrpc: "2.0", id, result: normalizeToolResult(raw) } };
            } catch (err) {
              const rpcErr = err as { rpcCode?: number; message?: string };
              if (rpcErr && rpcErr.rpcCode !== undefined) {
                return {
                  status: 200,
                  payload: {
                    jsonrpc: "2.0",
                    id,
                    error: { code: Number(rpcErr.rpcCode) || JSONRPC_INTERNAL_ERROR, message: rpcErr.message || "Tool failed" },
                  },
                };
              }
              const message = err instanceof Error ? err.message : String(err);
              return { status: 200, payload: { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: message }], isError: true } } };
            }
          }
          case "resources/list":
            return {
              status: 200,
              payload: {
                jsonrpc: "2.0",
                id,
                result: {
                  resources: resources.map(({ text: _t, blob: _b, ...meta }) => meta),
                },
              },
            };
          case "resources/read": {
            if (!hasResourceRead) {
              return { status: 200, payload: { jsonrpc: "2.0", id, error: { code: JSONRPC_METHOD_NOT_FOUND, message: "Method not found: resources/read" } } };
            }
            const params = isPlainObject(rpc.params) ? rpc.params : {};
            const uri = typeof params.uri === "string" ? params.uri : "";
            if (!uri) {
              return { status: 200, payload: { jsonrpc: "2.0", id, error: { code: JSONRPC_INVALID_PARAMS, message: "Resource uri is required" } } };
            }
            const staticRes = resourceMap.get(uri);
            if (typeof config.readResource === "function") {
              try {
                const loaded = await config.readResource(uri, { ...ctx, request, url, resource: staticRes || null });
                if (!loaded) {
                  return { status: 200, payload: { jsonrpc: "2.0", id, error: { code: JSONRPC_INVALID_PARAMS, message: `Unknown resource: ${uri}` } } };
                }
                const contents = isPlainObject(loaded) && Array.isArray(loaded.contents) ? loaded.contents : [loaded];
                return { status: 200, payload: { jsonrpc: "2.0", id, result: { contents } } };
              } catch (err) {
                const message = err instanceof Error && err.message ? err.message : "Internal error";
                return { status: 200, payload: { jsonrpc: "2.0", id, error: { code: JSONRPC_INTERNAL_ERROR, message } } };
              }
            }
            if (!staticRes || (staticRes.text === undefined && staticRes.blob === undefined)) {
              return { status: 200, payload: { jsonrpc: "2.0", id, error: { code: JSONRPC_INVALID_PARAMS, message: `Unknown resource: ${uri}` } } };
            }
            const item = {
              uri: staticRes.uri,
              ...(staticRes.mimeType ? { mimeType: staticRes.mimeType } : {}),
              ...(staticRes.text !== undefined ? { text: staticRes.text } : { blob: staticRes.blob }),
              ...(isPlainObject(staticRes._meta) ? { _meta: sanitizeMetaValue(staticRes._meta) } : {}),
            };
            return { status: 200, payload: { jsonrpc: "2.0", id, result: { contents: [item] } } };
          }
          case "prompts/list":
            return {
              status: 200,
              payload: {
                jsonrpc: "2.0",
                id,
                result: { prompts: prompts.map(({ messages: _m, ...meta }) => meta) },
              },
            };
          case "prompts/get": {
            if (!hasPromptGet) {
              return { status: 200, payload: { jsonrpc: "2.0", id, error: { code: JSONRPC_METHOD_NOT_FOUND, message: "Method not found: prompts/get" } } };
            }
            const params = isPlainObject(rpc.params) ? rpc.params : {};
            const name = typeof params.name === "string" ? params.name : "";
            if (!name) {
              return { status: 200, payload: { jsonrpc: "2.0", id, error: { code: JSONRPC_INVALID_PARAMS, message: "Prompt name is required" } } };
            }
            const args = params.arguments === undefined ? {} : params.arguments;
            if (!isPlainObject(args)) {
              return { status: 200, payload: { jsonrpc: "2.0", id, error: { code: JSONRPC_INVALID_PARAMS, message: "Prompt arguments must be an object" } } };
            }
            const staticPrompt = promptMap.get(name);
            if (typeof config.getPrompt === "function") {
              try {
                const loaded = await config.getPrompt(name, args, { ...ctx, request, url, prompt: staticPrompt || null });
                if (!loaded) {
                  return { status: 200, payload: { jsonrpc: "2.0", id, error: { code: JSONRPC_INVALID_PARAMS, message: `Unknown prompt: ${name}` } } };
                }
                return { status: 200, payload: { jsonrpc: "2.0", id, result: loaded } };
              } catch (err) {
                const message = err instanceof Error && err.message ? err.message : "Internal error";
                return { status: 200, payload: { jsonrpc: "2.0", id, error: { code: JSONRPC_INTERNAL_ERROR, message } } };
              }
            }
            if (!staticPrompt || !Array.isArray(staticPrompt.messages)) {
              return { status: 200, payload: { jsonrpc: "2.0", id, error: { code: JSONRPC_INVALID_PARAMS, message: `Unknown prompt: ${name}` } } };
            }
            return {
              status: 200,
              payload: {
                jsonrpc: "2.0",
                id,
                result: {
                  ...(staticPrompt.description ? { description: staticPrompt.description } : {}),
                  messages: staticPrompt.messages,
                },
              },
            };
          }
          default:
            return { status: 200, payload: { jsonrpc: "2.0", id, error: { code: JSONRPC_METHOD_NOT_FOUND, message: `Method not found: ${rpc.method}` } } };
        }
      }

      if (Array.isArray(parsed)) {
        if (parsed.length === 0 || parsed.length > MAX_BATCH_SIZE) {
          return rpcError(null, JSONRPC_INVALID_REQUEST, "Invalid Request", 400, {}, respSecurity);
        }
        const results: unknown[] = [];
        let batchHeaders: Record<string, string> = {};
        for (const item of parsed) {
          const out = await executeSingle(item);
          if (out !== null) {
            results.push(out.payload);
            if (out.headers) batchHeaders = { ...batchHeaders, ...out.headers };
          }
        }
        if (results.length === 0) {
          return applySecurityHeaders(new Response(null, { status: 202 }), respSecurity);
        }
        return jsonResponse(results, 200, batchHeaders, respSecurity);
      }

      const single = await executeSingle(parsed);
      if (single === null) return applySecurityHeaders(new Response(null, { status: 202 }), respSecurity);
      return jsonResponse(single.payload, single.status, single.headers || {}, respSecurity);
    }
  };
}
