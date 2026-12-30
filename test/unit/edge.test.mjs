// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AGENT_CARD_PATH,
  DUAL_SPEC_PROTOCOL_VERSIONS,
  HibernatingLinkRelay,
  LATEST_PROTOCOL_VERSION,
  MCP_APP_MIME_TYPE,
  PRC_BLOCKED_DOMAINS,
  SUPPORTED_PROTOCOL_VERSIONS,
  applySecurityHeaders,
  buildAgentCard,
  buildMcpAppCardHtml,
  buildMcpAppToolMeta,
  buildMcpAppToolResult,
  buildMcpAppUiResource,
  buildServerCard,
  checkOriginAndCsrf,
  classifyMcpClient,
  createAgentCardHandler,
  createMcpWorkerHandler,
  createRateLimiter,
  createServerCardHandler,
  escapeHtml,
  isBlockedPrcHost,
  isKnownMcpProbe,
  readBoundedBody,
  signLinkNonce,
  timingSafeEqual,
  verifyLinkNonce,
} from "../../dist/packages/edge/index.js";

function makeFakeState() {
  const sockets = [];
  let autoPair = null;
  return {
    sockets,
    get autoPair() {
      return autoPair;
    },
    setWebSocketAutoResponse(pair) {
      autoPair = pair;
    },
    acceptWebSocket(ws) {
      sockets.push(ws);
    },
    getWebSockets() {
      return sockets.filter((ws) => !ws.closed);
    },
  };
}

function makeFakeSocket() {
  const sent = [];
  let attachment = null;
  const ws = {
    readyState: 1,
    closed: false,
    closeCode: null,
    closeReason: null,
    sent,
    send(data) {
      sent.push(JSON.parse(data));
    },
    close(code = 1000, reason = "") {
      ws.closed = true;
      ws.readyState = 3;
      ws.closeCode = code;
      ws.closeReason = reason;
    },
    serializeAttachment(value) {
      attachment = value;
    },
    deserializeAttachment() {
      return attachment;
    },
  };
  return ws;
}

test("headers, gates, timingSafeEqual, CSRF, and rate limiter enforce security invariants", async () => {
  assert.equal(escapeHtml(`<script>"x"&'y'</script>`), "&lt;script&gt;&quot;x&quot;&amp;&#39;y&#39;&lt;/script&gt;");
  const res = applySecurityHeaders(new Response("<h1>Hi</h1>", { headers: { "content-type": "text/html" } }), {
    corsOrigin: "https://app.example.org",
  });
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  assert.ok(res.headers.get("content-security-policy")?.includes("default-src 'none'"));
  assert.equal(res.headers.get("access-control-allow-origin"), "https://app.example.org");
  assert.equal(res.headers.get("vary"), "Origin");

  assert.equal(await timingSafeEqual("secret-token-123", "secret-token-123"), true);
  assert.equal(await timingSafeEqual("secret-token-123", "secret-token-124"), false);

  const bigReq = new Request("https://example.org/mcp", { method: "POST", body: "a".repeat(20) });
  assert.deepEqual(await readBoundedBody(bigReq, 10), { ok: false, status: 413, error: "payload_too_large" });

  const csrfOk = await checkOriginAndCsrf(
    new Request("https://example.org/mcp", {
      method: "POST",
      headers: {
        origin: "https://example.org",
        "sec-fetch-site": "same-origin",
        "x-csrf-token": "tok-1",
      },
    }),
    "https://example.org",
    { expectedCsrf: "tok-1" },
  );
  assert.deepEqual(csrfOk, { ok: true });

  const csrfBad = await checkOriginAndCsrf(
    new Request("https://example.org/mcp", {
      method: "POST",
      headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    }),
    "https://example.org",
  );
  assert.equal(csrfBad.ok, false);

  const limiter = createRateLimiter({ maxRequests: 2, windowMs: 1000, maxKeys: 10 });
  assert.equal(limiter.check("ip1", 0).allowed, true);
  assert.equal(limiter.check("ip1", 10).allowed, true);
  assert.equal(limiter.check("ip1", 20).allowed, false);
  assert.equal(limiter.check("ip1", 1001).allowed, true);
});

test("PRC host guard, server card ETag/304, A2A agent card, and SEP-1865 MCP Apps", async () => {
  assert.equal(PRC_BLOCKED_DOMAINS.length, 23);
  assert.equal(isBlockedPrcHost("api.deepseek.com"), true);
  assert.equal(isBlockedPrcHost("mcp.example.org"), false);

  const cardHandler = createServerCardHandler({
    default: {
      name: "example/demo",
      title: "Demo MCP",
      description: "Demo server card",
      version: "1.0.0",
      remoteUrl: "https://mcp.example.org/mcp",
    },
  });
  const first = await cardHandler(new Request("https://mcp.example.org/mcp/server-card"));
  assert.equal(first?.status, 200);
  const etag = first.headers.get("etag");
  assert.ok(etag);
  const second = await cardHandler(
    new Request("https://mcp.example.org/mcp/server-card", { headers: { "if-none-match": etag } }),
  );
  assert.equal(second?.status, 304);
  assert.throws(() => buildServerCard({
    name: "example/bad",
    title: "Bad",
    description: "Bad",
    version: "1.0.0",
    remoteUrl: "https://api.moonshot.ai/mcp",
  }), /PRC/);

  const agentCard = buildAgentCard({
    slug: "demo-agent",
    name: "Demo Agent",
    role: "Helper",
    description: "Assists users.",
    mcpUrl: "https://mcp.example.org/mcp",
    mcpApps: true,
    skills: [{ id: "echo", name: "Echo", description: "Echo input" }],
  });
  assert.equal(agentCard.schemaVersion, "a2a/1.0");
  assert.equal(agentCard.capabilities.mcpApps, true);
  const agentHandler = createAgentCardHandler(agentCard);
  const agentRes = await agentHandler(new Request(`https://mcp.example.org${AGENT_CARD_PATH}`));
  assert.equal(agentRes?.status, 200);

  const meta = buildMcpAppToolMeta("demo-agent");
  assert.equal(meta.ui.resourceUri, "ui://mcp-app/demo-agent/card.html");
  assert.equal(buildMcpAppToolMeta("demo-agent", { namespace: "custom" }).ui.resourceUri, "ui://custom/demo-agent/card.html");
  const html = buildMcpAppCardHtml({ name: "<Evil>", role: "Agent", status: "live", avatarDataUri: "https://evil.example/a.png" });
  assert.ok(html.includes("&lt;Evil&gt;"));
  assert.ok(!html.includes("evil.example"));
  const resource = buildMcpAppUiResource({ slug: "demo-agent", name: "Demo" });
  assert.equal(resource.mimeType, MCP_APP_MIME_TYPE);
  assert.equal(buildMcpAppToolResult({ ok: true }, { slug: "demo-agent", name: "Demo" }).content.length, 2);
});

test("createMcpWorkerHandler handles protocol negotiation, schema validation, auth metadata, SSE 405, and batches", async () => {
  assert.equal(DUAL_SPEC_PROTOCOL_VERSIONS[0], LATEST_PROTOCOL_VERSION);
  assert.equal(DUAL_SPEC_PROTOCOL_VERSIONS.length, 1 + SUPPORTED_PROTOCOL_VERSIONS.length);

  const handler = createMcpWorkerHandler({
    server: { name: "demo-mcp", version: "1.0.0" },
    publicDiscovery: true,
    auth: {
      mode: "oauth",
      authorizationServers: ["https://auth.example.org"],
      verifyToken: (token) => (token === "good-token" ? { sub: "u1" } : null),
    },
    tools: [
      {
        name: "ping_echo",
        description: "Echo a message",
        inputSchema: {
          type: "object",
          properties: { message: { type: "string", minLength: 1 } },
          required: ["message"],
          additionalProperties: false,
        },
        annotations: { title: "Ping Echo", readOnlyHint: true },
        handler: async (args) => ({ echoed: args.message }),
      },
    ],
    resources: [{ uri: "ui://mcp-app/demo/card.html", name: "Card", mimeType: MCP_APP_MIME_TYPE, text: "<p>ok</p>" }],
  });

  const prm = await handler(new Request("https://mcp.example.org/.well-known/oauth-protected-resource"));
  assert.equal(prm.status, 200);
  const prmBody = await prm.json();
  assert.deepEqual(prmBody.authorization_servers, ["https://auth.example.org"]);

  const sse = await handler(new Request("https://mcp.example.org/mcp", { headers: { accept: "text/event-stream" } }));
  assert.equal(sse.status, 405);

  const unauth = await handler(new Request("https://mcp.example.org/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  }));
  assert.equal(unauth.status, 401);

  const batch = await handler(new Request("https://mcp.example.org/mcp", {
    method: "POST",
    headers: { authorization: "Bearer good-token", "content-type": "application/json" },
    body: JSON.stringify([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ping_echo", arguments: { message: "hi" } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ping_echo", arguments: { extra: true } } },
      { jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: "ui://mcp-app/demo/card.html" } },
    ]),
  }));
  assert.equal(batch.status, 200);
  assert.equal(batch.headers.get("mcp-protocol-version"), "2025-06-18");
  const replies = await batch.json();
  assert.equal(replies[0].result.protocolVersion, "2025-06-18");
  assert.deepEqual(replies[1].result.structuredContent, { echoed: "hi" });
  assert.equal(replies[2].error.code, -32602);
  assert.equal(replies[3].result.contents[0].text, "<p>ok</p>");

  const selfOauth = createMcpWorkerHandler({
    server: { name: "bad-oauth", version: "1.0.0" },
    auth: { mode: "oauth", authorizationServers: ["https://mcp.example.org"], verifyToken: () => true },
  });
  const selfPrm = await selfOauth(new Request("https://mcp.example.org/.well-known/oauth-protected-resource"));
  assert.equal(selfPrm.status, 404);

  const badMedia = await handler(new Request("https://mcp.example.org/mcp", {
    method: "POST",
    headers: { authorization: "Bearer good-token", "content-type": "text/plain" },
    body: "{}",
  }));
  assert.equal(badMedia.status, 415);
  assert.equal((await badMedia.json()).error, "unsupported_media_type");

  const badOrigin = await handler(new Request("https://mcp.example.org/mcp", {
    method: "POST",
    headers: { authorization: "Bearer good-token", "content-type": "application/json", origin: "https://evil.example" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  }));
  assert.equal(badOrigin.status, 403);
  assert.equal((await badOrigin.json()).error, "invalid_origin");

  assert.throws(() =>
    createMcpWorkerHandler({
      server: { name: "http-oauth", version: "1.0.0" },
      auth: { mode: "oauth", authorizationServers: ["http://auth.example.org"], verifyToken: () => true },
    }),
  );
  assert.throws(() =>
    createMcpWorkerHandler({
      server: { name: "prc-oauth", version: "1.0.0" },
      auth: { mode: "oauth", authorizationServers: ["https://auth.example.cn"], verifyToken: () => true },
    }),
  );
});

test("HibernatingLinkRelay handles HMAC auth, streaming head/chunk/end, replacement, 413, 502, 504, and abort", async () => {
  const secret = "super-secret-relay-key-12345";
  const state = makeFakeState();
  const created = [];
  const customSeen = [];
  const origPair = globalThis.WebSocketRequestResponsePair;
  globalThis.WebSocketRequestResponsePair = class Pair {
    constructor(req, res) {
      this.req = req;
      this.res = res;
    }
  };
  try {
    const relay = new HibernatingLinkRelay(state, {
      appSecret: secret,
      waitMs: 50,
      maxBodyBytes: 100,
      maxPendingHandshakes: 2,
      createWebSocketPair: () => {
        const ws = makeFakeSocket();
        created.push(ws);
        return [{ client: true }, ws];
      },
      createUpgradeResponse: (client) => ({ status: 101, webSocket: client }),
      onMessage: (_ws, msg) => {
        customSeen.push(msg);
      },
    });
    assert.equal(state.autoPair.req, "ping");
    assert.equal(state.autoPair.res, "pong");

    // Non-websocket upgrade returns 426.
    assert.equal(relay.handleUpgrade(new Request("https://example.org/link")).status, 426);

    // No connected socket -> 503.
    const noSock = await relay.forwardRequest(new Request("https://example.org/mcp", { method: "POST", body: "{}" }));
    assert.equal(noSock.status, 503);

    // Bad HMAC closes with 4001.
    const badRes = relay.handleUpgrade(new Request("https://example.org/link", { headers: { upgrade: "websocket" } }));
    assert.equal(badRes.status, 101);
    const badWs = created[0];
    await relay.handleMessage(badWs, JSON.stringify({ type: "auth", mac: "bad" }));
    assert.equal(badWs.closeCode, 4001);

    // Valid handshake succeeds and enables streaming relay.
    relay.handleUpgrade(new Request("https://example.org/link", { headers: { upgrade: "websocket" } }));
    const ws1 = created[1];
    const nonce = ws1.sent[0].nonce;
    const mac = await signLinkNonce(secret, nonce);
    assert.equal(await verifyLinkNonce(secret, nonce, mac), true);
    await relay.handleMessage(ws1, JSON.stringify({ type: "auth", mac }));
    assert.equal(ws1.sent[1].type, "ready");

    // Custom non-relay message delegates to onMessage hook.
    await relay.handleMessage(ws1, JSON.stringify({ type: "ping-note", ok: true }));
    assert.deepEqual(customSeen, [{ type: "ping-note", ok: true }]);

    // Oversized body returns 413 using byte length (multi-byte UTF-8).
    const bigUtf8 = await relay.forwardRequest(
      new Request("https://example.org/mcp", { method: "POST", body: "€".repeat(40) }),
    );
    assert.equal(bigUtf8.status, 413);

    // Successful streamed response.
    const callPromise = relay.forwardRequest(
      new Request("https://example.org/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"ping":true}',
      }),
    );
    await new Promise((r) => setTimeout(r, 5));
    const reqMsg = ws1.sent.find((m) => m.type === "request");
    assert.ok(reqMsg);
    await relay.handleMessage(ws1, JSON.stringify({ type: "head", id: reqMsg.id, status: 200, headers: { "content-type": "application/json" } }));
    await relay.handleMessage(ws1, JSON.stringify({ type: "chunk", id: reqMsg.id, data: '{"ok":' }));
    await relay.handleMessage(ws1, JSON.stringify({ type: "chunk", id: reqMsg.id, data: "true}" }));
    await relay.handleMessage(ws1, JSON.stringify({ type: "end", id: reqMsg.id }));
    const relayed = await callPromise;
    assert.equal(relayed.status, 200);
    assert.equal(await relayed.text(), '{"ok":true}');

    // Timeout returns 504.
    const timeoutRes = await relay.forwardRequest(
      new Request("https://example.org/mcp", { method: "POST", body: "{}" }),
    );
    assert.equal(timeoutRes.status, 504);

    // Replacing authenticated socket closes previous with 4000 and fails pending call with 502.
    const dropPromise = relay.forwardRequest(new Request("https://example.org/mcp", { method: "POST", body: "{}" }));
    await new Promise((r) => setTimeout(r, 5));
    relay.handleUpgrade(new Request("https://example.org/link", { headers: { upgrade: "websocket" } }));
    const ws2 = created[2];
    const mac2 = await signLinkNonce(secret, ws2.sent[0].nonce);
    await relay.handleMessage(ws2, JSON.stringify({ type: "auth", mac: mac2 }));
    assert.equal(ws1.closeCode, 4000);
    assert.equal((await dropPromise).status, 502);

    // Caller abort sends cancel to remote socket and returns 502.
    const controller = new AbortController();
    const abortPromise = relay.forwardRequest(
      new Request("https://example.org/mcp", { method: "POST", body: "{}", signal: controller.signal }),
    );
    await new Promise((r) => setTimeout(r, 5));
    controller.abort();
    assert.equal((await abortPromise).status, 502);
    assert.ok(ws2.sent.some((m) => m.type === "cancel"));

    // Clean close clears any remaining timers.
    relay.handleClose(ws2);
  } finally {
    globalThis.WebSocketRequestResponsePair = origPair;
  }
});

test("onTelemetry captures MCP calls, tool_error, probe classification, and swallows callback errors", async () => {
  assert.equal(isKnownMcpProbe("SentinelOracle/0.1 (+https://glimind.com/opt-out)"), true);
  assert.equal(isKnownMcpProbe("Mozilla/5.0 (compatible; Claude-User/1.0)"), false);
  assert.equal(isKnownMcpProbe("python-httpx/0.28.1", "mcpbeat-probe"), true);
  assert.equal(classifyMcpClient({ aiClientId: "cursor", clientInfoName: "claude", userAgent: "curl/8.7.1" }), "cursor");
  assert.equal(classifyMcpClient({ clientInfoName: "Claude Desktop", userAgent: "node" }), "claude-desktop");
  assert.equal(classifyMcpClient({ userAgent: "Mozilla/5.0 (compatible; Claude-User/1.0)" }), "claude-user");
  assert.equal(classifyMcpClient({ userAgent: "unknown-agent/1.0" }), "other");

  const events = [];
  const waitUntilPromises = [];
  const handler = createMcpWorkerHandler({
    server: { name: "telemetry-test", version: "1.0.0" },
    publicDiscovery: true,
    onTelemetry: async (event) => {
      events.push(event);
      if (event.toolName === "boom") {
        throw new Error("telemetry sink down");
      }
    },
    tools: [
      {
        name: "ok_tool",
        description: "Returns ok",
        inputSchema: { type: "object", additionalProperties: false },
        annotations: { title: "OK Tool", readOnlyHint: true },
        handler: () => ({ ok: true }),
      },
      {
        name: "boom",
        description: "Returns tool error",
        inputSchema: { type: "object", additionalProperties: false },
        annotations: { title: "Boom Tool", readOnlyHint: true },
        handler: () => ({ content: [{ type: "text", text: "failed" }], isError: true }),
      },
    ],
  });

  const runtimeCtx = { ctx: { waitUntil: (p) => waitUntilPromises.push(p) } };
  const headers = { "content-type": "application/json", "user-agent": "Mozilla/5.0 (compatible; Claude-User/1.0)" };

  const initRes = await handler(
    new Request("https://example.org/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", clientInfo: { name: "Cursor", version: "1.0" } },
      }),
    }),
    runtimeCtx,
  );
  assert.equal(initRes.status, 200);

  const okRes = await handler(
    new Request("https://example.org/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "SentinelOracle/0.1" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ok_tool", arguments: {} } }),
    }),
    runtimeCtx,
  );
  assert.equal(okRes.status, 200);

  const boomRes = await handler(
    new Request("https://example.org/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "boom", arguments: {} } }),
    }),
    runtimeCtx,
  );
  assert.equal(boomRes.status, 200);

  await Promise.all(waitUntilPromises);
  assert.equal(events.length, 3);
  assert.equal(events[0].method, "initialize");
  assert.equal(events[0].clientName, "cursor");
  assert.equal(events[0].isProbe, false);
  assert.equal(events[0].ok, true);
  assert.equal(events[0].protocolVersion, "2025-11-25");
  assert.equal(events[1].toolName, "ok_tool");
  assert.equal(events[1].isProbe, true);
  assert.equal(events[1].ok, true);
  assert.equal(events[2].toolName, "boom");
  assert.equal(events[2].ok, false);
  assert.equal(events[2].errorType, "tool_error");
  assert.equal(events[2].httpStatus, 200);

  // Unknown tool, invalid protocolVersion, resources/read query stripping, sync throw, and top-level waitUntil.
  const syncEvents = [];
  const topWaitUntil = [];
  const strictHandler = createMcpWorkerHandler({
    server: { name: "strict-telemetry", version: "1.0.0" },
    publicDiscovery: true,
    onTelemetry: (event) => {
      syncEvents.push(event);
      throw new Error("sync boom");
    },
    resources: [{ uri: "app://overview", mimeType: "text/plain", text: "ok" }],
    readResource: (uri) => (uri.startsWith("app://items/") ? { uri, mimeType: "text/plain", text: "item" } : null),
  });

  const unknownRes = await strictHandler(
    new Request("https://example.org/mcp", {
      method: "POST",
      headers: { ...headers, "mcp-protocol-version": "alice@example.com secret" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "secret@example.com" } }),
    }),
    { waitUntil: (p) => topWaitUntil.push(p) },
  );
  assert.equal(unknownRes.status, 200);

  const resourceRes = await strictHandler(
    new Request("https://example.org/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "resources/read",
        params: { uri: "app://items/123?token=secret#frag" },
      }),
    }),
    { waitUntil: (p) => topWaitUntil.push(p) },
  );
  assert.equal(resourceRes.status, 200);

  await Promise.all(topWaitUntil);
  assert.equal(syncEvents.length, 2);
  assert.equal(syncEvents[0].toolName, "unknown");
  assert.equal(syncEvents[0].protocolVersion, undefined);
  assert.equal(syncEvents[0].ok, false);
  assert.equal(syncEvents[0].errorType, "-32602");
  assert.equal(syncEvents[1].toolName, "app://items/123");
  assert.ok(!JSON.stringify(syncEvents[1]).includes("secret"));
});
