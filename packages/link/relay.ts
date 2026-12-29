// SPDX-License-Identifier: Apache-2.0
// Transport-only hibernating Durable Object WebSocket /link relay (CFG-8).
// Decouples streaming HTTP-over-WS transport from OAuth/Passkey issuance via injected hooks
// and integrates with CFG-7 Durable Object free-tier budget guards.
// Zero runtime dependencies and zero node:* imports.

import {
  createDurableObjectBudgetExceededResponse,
  reserveDurableObjectSqlBudget,
  type DurableObjectBudgetDecision,
  type DurableObjectStorageLike,
  type DurableObjectUsageCaps,
} from "../durable-objects/guard.js";
import { createRateLimiter, readBoundedBody, type RateLimiter } from "../edge/gates.js";
import {
  base64UrlEncode,
  verifyLinkNonce,
  type LinkDurableObjectStateLike,
  type LinkWebSocketLike,
} from "../edge/link-relay.js";
import {
  createLinkJsonRpcErrorResponse,
  filterRelayHeaders,
  normalizeLinkLimits,
  parseLinkFrame,
  validateLinkClientFrame,
  type LinkAuthFrame,
  type LinkLimits,
} from "./protocol.js";

const NO_BODY_STATUSES = new Set([204, 205, 304]);
const encoder = new TextEncoder();

export interface LinkAttachmentMetadata {
  readonly [key: string]: string | number | boolean;
}

export interface LinkRelaySocketAttachment {
  readonly ok: boolean;
  readonly nonce?: string | undefined;
  readonly metadata?: LinkAttachmentMetadata | undefined;
}

export interface LinkAuthDecision {
  readonly ok: boolean;
  readonly status?: 401 | 403 | undefined;
  readonly error?: string | undefined;
  readonly headers?: HeadersInit | undefined;
  readonly metadata?: LinkAttachmentMetadata | undefined;
}

export interface LinkHandshakeContext<TEnv = unknown> {
  readonly ws: LinkWebSocketLike;
  readonly frame: LinkAuthFrame;
  readonly nonce: string | undefined;
  readonly env: TEnv;
}

export interface LinkHandshakeDecision {
  readonly ok: boolean;
  readonly reason?: string | undefined;
  readonly metadata?: LinkAttachmentMetadata | undefined;
}

export type LinkBudgetEventKind = "upgrade" | "request" | "ws_message";

export interface LinkBudgetCheckContext {
  readonly kind: LinkBudgetEventKind;
  readonly request?: Request | undefined;
  readonly ws?: LinkWebSocketLike | undefined;
}

export interface LinkSqlBudgetGuardConfig {
  readonly storage: DurableObjectStorageLike;
  readonly perObjectStorageBytesCap: number;
  readonly caps?: DurableObjectUsageCaps | undefined;
  readonly otherObjectsStoredBytes?: number | undefined;
  readonly ledgerPageHeadroomBytes?: number | undefined;
  readonly estimatedDurationMsPerEvent?: number | undefined;
  readonly now?: (() => Date) | undefined;
}

export interface HibernatingLinkRelayOptions<TEnv = unknown> {
  readonly linkPath?: string | undefined;
  readonly mcpPath?: string | undefined;
  readonly limits?: Partial<LinkLimits> | undefined;
  readonly allowUnauthenticatedRequests?: boolean | undefined;
  readonly authorizeRequest?: ((request: Request, env: TEnv) => LinkAuthDecision | boolean | Promise<LinkAuthDecision | boolean>) | undefined;
  readonly verifyLinkUpgrade?: ((request: Request, env: TEnv) => LinkAuthDecision | boolean | Promise<LinkAuthDecision | boolean>) | undefined;
  readonly verifyLinkHandshake?: ((ctx: LinkHandshakeContext<TEnv>) => LinkHandshakeDecision | boolean | Promise<LinkHandshakeDecision | boolean>) | undefined;
  readonly appSecret?: string | undefined;
  readonly domainPrefix?: string | undefined;
  readonly getClientIp?: ((request: Request) => string) | undefined;
  readonly checkBudget?: ((ctx: LinkBudgetCheckContext, env: TEnv) => DurableObjectBudgetDecision | Promise<DurableObjectBudgetDecision>) | undefined;
  readonly budgetGuard?: LinkSqlBudgetGuardConfig | undefined;
  readonly createWebSocketPair?: (() => readonly [unknown, LinkWebSocketLike]) | undefined;
  readonly createUpgradeResponse?: ((client: unknown) => Response) | undefined;
  readonly onMessage?: ((ws: LinkWebSocketLike, message: Record<string, unknown>) => void | Promise<void>) | undefined;
  readonly onAuthenticated?: ((ws: LinkWebSocketLike, metadata?: LinkAttachmentMetadata) => void | Promise<void>) | undefined;
  readonly onError?: ((message: string) => void) | undefined;
}

export interface HibernatingLinkRelayInstance {
  fetch(request: Request): Promise<Response>;
  handleUpgrade(request: Request): Promise<Response>;
  forwardRequest(request: Request, targetUrl?: URL): Promise<Response>;
  webSocketMessage(ws: LinkWebSocketLike, message: unknown): Promise<void>;
  webSocketClose(ws: LinkWebSocketLike, code?: number, reason?: string, wasClean?: boolean): void;
  webSocketError(ws: LinkWebSocketLike, error?: unknown): void;
  getAuthenticatedSocket(): LinkWebSocketLike | undefined;
  getPendingCount(): number;
  getActiveSocketCount(): number;
}

interface PendingAsk {
  readonly ws: LinkWebSocketLike;
  readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  readonly signal: AbortSignal | undefined;
  readonly onAbort: () => void;
  started: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  resolve: (value: { status: number; headers: Record<string, string> }) => void;
  reject: (err: Error) => void;
}

function randomBase64Url(byteLength = 32): string {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(byteLength)));
}

function defaultGetClientIp(request: Request): string {
  const cfIp = request.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;
  const xff = request.headers.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first;
  }
  return "anonymous";
}

function normalizeAuthResult(result: LinkAuthDecision | boolean): LinkAuthDecision {
  if (typeof result === "boolean") {
    return result ? { ok: true } : { ok: false, status: 401, error: "Unauthorized" };
  }
  return result;
}

function normalizeHandshakeResult(result: LinkHandshakeDecision | boolean): LinkHandshakeDecision {
  if (typeof result === "boolean") {
    return result ? { ok: true } : { ok: false, reason: "Unauthorized link socket" };
  }
  return result;
}

function readAttachment(ws: LinkWebSocketLike): LinkRelaySocketAttachment {
  const raw = ws.deserializeAttachment();
  if (!raw || typeof raw !== "object") {
    return { ok: false };
  }
  return raw as unknown as LinkRelaySocketAttachment;
}

function writeAttachment(ws: LinkWebSocketLike, value: LinkRelaySocketAttachment): void {
  ws.serializeAttachment(value as unknown as { ok: boolean; nonce?: string | undefined });
}

function hasSafeMetadata(meta: LinkAttachmentMetadata | undefined): LinkAttachmentMetadata | undefined {
  if (!meta) return undefined;
  const clean: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      clean[k] = v;
    }
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

/**
 * Reusable, transport-only hibernating WebSocket relay for SQLite-backed
 * Cloudflare Durable Objects. Zero OAuth/Passkey/TOTP issuance.
 */
export class HibernatingLinkRelayController<TEnv = unknown> implements HibernatingLinkRelayInstance {
  private readonly state: LinkDurableObjectStateLike;
  private readonly env: TEnv;
  private readonly linkPath: string;
  private readonly mcpPath: string;
  private readonly limits: LinkLimits;
  private readonly allowUnauthenticatedRequests: boolean;
  private readonly authorizeRequest: HibernatingLinkRelayOptions<TEnv>["authorizeRequest"];
  private readonly verifyLinkUpgrade: HibernatingLinkRelayOptions<TEnv>["verifyLinkUpgrade"];
  private readonly verifyLinkHandshake: HibernatingLinkRelayOptions<TEnv>["verifyLinkHandshake"];
  private readonly appSecret: string | undefined;
  private readonly domainPrefix: string;
  private readonly getClientIp: (request: Request) => string;
  private readonly checkBudget: HibernatingLinkRelayOptions<TEnv>["checkBudget"];
  private readonly budgetGuard: LinkSqlBudgetGuardConfig | undefined;
  private readonly createWebSocketPair: () => readonly [unknown, LinkWebSocketLike];
  private readonly createUpgradeResponse: (client: unknown) => Response;
  private readonly onMessage: HibernatingLinkRelayOptions<TEnv>["onMessage"];
  private readonly onAuthenticated: HibernatingLinkRelayOptions<TEnv>["onAuthenticated"];
  private readonly onError: HibernatingLinkRelayOptions<TEnv>["onError"];
  private readonly requestLimiter: RateLimiter;
  private readonly upgradeLimiter: RateLimiter;
  private readonly pending = new Map<number, PendingAsk>();
  private readingBodies = 0;
  private nextId = 0;

  constructor(
    state: LinkDurableObjectStateLike,
    env: TEnv,
    options: HibernatingLinkRelayOptions<TEnv>,
  ) {
    if (!options || typeof options !== "object") {
      throw new TypeError("HibernatingLinkRelayController requires options");
    }
    const hasUpgradeAuth = typeof options.verifyLinkUpgrade === "function";
    const hasHandshakeAuth = typeof options.verifyLinkHandshake === "function";
    const hasSecret = typeof options.appSecret === "string" && options.appSecret.length >= 16;
    if (options.appSecret !== undefined && !hasSecret) {
      throw new TypeError("appSecret must be a string of at least 16 characters");
    }
    if (!hasUpgradeAuth && !hasHandshakeAuth && !hasSecret) {
      throw new TypeError(
        "HibernatingLinkRelayController requires verifyLinkUpgrade, verifyLinkHandshake, or appSecret (>= 16 chars)",
      );
    }

    this.state = state;
    this.env = env;
    this.linkPath = options.linkPath ?? "/link";
    this.mcpPath = options.mcpPath ?? "/mcp";
    this.limits = normalizeLinkLimits(options.limits);
    this.allowUnauthenticatedRequests = options.allowUnauthenticatedRequests === true;
    this.authorizeRequest = options.authorizeRequest;
    this.verifyLinkUpgrade = options.verifyLinkUpgrade;
    this.verifyLinkHandshake = options.verifyLinkHandshake;
    this.appSecret = options.appSecret;
    this.domainPrefix = options.domainPrefix ?? "link";
    this.getClientIp = options.getClientIp ?? defaultGetClientIp;
    this.checkBudget = options.checkBudget;
    this.budgetGuard = options.budgetGuard;
    this.onMessage = options.onMessage;
    this.onAuthenticated = options.onAuthenticated;
    this.onError = options.onError;

    this.requestLimiter = createRateLimiter({
      maxRequests: this.limits.perIpMaxRequests,
      windowMs: this.limits.perIpWindowMs,
      maxKeys: this.limits.perIpMaxKeys,
    });
    this.upgradeLimiter = createRateLimiter({
      maxRequests: this.limits.perIpMaxUpgrades,
      windowMs: this.limits.perIpWindowMs,
      maxKeys: this.limits.perIpMaxKeys,
    });

    this.createUpgradeResponse =
      options.createUpgradeResponse ??
      ((client: unknown) => new Response(null, { status: 101, webSocket: client } as ResponseInit));
    this.createWebSocketPair =
      options.createWebSocketPair ??
      (() => {
        const pairCtor = (
          globalThis as unknown as {
            WebSocketPair?: new () => Record<string, unknown>;
          }
        ).WebSocketPair;
        if (typeof pairCtor !== "function") {
          throw new Error("WebSocketPair is not available in this runtime");
        }
        const pair = Object.values(new pairCtor());
        return [pair[0], pair[1] as LinkWebSocketLike] as const;
      });

    if (typeof state.setWebSocketAutoResponse === "function") {
      const autoPairCtor = (
        globalThis as unknown as {
          WebSocketRequestResponsePair?: new (req: string, res: string) => unknown;
        }
      ).WebSocketRequestResponsePair;
      if (typeof autoPairCtor === "function") {
        state.setWebSocketAutoResponse(
          new autoPairCtor(this.limits.pingRequest, this.limits.pongResponse),
        );
      }
    }
  }

  getAuthenticatedSocket(): LinkWebSocketLike | undefined {
    return this.state
      .getWebSockets()
      .find((ws) => readAttachment(ws).ok === true && ws.readyState === 1);
  }

  getPendingCount(): number {
    return this.pending.size;
  }

  getActiveSocketCount(): number {
    return this.state.getWebSockets().length;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === this.linkPath) {
      return this.handleUpgrade(request);
    }
    if (url.pathname === this.mcpPath) {
      return this.forwardRequest(request, url);
    }
    return createLinkJsonRpcErrorResponse(404, "Not Found");
  }

  async handleUpgrade(request: Request): Promise<Response> {
    if ((request.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") {
      return createLinkJsonRpcErrorResponse(426, "Expected a WebSocket upgrade request.", {
        headers: { Upgrade: "websocket" },
      });
    }

    const rate = this.upgradeLimiter.check(this.getClientIp(request));
    if (!rate.allowed) {
      return createLinkJsonRpcErrorResponse(429, "Too many link upgrade attempts.", {
        retryAfterSeconds: rate.retryAfterSec,
      });
    }

    let upgradeMetadata: LinkAttachmentMetadata | undefined;
    if (this.verifyLinkUpgrade) {
      let auth: LinkAuthDecision;
      try {
        auth = normalizeAuthResult(await this.verifyLinkUpgrade(request, this.env));
      } catch (err) {
        this.reportError("verifyLinkUpgrade", err);
        auth = { ok: false, status: 401, error: "Unauthorized" };
      }
      if (!auth.ok) {
        return createLinkJsonRpcErrorResponse(
          auth.status ?? 401,
          auth.error ?? "Unauthorized link upgrade.",
          { headers: auth.headers },
        );
      }
      upgradeMetadata = hasSafeMetadata(auth.metadata);
    }

    const budget = await this.enforceBudget({ kind: "upgrade", request });
    if (!budget.allowed) {
      return createDurableObjectBudgetExceededResponse(budget);
    }

    const needsHandshake =
      typeof this.verifyLinkHandshake === "function" || this.appSecret !== undefined;
    if (needsHandshake) {
      const strangers = this.state.getWebSockets().filter((ws) => readAttachment(ws).ok !== true);
      while (strangers.length >= this.limits.maxPendingHandshakes) {
        const oldest = strangers.shift();
        try {
          oldest?.close(4002, "Too many sockets waiting to sign in");
        } catch {
          // Socket may already be closed.
        }
      }
    }

    const [client, server] = this.createWebSocketPair();
    this.state.acceptWebSocket(server);

    if (!needsHandshake) {
      this.promoteSocket(server, upgradeMetadata);
      if (this.onAuthenticated) {
        await this.onAuthenticated(server, upgradeMetadata);
      }
    } else {
      const nonce = randomBase64Url(32);
      writeAttachment(server, {
        ok: false,
        nonce,
        ...(upgradeMetadata ? { metadata: upgradeMetadata } : {}),
      });
      server.send(JSON.stringify({ type: "hello", nonce }));
    }

    return this.createUpgradeResponse(client);
  }

  async forwardRequest(request: Request, targetUrl: URL = new URL(request.url)): Promise<Response> {
    const rate = this.requestLimiter.check(this.getClientIp(request));
    if (!rate.allowed) {
      return createLinkJsonRpcErrorResponse(429, "Too many relay requests.", {
        retryAfterSeconds: rate.retryAfterSec,
      });
    }

    if (this.authorizeRequest) {
      let auth: LinkAuthDecision;
      try {
        auth = normalizeAuthResult(await this.authorizeRequest(request, this.env));
      } catch (err) {
        this.reportError("authorizeRequest", err);
        auth = { ok: false, status: 401, error: "Unauthorized" };
      }
      if (!auth.ok) {
        return createLinkJsonRpcErrorResponse(
          auth.status ?? 401,
          auth.error ?? "Unauthorized relay request.",
          { headers: auth.headers },
        );
      }
    } else if (!this.allowUnauthenticatedRequests) {
      return createLinkJsonRpcErrorResponse(401, "Unauthorized relay request.");
    }

    const budget = await this.enforceBudget({ kind: "request", request });
    if (!budget.allowed) {
      return createDurableObjectBudgetExceededResponse(budget);
    }

    const method = request.method.toUpperCase();
    if (!this.limits.allowedMethods.includes(method)) {
      return createLinkJsonRpcErrorResponse(405, `Method ${method} is not allowed.`, {
        headers: { Allow: this.limits.allowedMethods.join(", ") },
      });
    }

    if (request.signal?.aborted) {
      return createLinkJsonRpcErrorResponse(499, "Client closed request.");
    }

    if (!this.getAuthenticatedSocket()) {
      return createLinkJsonRpcErrorResponse(503, "Remote client is not connected.");
    }

    if (this.pending.size + this.readingBodies >= this.limits.maxConcurrentAsks) {
      return createLinkJsonRpcErrorResponse(429, "Too many concurrent relay requests.", {
        retryAfterSeconds: 1,
      });
    }

    const hasBody = method !== "GET" && method !== "HEAD";
    let bodyText = "";
    this.readingBodies += 1;
    try {
      if (hasBody) {
        const bodyRead = await readBoundedBody(request, this.limits.maxBodyBytes);
        if (!bodyRead.ok) {
          return bodyRead.status === 413
            ? createLinkJsonRpcErrorResponse(413, "Request payload exceeds relay limit.")
            : createLinkJsonRpcErrorResponse(400, bodyRead.error);
        }
        bodyText = bodyRead.text;
      }
    } finally {
      this.readingBodies -= 1;
    }

    if (request.signal?.aborted) {
      return createLinkJsonRpcErrorResponse(499, "Client closed request.");
    }

    // Re-check authenticated socket after awaiting body read to avoid sending on a stale socket.
    const app = this.getAuthenticatedSocket();
    if (!app) {
      return createLinkJsonRpcErrorResponse(503, "Remote client is not connected.");
    }

    const id = ++this.nextId;
    const forwardedHeaders = filterRelayHeaders(request.headers, this.limits.forwardHeaders, {
      maxCount: this.limits.maxHeaderCount,
      maxValueBytes: this.limits.maxHeaderValueBytes,
    });

    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    let resolveHead!: (value: { status: number; headers: Record<string, string> }) => void;
    let rejectHead!: (err: Error) => void;
    const head = new Promise<{ status: number; headers: Record<string, string> }>(
      (resolve, reject) => {
        resolveHead = resolve;
        rejectHead = reject;
      },
    );
    head.catch(() => {});

    const onAbort = () => this.end(id, new Error("the caller left"));
    const call: PendingAsk = {
      ws: app,
      writer: writable.getWriter(),
      signal: request.signal,
      onAbort,
      started: false,
      timer: null,
      resolve: resolveHead,
      reject: rejectHead,
    };
    this.pending.set(id, call);
    request.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      this.arm(id);
      app.send(
        JSON.stringify({
          type: "request",
          id,
          method,
          path: targetUrl.pathname + targetUrl.search,
          headers: forwardedHeaders,
          body: bodyText,
        }),
      );
      const { status, headers: answered } = await head;
      const outHeaders = new Headers(
        filterRelayHeaders(answered, this.limits.returnHeaders, {
          maxCount: this.limits.maxHeaderCount,
          maxValueBytes: this.limits.maxHeaderValueBytes,
        }),
      );
      outHeaders.set("X-Content-Type-Options", "nosniff");
      if (!outHeaders.has("cache-control")) {
        outHeaders.set("Cache-Control", "no-store");
      }
      if (NO_BODY_STATUSES.has(status)) {
        this.end(id);
        return new Response(null, { status, headers: outHeaders });
      }
      return new Response(readable, { status, headers: outHeaders });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      if (this.pending.has(id)) {
        this.end(id, error);
      } else {
        this.cleanupAsk(call);
      }
      this.onError?.(`link relay call ${id} failed: ${error.message}`);
      if (error.message === "timeout") {
        return createLinkJsonRpcErrorResponse(504, "Remote client did not answer in time.");
      }
      return createLinkJsonRpcErrorResponse(502, "Remote client stopped answering.");
    }
  }

  async webSocketMessage(ws: LinkWebSocketLike, message: unknown): Promise<void> {
    // Reject malformed or oversized frames before charging DO budget SQL rows.
    const parsed = parseLinkFrame(message, this.limits.maxFrameBytes);
    if (!parsed.ok) {
      try {
        ws.close(parsed.closeCode, parsed.error);
      } catch {
        // Socket may already be closed.
      }
      return;
    }

    const validated = validateLinkClientFrame(parsed.frame, this.limits);
    if (!validated.ok) {
      try {
        ws.close(1007, validated.error);
      } catch {
        // Socket may already be closed.
      }
      return;
    }

    const budget = await this.enforceBudget({ kind: "ws_message", ws });
    if (!budget.allowed) {
      this.dropSocket(ws);
      try {
        ws.close(1008, "Durable Object free-tier budget exceeded");
      } catch {
        // Socket may already be closed.
      }
      return;
    }

    const tag = readAttachment(ws);
    if (!tag.ok) {
      await this.authenticateSocket(ws, tag, validated);
      return;
    }

    switch (validated.kind) {
      case "auth":
        return;
      case "head": {
        const { id, status, headers } = validated.frame;
        const call = this.pending.get(id);
        if (!call || call.ws !== ws || call.started) return;
        call.started = true;
        this.arm(id);
        call.resolve({ status, headers: headers ?? {} });
        return;
      }
      case "chunk": {
        const { id, data } = validated.frame;
        const call = this.pending.get(id);
        if (!call || call.ws !== ws || !call.started) return;
        this.arm(id);
        call.writer
          .write(encoder.encode(data))
          .catch(() => this.end(id, new Error("the caller left")));
        return;
      }
      case "end": {
        const call = this.pending.get(validated.frame.id);
        if (!call || call.ws !== ws) return;
        this.end(validated.frame.id);
        return;
      }
      case "fail": {
        const call = this.pending.get(validated.frame.id);
        if (!call || call.ws !== ws) return;
        this.end(validated.frame.id, new Error("remote client failed the call"));
        return;
      }
      case "custom":
        if (this.onMessage) {
          await this.onMessage(ws, validated.frame);
        }
        return;
    }
  }

  webSocketClose(ws: LinkWebSocketLike): void {
    this.dropSocket(ws);
    try {
      ws.close(1000, "Closed");
    } catch {
      // Already closed.
    }
  }

  webSocketError(ws: LinkWebSocketLike): void {
    this.webSocketClose(ws);
  }

  private async authenticateSocket(
    ws: LinkWebSocketLike,
    tag: LinkRelaySocketAttachment,
    validated: ReturnType<typeof validateLinkClientFrame>,
  ): Promise<void> {
    if (!validated.ok || validated.kind !== "auth") {
      ws.close(4001, "Unauthorized link socket");
      return;
    }

    let decision: LinkHandshakeDecision;
    if (this.verifyLinkHandshake) {
      try {
        decision = normalizeHandshakeResult(
          await this.verifyLinkHandshake({
            ws,
            frame: validated.frame,
            nonce: tag.nonce,
            env: this.env,
          }),
        );
      } catch (err) {
        this.reportError("verifyLinkHandshake", err);
        decision = { ok: false, reason: "Unauthorized link socket" };
      }
    } else if (this.appSecret !== undefined) {
      const ok =
        typeof validated.frame.mac === "string" &&
        typeof tag.nonce === "string" &&
        (await verifyLinkNonce(this.appSecret, tag.nonce, validated.frame.mac, this.domainPrefix));
      decision = ok ? { ok: true } : { ok: false, reason: "Unauthorized link socket" };
    } else {
      decision = { ok: false, reason: "Unauthorized link socket" };
    }

    if (!decision.ok) {
      ws.close(4001, decision.reason ?? "Unauthorized link socket");
      return;
    }
    if (ws.readyState !== 1 || readAttachment(ws).ok === true) {
      return;
    }

    const mergedMeta = hasSafeMetadata({
      ...(tag.metadata ?? {}),
      ...(decision.metadata ?? {}),
    });
    this.promoteSocket(ws, mergedMeta);
    if (this.onAuthenticated) {
      await this.onAuthenticated(ws, mergedMeta);
    }
  }

  private promoteSocket(ws: LinkWebSocketLike, metadata?: LinkAttachmentMetadata): void {
    for (const other of this.state.getWebSockets()) {
      if (other === ws || readAttachment(other).ok !== true) continue;
      try {
        other.close(4000, "Replaced by a newer connection");
      } catch {
        // Socket may already be closed.
      }
      this.dropSocket(other);
    }
    writeAttachment(ws, {
      ok: true,
      ...(metadata ? { metadata } : {}),
    });
    ws.send(JSON.stringify({ type: "ready" }));
  }

  private async enforceBudget(ctx: LinkBudgetCheckContext): Promise<DurableObjectBudgetDecision> {
    if (this.checkBudget) {
      try {
        return await this.checkBudget(ctx, this.env);
      } catch (err) {
        this.reportError("checkBudget", err);
        return {
          allowed: false,
          status: 429,
          breachedMetric: "requests",
          retryAfterSeconds: 60,
        };
      }
    }

    if (this.budgetGuard) {
      const guard = this.budgetGuard;
      const now = guard.now ? guard.now() : new Date();
      return reserveDurableObjectSqlBudget(guard.storage, {
        requests: 1,
        ...(guard.estimatedDurationMsPerEvent !== undefined
          ? { durationMs: guard.estimatedDurationMsPerEvent }
          : {}),
        perObjectStorageBytesCap: guard.perObjectStorageBytesCap,
        ...(guard.caps !== undefined ? { caps: guard.caps } : {}),
        ...(guard.otherObjectsStoredBytes !== undefined
          ? { otherObjectsStoredBytes: guard.otherObjectsStoredBytes }
          : {}),
        ...(guard.ledgerPageHeadroomBytes !== undefined
          ? { ledgerPageHeadroomBytes: guard.ledgerPageHeadroomBytes }
          : {}),
        now,
      });
    }

    return {
      allowed: true,
      status: 200,
      breachedMetric: null,
      retryAfterSeconds: 0,
    };
  }

  private arm(id: number): void {
    const call = this.pending.get(id);
    if (!call) return;
    if (call.timer !== null) clearTimeout(call.timer);
    call.timer = setTimeout(() => this.end(id, new Error("timeout")), this.limits.waitTimeoutMs);
  }

  private cleanupAsk(call: PendingAsk): void {
    if (call.timer !== null) {
      clearTimeout(call.timer);
      call.timer = null;
    }
    call.signal?.removeEventListener("abort", call.onAbort);
  }

  private end(id: number, err?: Error): void {
    const call = this.pending.get(id);
    if (!call) return;
    this.pending.delete(id);
    this.cleanupAsk(call);

    if (!err && call.started) {
      call.writer.close().catch(() => {});
      return;
    }
    const finalErr = err ?? new Error("the remote client ended the call before its head");
    if (call.ws.readyState === 1 && finalErr.message !== "closed") {
      try {
        call.ws.send(JSON.stringify({ type: "cancel", id }));
      } catch {
        // Socket may have closed concurrently.
      }
    }
    if (!call.started) {
      call.reject(finalErr);
      return;
    }
    this.onError?.(`link relay call ${id} cut: ${finalErr.message}`);
    call.writer.abort(finalErr).catch(() => {});
  }

  private dropSocket(ws: LinkWebSocketLike): void {
    for (const [id, call] of [...this.pending.entries()]) {
      if (call.ws === ws) {
        this.end(id, new Error("closed"));
      }
    }
  }

  private reportError(source: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    this.onError?.(`${source} failed: ${message}`);
  }
}

export function createHibernatingLinkRelay<TEnv = unknown>(
  state: LinkDurableObjectStateLike,
  env: TEnv,
  options: HibernatingLinkRelayOptions<TEnv>,
): HibernatingLinkRelayInstance {
  return new HibernatingLinkRelayController(state, env, options);
}
