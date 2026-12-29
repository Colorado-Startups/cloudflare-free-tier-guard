// SPDX-License-Identifier: Apache-2.0
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

interface ServerFrame {
  type: string;
  nonce?: string;
  id?: number;
  method?: string;
  path?: string;
  body?: string;
}

type CfWebSocket = WebSocket & { accept(): void };

async function openLinkSocket(url: string): Promise<CfWebSocket> {
  const res = await SELF.fetch(url, { headers: { Upgrade: "websocket" } });
  expect(res.status).toBe(101);
  const ws = (res as unknown as { webSocket?: CfWebSocket }).webSocket;
  if (!ws) throw new Error("Expected upgraded WebSocket");
  ws.accept();
  return ws;
}

function waitForMessage(ws: WebSocket, timeoutMs = 2_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for WS message")), timeoutMs);
    const onMessage = (event: MessageEvent) => {
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      resolve(String(event.data));
    };
    ws.addEventListener("message", onMessage);
  });
}

function waitForClose(ws: WebSocket, timeoutMs = 2_000): Promise<CloseEvent> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for WS close")), timeoutMs);
    const onClose = (event: CloseEvent) => {
      clearTimeout(timer);
      ws.removeEventListener("close", onClose);
      resolve(event);
    };
    ws.addEventListener("close", onClose);
  });
}

async function authenticateSocket(ws: WebSocket, token = "handshake-ok"): Promise<void> {
  const hello = JSON.parse(await waitForMessage(ws)) as ServerFrame;
  expect(hello.type).toBe("hello");
  expect(typeof hello.nonce).toBe("string");
  ws.send(JSON.stringify({ type: "auth", token }));
  const ready = JSON.parse(await waitForMessage(ws)) as ServerFrame;
  expect(ready.type).toBe("ready");
}

describe("Hibernating Durable Object WebSocket /link relay (CFG-8) in workerd", () => {
  it("handles happy-path handshake, ping/pong auto-response, and multi-chunk streaming relay", async () => {
    const name = "cfg8-happy";
    const reset = await SELF.fetch(`https://example.test/link-do/reset-budget?name=${name}`, {
      method: "POST",
    });
    expect(reset.status).toBe(200);
    await reset.text();

    const ws = await openLinkSocket(`https://example.test/link-do/link?name=${name}`);
    try {
      await authenticateSocket(ws);

      // Zero-cost ping/pong keepalive registered via setWebSocketAutoResponse.
      const pongPromise = waitForMessage(ws);
      ws.send("ping");
      expect(await pongPromise).toBe("pong");

      const reqFramePromise = waitForMessage(ws);
      const httpPromise = SELF.fetch(`https://example.test/link-do/mcp?name=${name}`, {
        method: "POST",
        headers: {
          Authorization: "Bearer test-ok-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });

      const reqFrame = JSON.parse(await reqFramePromise) as ServerFrame;
      expect(reqFrame.type).toBe("request");
      expect(reqFrame.method).toBe("POST");
      ws.send(
        JSON.stringify({
          type: "head",
          id: reqFrame.id,
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      ws.send(JSON.stringify({ type: "chunk", id: reqFrame.id, data: '{"jsonrpc":"2.0",' }));
      ws.send(JSON.stringify({ type: "chunk", id: reqFrame.id, data: '"result":{"ok":true}}' }));
      ws.send(JSON.stringify({ type: "end", id: reqFrame.id }));

      const relayed = await httpPromise;
      expect(relayed.status).toBe(200);
      expect(relayed.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await relayed.json()).toEqual({ jsonrpc: "2.0", result: { ok: true } });
    } finally {
      ws.close(1000, "done");
    }
  });

  it("returns 503 when no remote client is connected and 401 with WWW-Authenticate on auth rejection", async () => {
    const name = "cfg8-auth-offline";
    const unauth = await SELF.fetch(`https://example.test/link-do/mcp?name=${name}`, {
      method: "POST",
      body: "{}",
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("WWW-Authenticate")).toBe('Bearer realm="link-test"');
    await unauth.text();

    const offline = await SELF.fetch(`https://example.test/link-do/mcp?name=${name}`, {
      method: "POST",
      headers: { Authorization: "Bearer test-ok-token" },
      body: "{}",
    });
    expect(offline.status).toBe(503);
    await offline.text();

    const badWs = await openLinkSocket(`https://example.test/link-do/link?name=${name}`);
    const hello = JSON.parse(await waitForMessage(badWs)) as ServerFrame;
    expect(hello.type).toBe("hello");
    const closePromise = waitForClose(badWs);
    badWs.send(JSON.stringify({ type: "auth", token: "wrong" }));
    const closeEvent = await closePromise;
    expect(closeEvent.code).toBe(4001);
  });

  it("enforces body-limit 413, per-IP flood cap 429, timeout 504, and CFG-7 DO budget 429", async () => {
    // 413 body limit (tiny-body mode caps at 64 bytes).
    const bodyName = "cfg8-body-413";
    const bodyWs = await openLinkSocket(`https://example.test/link-do/link?name=${bodyName}&mode=tiny-body`);
    try {
      await authenticateSocket(bodyWs);
      const tooBig = await SELF.fetch(`https://example.test/link-do/mcp?name=${bodyName}&mode=tiny-body`, {
        method: "POST",
        headers: { Authorization: "Bearer test-ok-token" },
        body: "x".repeat(80),
      });
      expect(tooBig.status).toBe(413);
      await tooBig.text();
    } finally {
      bodyWs.close(1000, "done");
    }

    // 429 per-IP flood cap (tight-rate mode caps at 2 requests/IP/window).
    const rateName = "cfg8-rate-429";
    for (let i = 0; i < 2; i += 1) {
      const r = await SELF.fetch(`https://example.test/link-do/mcp?name=${rateName}&mode=tight-rate`, {
        method: "POST",
        headers: { Authorization: "Bearer test-ok-token", "CF-Connecting-IP": "198.51.100.1" },
        body: "{}",
      });
      expect(r.status).toBe(503);
      await r.text();
    }
    const flooded = await SELF.fetch(`https://example.test/link-do/mcp?name=${rateName}&mode=tight-rate`, {
      method: "POST",
      headers: { Authorization: "Bearer test-ok-token", "CF-Connecting-IP": "198.51.100.1" },
      body: "{}",
    });
    expect(flooded.status).toBe(429);
    expect(Number(flooded.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    await flooded.text();

    // 504 timeout (short-timeout mode sets waitTimeoutMs = 80).
    const timeoutName = "cfg8-timeout-504";
    const timeoutWs = await openLinkSocket(
      `https://example.test/link-do/link?name=${timeoutName}&mode=short-timeout`,
    );
    try {
      await authenticateSocket(timeoutWs);
      const timedOut = await SELF.fetch(
        `https://example.test/link-do/mcp?name=${timeoutName}&mode=short-timeout`,
        {
          method: "POST",
          headers: { Authorization: "Bearer test-ok-token" },
          body: "{}",
        },
      );
      expect(timedOut.status).toBe(504);
      await timedOut.text();
    } finally {
      timeoutWs.close(1000, "done");
    }

    // CFG-7 DO free-tier daily budget cap 429 (tight-budget mode caps requestsPerDay = 2).
    const budgetName = "cfg8-budget-429";
    const reset = await SELF.fetch(
      `https://example.test/link-do/reset-budget?name=${budgetName}&mode=tight-budget`,
      { method: "POST" },
    );
    await reset.text();
    for (let i = 0; i < 2; i += 1) {
      const r = await SELF.fetch(
        `https://example.test/link-do/mcp?name=${budgetName}&mode=tight-budget`,
        {
          method: "POST",
          headers: {
            Authorization: "Bearer test-ok-token",
            "CF-Connecting-IP": `198.51.100.${i + 10}`,
          },
          body: "{}",
        },
      );
      expect(r.status).toBe(503);
      await r.text();
    }
    const capped = await SELF.fetch(
      `https://example.test/link-do/mcp?name=${budgetName}&mode=tight-budget`,
      {
        method: "POST",
        headers: { Authorization: "Bearer test-ok-token", "CF-Connecting-IP": "198.51.100.99" },
        body: "{}",
      },
    );
    expect(capped.status).toBe(429);
    expect(Number(capped.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    await capped.text();
  });
});
