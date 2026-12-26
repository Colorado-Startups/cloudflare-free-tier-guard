// SPDX-License-Identifier: Apache-2.0
// Hibernating WebSocket /link relay for Cloudflare Durable Objects.
// Zero OAuth/grant/token issuance (pair with an external auth provider).
// Zero node:* imports.

import { readBoundedBody } from "./gates.js";
import { jsonResponse } from "./headers.js";

export const DEFAULT_LINK_BODY_LIMIT = 512 * 1024;
export const DEFAULT_LINK_WAIT_MS = 5 * 60_000;
export const DEFAULT_MAX_PENDING_HANDSHAKES = 4;
export const DEFAULT_FORWARD_HEADERS: readonly string[] = Object.freeze([
  "content-type",
  "accept",
  "mcp-session-id",
  "mcp-protocol-version",
  "last-event-id",
]);
export const DEFAULT_RETURN_HEADERS: readonly string[] = Object.freeze([
  "content-type",
  "mcp-session-id",
  "cache-control",
]);

const NO_BODY_STATUSES = new Set([204, 205, 304]);
const encoder = new TextEncoder();

export interface LinkSocketAttachment {
  readonly ok: boolean;
  readonly nonce?: string | undefined;
}

export interface LinkWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: LinkSocketAttachment): void;
  deserializeAttachment(): LinkSocketAttachment | null;
}

export interface LinkDurableObjectStateLike {
  acceptWebSocket(ws: LinkWebSocketLike): void;
  getWebSockets(): LinkWebSocketLike[];
  setWebSocketAutoResponse?(pair: unknown): void;
}

export interface LinkRelayOptions {
  readonly appSecret: string;
  readonly domainPrefix?: string | undefined;
  readonly maxBodyBytes?: number | undefined;
  readonly waitMs?: number | undefined;
  readonly maxPendingHandshakes?: number | undefined;
  readonly forwardHeaders?: readonly string[] | undefined;
  readonly returnHeaders?: readonly string[] | undefined;
  readonly createWebSocketPair?: (() => readonly [unknown, LinkWebSocketLike]) | undefined;
  readonly createUpgradeResponse?: ((client: unknown) => Response) | undefined;
  readonly onMessage?: ((ws: LinkWebSocketLike, message: Record<string, unknown>) => void | Promise<void>) | undefined;
  readonly onAuthenticated?: ((ws: LinkWebSocketLike) => void | Promise<void>) | undefined;
  readonly onError?: ((message: string) => void) | undefined;
}

export function base64UrlEncode(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (let i = 0; i < view.length; i += 1) {
    binary += String.fromCharCode(view[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlDecode(text: string): Uint8Array {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function importHmacKey(secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  if (typeof secret !== "string" || secret.length < 16) {
    throw new TypeError("appSecret must be a string of at least 16 characters");
  }
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}

export async function signLinkNonce(secret: string, nonce: string, domainPrefix = "link"): Promise<string> {
  const key = await importHmacKey(secret, "sign");
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(`${domainPrefix}:${nonce}`));
  return base64UrlEncode(sig);
}

export async function verifyLinkNonce(
  secret: string,
  nonce: string,
  mac: string,
  domainPrefix = "link",
): Promise<boolean> {
  if (typeof mac !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(mac) || !nonce) {
    return false;
  }
  try {
    const key = await importHmacKey(secret, "verify");
    return await crypto.subtle.verify("HMAC", key, base64UrlDecode(mac) as BufferSource, encoder.encode(`${domainPrefix}:${nonce}`));
  } catch {
    return false;
  }
}

function randomBase64Url(byteLength = 32): string {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(byteLength)));
}

interface PendingCall {
  readonly ws: LinkWebSocketLike;
  readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  started: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  resolve: (value: { status: number; headers?: Record<string, string> | undefined }) => void;
  reject: (err: Error) => void;
}

function relayRpcError(status: number, message: string): Response {
  return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32000, message } }, status);
}

/**
 * Hibernating WebSocket relay bridging HTTP requests to a single authenticated
 * remote client socket without holding auth tokens or OAuth state.
 */
export class HibernatingLinkRelay {
  private readonly state: LinkDurableObjectStateLike;
  private readonly appSecret: string;
  private readonly domainPrefix: string;
  private readonly maxBodyBytes: number;
  private readonly waitMs: number;
  private readonly maxPendingHandshakes: number;
  private readonly forwardHeaders: readonly string[];
  private readonly returnHeaders: readonly string[];
  private readonly createWebSocketPair: () => readonly [unknown, LinkWebSocketLike];
  private readonly createUpgradeResponse: (client: unknown) => Response;
  private readonly onMessage?: LinkRelayOptions["onMessage"];
  private readonly onAuthenticated?: LinkRelayOptions["onAuthenticated"];
  private readonly onError?: LinkRelayOptions["onError"];
  private readonly pending = new Map<number, PendingCall>();
  private nextId = 0;

  constructor(state: LinkDurableObjectStateLike, options: LinkRelayOptions) {
    if (!options || typeof options.appSecret !== "string" || options.appSecret.length < 16) {
      throw new TypeError("HibernatingLinkRelay requires appSecret of at least 16 characters");
    }
    this.state = state;
    this.appSecret = options.appSecret;
    this.domainPrefix = options.domainPrefix ?? "link";
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_LINK_BODY_LIMIT;
    this.waitMs = options.waitMs ?? DEFAULT_LINK_WAIT_MS;
    this.maxPendingHandshakes = options.maxPendingHandshakes ?? DEFAULT_MAX_PENDING_HANDSHAKES;
    this.forwardHeaders = options.forwardHeaders ?? DEFAULT_FORWARD_HEADERS;
    this.returnHeaders = (options.returnHeaders ?? DEFAULT_RETURN_HEADERS).map((h) => h.toLowerCase());
    this.onMessage = options.onMessage;
    this.onAuthenticated = options.onAuthenticated;
    this.onError = options.onError;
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
        state.setWebSocketAutoResponse(new autoPairCtor("ping", "pong"));
      }
    }
  }

  getAuthenticatedSocket(): LinkWebSocketLike | undefined {
    return this.state.getWebSockets().find((ws) => ws.deserializeAttachment()?.ok === true && ws.readyState === 1);
  }

  handleUpgrade(request: Request): Response {
    if ((request.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket", { status: 426 });
    }
    const strangers = this.state.getWebSockets().filter((ws) => ws.deserializeAttachment()?.ok !== true);
    if (strangers.length >= this.maxPendingHandshakes) {
      strangers[0]?.close(4002, "Too many sockets waiting to sign in");
    }
    const [client, server] = this.createWebSocketPair();
    this.state.acceptWebSocket(server);
    const nonce = randomBase64Url(32);
    server.serializeAttachment({ ok: false, nonce });
    server.send(JSON.stringify({ type: "hello", nonce }));
    return this.createUpgradeResponse(client);
  }

  async forwardRequest(request: Request, targetUrl: URL = new URL(request.url)): Promise<Response> {
    const app = this.getAuthenticatedSocket();
    if (!app) {
      return relayRpcError(503, "Remote client is not connected.");
    }
    const bodyRead = request.method === "POST"
      ? await readBoundedBody(request, this.maxBodyBytes)
      : { ok: true as const, text: "", bytes: new Uint8Array(0) };
    if (!bodyRead.ok) {
      return bodyRead.status === 413
        ? relayRpcError(413, "Request payload exceeds relay limit.")
        : relayRpcError(400, bodyRead.error);
    }

    const id = ++this.nextId;
    const headers: Record<string, string> = {};
    for (const name of this.forwardHeaders) {
      const value = request.headers.get(name);
      if (value !== null) headers[name] = value;
    }

    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    let resolveHead!: (value: { status: number; headers?: Record<string, string> | undefined }) => void;
    let rejectHead!: (err: Error) => void;
    const head = new Promise<{ status: number; headers?: Record<string, string> | undefined }>((resolve, reject) => {
      resolveHead = resolve;
      rejectHead = reject;
    });
    head.catch(() => {});
    const call: PendingCall = {
      ws: app,
      writer: writable.getWriter(),
      started: false,
      timer: null,
      resolve: resolveHead,
      reject: rejectHead,
    };
    this.pending.set(id, call);

    const onAbort = () => this.end(id, new Error("the caller left"));
    request.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      this.arm(id);
      app.send(
        JSON.stringify({
          type: "request",
          id,
          method: request.method,
          path: targetUrl.pathname + targetUrl.search,
          headers,
          body: bodyRead.text,
        }),
      );
      const { status, headers: answered } = await head;
      const outHeaders: Record<string, string> = {};
      for (const [key, val] of Object.entries(answered ?? {})) {
        if (typeof val === "string" && this.returnHeaders.includes(key.toLowerCase())) {
          outHeaders[key] = val;
        }
      }
      return new Response(NO_BODY_STATUSES.has(status) ? null : readable, { status, headers: outHeaders });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      request.signal?.removeEventListener("abort", onAbort);
      if (this.pending.has(id)) {
        this.end(id, error);
      } else if (call.timer !== null) {
        clearTimeout(call.timer);
        call.timer = null;
      }
      this.onError?.(`link relay call ${id} failed: ${error.message}`);
      if (error.message === "timeout") {
        return relayRpcError(504, "Remote client did not answer in time.");
      }
      return relayRpcError(502, "Remote client stopped answering.");
    } finally {
      if (!call.started) {
        request.signal?.removeEventListener("abort", onAbort);
      }
    }
  }

  async handleMessage(ws: LinkWebSocketLike, message: unknown): Promise<void> {
    if (typeof message !== "string") {
      ws.close(1003, "Text only");
      return;
    }
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(message);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        ws.close(1007, "Invalid JSON message");
        return;
      }
      msg = parsed as Record<string, unknown>;
    } catch {
      ws.close(1007, "Not JSON");
      return;
    }

    const tag = ws.deserializeAttachment() ?? { ok: false };
    if (!tag.ok) {
      await this.authenticateSocket(ws, tag, msg);
      return;
    }

    const id = typeof msg.id === "number" ? msg.id : -1;
    const call = this.pending.get(id);
    switch (msg.type) {
      case "head":
        if (!call || call.started) return;
        if (typeof msg.status !== "number" || !Number.isInteger(msg.status) || msg.status < 200 || msg.status > 599) {
          this.end(id, new Error(`bad status ${String(msg.status)}`));
          return;
        }
        call.started = true;
        this.arm(id);
        call.resolve({
          status: msg.status,
          headers:
            msg.headers && typeof msg.headers === "object" && !Array.isArray(msg.headers)
              ? (msg.headers as Record<string, string>)
              : undefined,
        });
        return;
      case "chunk":
        if (!call?.started || typeof msg.data !== "string") return;
        this.arm(id);
        call.writer.write(encoder.encode(msg.data)).catch(() => this.end(id, new Error("the caller left")));
        return;
      case "end":
        this.end(id);
        return;
      case "fail":
        this.end(id, new Error("remote client failed the call"));
        return;
      default:
        if (this.onMessage) {
          await this.onMessage(ws, msg);
        }
        return;
    }
  }

  private async authenticateSocket(
    ws: LinkWebSocketLike,
    tag: LinkSocketAttachment,
    msg: Record<string, unknown>,
  ): Promise<void> {
    const valid =
      msg.type === "auth" &&
      typeof msg.mac === "string" &&
      typeof tag.nonce === "string" &&
      (await verifyLinkNonce(this.appSecret, tag.nonce, msg.mac, this.domainPrefix));
    if (!valid) {
      ws.close(4001, "Unauthorized link socket");
      return;
    }
    if (ws.readyState !== 1 || ws.deserializeAttachment()?.ok === true) {
      return;
    }
    for (const other of this.state.getWebSockets()) {
      if (other === ws || other.deserializeAttachment()?.ok !== true) continue;
      other.close(4000, "Replaced by a newer connection");
      this.dropSocket(other);
    }
    ws.serializeAttachment({ ok: true });
    ws.send(JSON.stringify({ type: "ready" }));
    if (this.onAuthenticated) {
      await this.onAuthenticated(ws);
    }
  }

  private arm(id: number): void {
    const call = this.pending.get(id);
    if (!call) return;
    if (call.timer !== null) clearTimeout(call.timer);
    call.timer = setTimeout(() => this.end(id, new Error("timeout")), this.waitMs);
  }

  private end(id: number, err?: Error): void {
    const call = this.pending.get(id);
    if (!call) return;
    this.pending.delete(id);
    if (call.timer !== null) {
      clearTimeout(call.timer);
      call.timer = null;
    }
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
      if (call.ws === ws) this.end(id, new Error("closed"));
    }
  }

  handleClose(ws: LinkWebSocketLike): void {
    this.dropSocket(ws);
    try {
      ws.close(1000, "Closed");
    } catch {
      // Already closed.
    }
  }

  handleError(ws: LinkWebSocketLike): void {
    this.handleClose(ws);
  }
}

export function createLinkRelay(
  state: LinkDurableObjectStateLike,
  options: LinkRelayOptions,
): HibernatingLinkRelay {
  return new HibernatingLinkRelay(state, options);
}
