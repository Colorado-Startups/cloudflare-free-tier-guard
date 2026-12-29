// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_LINK_LIMITS,
  HibernatingLinkRelayController,
  createHibernatingLinkRelay,
  createLinkJsonRpcErrorResponse,
  filterRelayHeaders,
  normalizeLinkLimits,
  parseLinkFrame,
  signLinkNonce,
  validateLinkClientFrame,
  verifyLinkNonce,
} from "../../dist/packages/link/index.js";

function makeFakeSocket() {
  let attachment = null;
  const sent = [];
  const ws = {
    readyState: 1,
    closeCode: null,
    closeReason: null,
    sent,
    send(data) {
      sent.push(JSON.parse(data));
    },
    close(code, reason) {
      ws.readyState = 3;
      ws.closeCode = code;
      ws.closeReason = reason;
    },
    serializeAttachment(value) {
      attachment = structuredClone(value);
    },
    deserializeAttachment() {
      return attachment ? structuredClone(attachment) : null;
    },
  };
  return ws;
}

function makeFakeState() {
  const sockets = [];
  return {
    sockets,
    autoPair: null,
    acceptWebSocket(ws) {
      sockets.push(ws);
    },
    getWebSockets() {
      return sockets.filter((ws) => ws.readyState !== 3);
    },
    setWebSocketAutoResponse(pair) {
      this.autoPair = pair;
    },
  };
}

function makeMockSqlStorage(databaseSize = 4_096) {
  const rows = new Map();
  let tableCreated = false;
  return {
    sql: {
      databaseSize,
      exec(query, ...bindings) {
        const trimmed = query.trim();
        if (trimmed.startsWith("CREATE TABLE IF NOT EXISTS spend_counters")) {
          tableCreated = true;
          return { toArray: () => [] };
        }
        if (trimmed.startsWith("SELECT 1 FROM sqlite_master")) {
          return { toArray: () => (tableCreated ? [{ 1: 1 }] : []) };
        }
        if (trimmed.startsWith("SELECT used FROM spend_counters")) {
          const key = `${bindings[0]}\u0000${bindings[1]}`;
          return rows.has(key) ? { toArray: () => [{ used: rows.get(key) }] } : { toArray: () => [] };
        }
        if (trimmed.startsWith("INSERT INTO spend_counters")) {
          const key = `${bindings[0]}\u0000${bindings[1]}`;
          const next = (rows.get(key) ?? 0) + bindings[2];
          if (next > bindings[3]) return { toArray: () => [] };
          rows.set(key, next);
          return { toArray: () => [{ used: next }] };
        }
        throw new Error(`Unexpected SQL: ${query}`);
      },
    },
    transactionSync(closure) {
      const backup = new Map(rows);
      try {
        return closure();
      } catch (err) {
        rows.clear();
        for (const [k, v] of backup.entries()) rows.set(k, v);
        throw err;
      }
    },
  };
}

test("DEFAULT_LINK_LIMITS is deeply frozen and normalizeLinkLimits fails closed", () => {
  assert.equal(Object.isFrozen(DEFAULT_LINK_LIMITS), true);
  assert.equal(Object.isFrozen(DEFAULT_LINK_LIMITS.forwardHeaders), true);
  assert.equal(Object.isFrozen(DEFAULT_LINK_LIMITS.returnHeaders), true);
  assert.equal(Object.isFrozen(DEFAULT_LINK_LIMITS.allowedMethods), true);
  assert.equal(DEFAULT_LINK_LIMITS.maxBodyBytes, 512 * 1024);
  assert.equal(DEFAULT_LINK_LIMITS.maxConcurrentAsks, 64);

  assert.throws(() => {
    DEFAULT_LINK_LIMITS.maxBodyBytes = 1;
  }, TypeError);

  const custom = normalizeLinkLimits({
    forwardHeaders: ["Content-Type", "content-type", "X-Trace-Id"],
    allowedMethods: ["post", "get"],
  });
  assert.deepEqual(custom.forwardHeaders, ["content-type", "x-trace-id"]);
  assert.deepEqual(custom.allowedMethods, ["POST", "GET"]);

  assert.throws(() => normalizeLinkLimits({ maxBodyBytes: 0 }), RangeError);
  assert.throws(() => normalizeLinkLimits({ maxConcurrentAsks: -1 }), RangeError);
  assert.throws(() => normalizeLinkLimits({ allowedMethods: [] }), RangeError);
  assert.throws(() => normalizeLinkLimits({ forwardHeaders: ["bad header"] }), RangeError);
});

test("parseLinkFrame, validateLinkClientFrame, filterRelayHeaders, and error response helpers", async () => {
  assert.deepEqual(parseLinkFrame(new Uint8Array([1, 2])), {
    ok: false,
    closeCode: 1003,
    error: "text_frames_only",
  });
  assert.deepEqual(parseLinkFrame(JSON.stringify({ type: "chunk", data: "€".repeat(20) }), 40), {
    ok: false,
    closeCode: 1009,
    error: "frame_too_large",
  });
  assert.equal(parseLinkFrame("{bad").closeCode, 1007);
  assert.equal(parseLinkFrame("[]").closeCode, 1007);
  assert.equal(parseLinkFrame("{}").closeCode, 1007);

  const badHeadStatus = validateLinkClientFrame({ type: "head", id: 1, status: 99 });
  assert.equal(badHeadStatus.ok, false);
  const badHeadCrlf = validateLinkClientFrame({
    type: "head",
    id: 1,
    status: 200,
    headers: { "content-type": "application/json\r\nX-Evil: 1" },
  });
  assert.equal(badHeadCrlf.ok, false);

  const validHead = validateLinkClientFrame({
    type: "head",
    id: 7,
    status: 200,
    headers: { "Content-Type": "application/json", "X-Dropped": "nope" },
  });
  assert.equal(validHead.ok, true);
  assert.deepEqual(validHead.frame.headers, { "content-type": "application/json" });

  assert.equal(validateLinkClientFrame({ type: "chunk", id: 0, data: "a" }).ok, false);
  assert.equal(validateLinkClientFrame({ type: "end", id: 2 }).kind, "end");
  assert.equal(validateLinkClientFrame({ type: "fail", id: 2, reason: "boom" }).kind, "fail");
  assert.equal(validateLinkClientFrame({ type: "custom-note", hello: "world" }).kind, "custom");

  const filtered = filterRelayHeaders(
    new Headers({
      "Content-Type": "application/json",
      "X-Secret": "skip",
    }),
    ["content-type", "accept"],
  );
  assert.deepEqual(filtered, { "content-type": "application/json" });

  const errRes = createLinkJsonRpcErrorResponse(429, "slow down", {
    retryAfterSeconds: 12,
    headers: { "WWW-Authenticate": 'Bearer realm="test"' },
  });
  assert.equal(errRes.status, 429);
  assert.equal(errRes.headers.get("Retry-After"), "12");
  assert.equal(errRes.headers.get("Cache-Control"), "no-store");
  assert.equal(errRes.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(errRes.headers.get("WWW-Authenticate"), 'Bearer realm="test"');
});

test("createHibernatingLinkRelay enforces auth hooks, limits, budgets, streaming, abort, and hibernation recovery", async () => {
  const secret = "cfg8-relay-hmac-secret-123456";
  const origPair = globalThis.WebSocketRequestResponsePair;
  globalThis.WebSocketRequestResponsePair = class Pair {
    constructor(req, res) {
      this.req = req;
      this.res = res;
    }
  };

  try {
    // Constructor fails closed without auth configuration.
    assert.throws(() => createHibernatingLinkRelay(makeFakeState(), {}, {}), TypeError);
    assert.throws(
      () => createHibernatingLinkRelay(makeFakeState(), {}, { appSecret: "short" }),
      TypeError,
    );

    // Upgrade-only auth hook promotes immediately without handshake.
    const upgradeOnlyState = makeFakeState();
    const upgradeCreated = [];
    const upgradeOnlyRelay = createHibernatingLinkRelay(
      upgradeOnlyState,
      { expectedToken: "up-ok" },
      {
        allowUnauthenticatedRequests: true,
        verifyLinkUpgrade: (req, env) =>
          req.headers.get("x-up") === env.expectedToken
            ? { ok: true, metadata: { tenant: "alpha" } }
            : { ok: false, status: 403, error: "Forbidden upgrade" },
        createWebSocketPair: () => {
          const ws = makeFakeSocket();
          upgradeCreated.push(ws);
          return [{ client: true }, ws];
        },
        createUpgradeResponse: (client) => ({ status: 101, webSocket: client }),
      },
    );
    const badUp = await upgradeOnlyRelay.handleUpgrade(
      new Request("https://example.org/link", { headers: { upgrade: "websocket", "x-up": "no" } }),
    );
    assert.equal(badUp.status, 403);
    const okUp = await upgradeOnlyRelay.handleUpgrade(
      new Request("https://example.org/link", { headers: { upgrade: "websocket", "x-up": "up-ok" } }),
    );
    assert.equal(okUp.status, 101);
    assert.deepEqual(upgradeCreated[0].sent, [{ type: "ready" }]);
    assert.deepEqual(upgradeCreated[0].deserializeAttachment(), { ok: true, metadata: { tenant: "alpha" } });

    // Full relay with custom handshake, request auth, flood cap, body limit, timeout, and budget guard.
    const state = makeFakeState();
    const created = [];
    const customSeen = [];
    let allowBudget = true;
    const relay = new HibernatingLinkRelayController(
      state,
      { bearer: "Bearer ok" },
      {
        limits: {
          maxBodyBytes: 80,
          waitTimeoutMs: 40,
          maxConcurrentAsks: 1,
          perIpMaxRequests: 20,
          perIpMaxUpgrades: 10,
          maxPendingHandshakes: 2,
        },
        authorizeRequest: (req, env) =>
          req.headers.get("authorization") === env.bearer
            ? { ok: true }
            : {
                ok: false,
                status: 401,
                error: "Unauthorized",
                headers: { "WWW-Authenticate": 'Bearer realm="mcp"' },
              },
        verifyLinkHandshake: ({ frame }) =>
          frame.token === "hs-ok"
            ? { ok: true, metadata: { clientId: "desktop-1" } }
            : { ok: false, reason: "Bad token" },
        checkBudget: () =>
          allowBudget
            ? { allowed: true, status: 200, breachedMetric: null, retryAfterSeconds: 0 }
            : { allowed: false, status: 429, breachedMetric: "requests", retryAfterSeconds: 900 },
        createWebSocketPair: () => {
          const ws = makeFakeSocket();
          created.push(ws);
          return [{ client: true }, ws];
        },
        createUpgradeResponse: (client) => ({ status: 101, webSocket: client }),
        onMessage: (_ws, msg) => {
          customSeen.push(msg);
        },
      },
    );
    assert.equal(state.autoPair.req, "ping");
    assert.equal(state.autoPair.res, "pong");

    // Auth hook rejects request with 401 + WWW-Authenticate.
    const unauthReq = await relay.fetch(
      new Request("https://example.org/mcp", { method: "POST", body: "{}" }),
    );
    assert.equal(unauthReq.status, 401);
    assert.equal(unauthReq.headers.get("WWW-Authenticate"), 'Bearer realm="mcp"');

    // Method not allowed returns 405 with Allow.
    const badMethod = await relay.fetch(
      new Request("https://example.org/mcp", {
        method: "PUT",
        headers: { authorization: "Bearer ok" },
        body: "{}",
      }),
    );
    assert.equal(badMethod.status, 405);
    assert.equal(badMethod.headers.get("Allow"), "GET, POST, DELETE");

    // Offline client returns 503.
    const offline = await relay.fetch(
      new Request("https://example.org/mcp", {
        method: "POST",
        headers: { authorization: "Bearer ok" },
        body: "{}",
      }),
    );
    assert.equal(offline.status, 503);

    // Bad handshake closes with 4001.
    await relay.handleUpgrade(new Request("https://example.org/link", { headers: { upgrade: "websocket" } }));
    const badWs = created[0];
    await relay.webSocketMessage(badWs, JSON.stringify({ type: "auth", token: "nope" }));
    assert.equal(badWs.closeCode, 4001);

    // Valid handshake succeeds and stores metadata.
    await relay.handleUpgrade(new Request("https://example.org/link", { headers: { upgrade: "websocket" } }));
    const ws1 = created[1];
    assert.equal(ws1.sent[0].type, "hello");
    await relay.webSocketMessage(ws1, JSON.stringify({ type: "auth", token: "hs-ok" }));
    assert.equal(ws1.sent[1].type, "ready");
    assert.deepEqual(ws1.deserializeAttachment(), { ok: true, metadata: { clientId: "desktop-1" } });

    // Custom frame forwards to onMessage.
    await relay.webSocketMessage(ws1, JSON.stringify({ type: "client-ping", seq: 1 }));
    assert.deepEqual(customSeen, [{ type: "client-ping", seq: 1 }]);

    // Oversized UTF-8 body returns 413.
    const tooBig = await relay.forwardRequest(
      new Request("https://example.org/mcp", {
        method: "POST",
        headers: { authorization: "Bearer ok" },
        body: "€".repeat(30), // 90 bytes > 80
      }),
    );
    assert.equal(tooBig.status, 413);

    // Streaming multi-chunk relay + maxConcurrentAsks queue cap (429).
    const firstPromise = relay.forwardRequest(
      new Request("https://example.org/mcp", {
        method: "POST",
        headers: { authorization: "Bearer ok", "content-type": "application/json" },
        body: '{"ok":1}',
      }),
    );
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(relay.getPendingCount(), 1);
    const queued = await relay.forwardRequest(
      new Request("https://example.org/mcp", {
        method: "POST",
        headers: { authorization: "Bearer ok" },
        body: "{}",
      }),
    );
    assert.equal(queued.status, 429);
    assert.equal(queued.headers.get("Retry-After"), "1");

    const reqFrame = ws1.sent.find((m) => m.type === "request");
    await relay.webSocketMessage(
      ws1,
      JSON.stringify({ type: "head", id: reqFrame.id, status: 200, headers: { "content-type": "application/json" } }),
    );
    await relay.webSocketMessage(ws1, JSON.stringify({ type: "chunk", id: reqFrame.id, data: '{"a":' }));
    await relay.webSocketMessage(ws1, JSON.stringify({ type: "chunk", id: reqFrame.id, data: "1}" }));
    await relay.webSocketMessage(ws1, JSON.stringify({ type: "end", id: reqFrame.id }));
    const streamed = await firstPromise;
    assert.equal(streamed.status, 200);
    assert.equal(streamed.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(streamed.headers.get("Cache-Control"), "no-store");
    assert.equal(await streamed.text(), '{"a":1}');

    // 204 no-body response releases pending slot immediately even without end frame.
    const noBodyPromise = relay.forwardRequest(
      new Request("https://example.org/mcp", {
        method: "POST",
        headers: { authorization: "Bearer ok" },
        body: "{}",
      }),
    );
    await new Promise((r) => setTimeout(r, 5));
    const req2 = ws1.sent.filter((m) => m.type === "request")[1];
    await relay.webSocketMessage(ws1, JSON.stringify({ type: "head", id: req2.id, status: 204 }));
    const noBodyRes = await noBodyPromise;
    assert.equal(noBodyRes.status, 204);
    assert.equal(noBodyRes.body, null);
    assert.equal(relay.getPendingCount(), 0);

    // Pre-aborted request signal returns 499 without sending a frame or holding a slot.
    const preAborted = new AbortController();
    preAborted.abort();
    const sentBeforeAbort = ws1.sent.length;
    const preAbortRes = await relay.forwardRequest(
      new Request("https://example.org/mcp", {
        method: "POST",
        headers: { authorization: "Bearer ok" },
        body: "{}",
        signal: preAborted.signal,
      }),
    );
    assert.equal(preAbortRes.status, 499);
    assert.equal(ws1.sent.length, sentBeforeAbort);
    assert.equal(relay.getPendingCount(), 0);

    // Concurrent calls racing across readBoundedBody still enforce maxConcurrentAsks = 1.
    const slowStreamA = new ReadableStream({
      start(ctrl) {
        setTimeout(() => {
          ctrl.enqueue(new TextEncoder().encode("{}"));
          ctrl.close();
        }, 15);
      },
    });
    const slowReqA = relay.forwardRequest(
      new Request("https://example.org/mcp", {
        method: "POST",
        headers: { authorization: "Bearer ok" },
        body: slowStreamA,
        duplex: "half",
      }),
    );
    const racingReqB = await relay.forwardRequest(
      new Request("https://example.org/mcp", {
        method: "POST",
        headers: { authorization: "Bearer ok" },
        body: "{}",
      }),
    );
    assert.equal(racingReqB.status, 429);
    const resA = await slowReqA;
    assert.equal(resA.status, 504);

    // Malformed WS frame closes with 1007 without invoking checkBudget.
    let budgetCalls = 0;
    const budgetCheckState = makeFakeState();
    const budgetCheckWs = makeFakeSocket();
    budgetCheckState.acceptWebSocket(budgetCheckWs);
    budgetCheckWs.serializeAttachment({ ok: true });
    const budgetOrderRelay = createHibernatingLinkRelay(
      budgetCheckState,
      {},
      {
        appSecret: secret,
        allowUnauthenticatedRequests: true,
        checkBudget: () => {
          budgetCalls += 1;
          return { allowed: true, status: 200, breachedMetric: null, retryAfterSeconds: 0 };
        },
      },
    );
    await budgetOrderRelay.webSocketMessage(budgetCheckWs, "{bad-json");
    assert.equal(budgetCheckWs.closeCode, 1007);
    assert.equal(budgetCalls, 0);

    // Timeout returns 504.
    const timeoutRes = await relay.forwardRequest(
      new Request("https://example.org/mcp", {
        method: "POST",
        headers: { authorization: "Bearer ok" },
        body: "{}",
      }),
    );
    assert.equal(timeoutRes.status, 504);

    // Abort sends cancel frame.
    const controller = new AbortController();
    const abortPromise = relay.forwardRequest(
      new Request("https://example.org/mcp", {
        method: "POST",
        headers: { authorization: "Bearer ok" },
        body: "{}",
        signal: controller.signal,
      }),
    );
    await new Promise((r) => setTimeout(r, 5));
    controller.abort();
    assert.equal((await abortPromise).status, 502);
    assert.ok(ws1.sent.some((m) => m.type === "cancel"));

    // Simulated hibernation recovery: a brand-new controller over the same state immediately relays.
    const resumed = createHibernatingLinkRelay(
      state,
      { bearer: "Bearer ok" },
      {
        appSecret: secret,
        authorizeRequest: (req, env) => req.headers.get("authorization") === env.bearer,
        limits: { waitTimeoutMs: 500 },
      },
    );
    assert.equal(resumed.getAuthenticatedSocket(), ws1);
    const resumedPromise = resumed.forwardRequest(
      new Request("https://example.org/mcp", {
        method: "POST",
        headers: { authorization: "Bearer ok" },
        body: '{"resumed":true}',
      }),
    );
    await new Promise((r) => setTimeout(r, 5));
    const resumedReq = ws1.sent.filter((m) => m.type === "request").at(-1);
    await resumed.webSocketMessage(ws1, JSON.stringify({ type: "head", id: resumedReq.id, status: 200 }));
    await resumed.webSocketMessage(ws1, JSON.stringify({ type: "chunk", id: resumedReq.id, data: "ok" }));
    await resumed.webSocketMessage(ws1, JSON.stringify({ type: "end", id: resumedReq.id }));
    assert.equal(await (await resumedPromise).text(), "ok");

    // Socket replacement closes previous socket with 4000.
    const hmacWs = makeFakeSocket();
    state.acceptWebSocket(hmacWs);
    hmacWs.serializeAttachment({ ok: false, nonce: "abc-nonce" });
    const mac = await signLinkNonce(secret, "abc-nonce");
    assert.equal(await verifyLinkNonce(secret, "abc-nonce", mac), true);
    await resumed.webSocketMessage(hmacWs, JSON.stringify({ type: "auth", mac }));
    assert.equal(ws1.closeCode, 4000);
    assert.equal(resumed.getAuthenticatedSocket(), hmacWs);

    // Budget denial on HTTP returns 429; on ws_message closes socket with 1008.
    allowBudget = false;
    const budgetHttp = await relay.forwardRequest(
      new Request("https://example.org/mcp", {
        method: "POST",
        headers: { authorization: "Bearer ok" },
        body: "{}",
      }),
    );
    assert.equal(budgetHttp.status, 429);
    assert.equal(budgetHttp.headers.get("Retry-After"), "900");
    await relay.webSocketMessage(hmacWs, JSON.stringify({ type: "end", id: 99 }));
    assert.equal(hmacWs.closeCode, 1008);

    // Declarative CFG-7 SQL budgetGuard denies requests and upgrades when daily cap is exhausted.
    const sqlStorage = makeMockSqlStorage(4_096);
    const floodState = makeFakeState();
    const sqlRelay = createHibernatingLinkRelay(
      floodState,
      {},
      {
        appSecret: secret,
        allowUnauthenticatedRequests: true,
        limits: { perIpMaxRequests: 2, perIpMaxUpgrades: 1 },
        budgetGuard: {
          storage: sqlStorage,
          perObjectStorageBytesCap: 45_000_000,
          caps: { requestsPerDay: 1, sqlRowsWrittenPerDay: 1_000 },
        },
        createWebSocketPair: () => [{ client: true }, makeFakeSocket()],
        createUpgradeResponse: (client) => ({ status: 101, webSocket: client }),
      },
    );
    const firstUp = await sqlRelay.handleUpgrade(
      new Request("https://example.org/link", {
        headers: { upgrade: "websocket", "cf-connecting-ip": "1.2.3.4" },
      }),
    );
    assert.equal(firstUp.status, 101);
    const floodUp = await sqlRelay.handleUpgrade(
      new Request("https://example.org/link", {
        headers: { upgrade: "websocket", "cf-connecting-ip": "1.2.3.4" },
      }),
    );
    assert.equal(floodUp.status, 429);
    const budgetCapReq = await sqlRelay.forwardRequest(
      new Request("https://example.org/mcp", {
        method: "POST",
        headers: { "cf-connecting-ip": "5.6.7.8" },
        body: "{}",
      }),
    );
    assert.equal(budgetCapReq.status, 429);
  } finally {
    globalThis.WebSocketRequestResponsePair = origPair;
  }
});
