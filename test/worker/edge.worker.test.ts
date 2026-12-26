// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import {
  AGENT_CARD_PATH,
  HibernatingLinkRelay,
  createAgentCardHandler,
  createMcpWorkerHandler,
  createServerCardHandler,
  signLinkNonce,
  verifyLinkNonce,
} from "../../packages/edge/index.ts";

describe("edge MCP, A2A, server card, and /link helpers in workerd", () => {
  it("serves /mcp, server-card, and agent-card.json with security headers", async () => {
    const mcp = createMcpWorkerHandler({
      server: { name: "edge-test", version: "1.0.0" },
      publicDiscovery: true,
      tools: [
        {
          name: "status",
          description: "Read status",
          inputSchema: { type: "object", additionalProperties: false },
          annotations: { title: "Read Status", readOnlyHint: true },
          handler: () => ({ healthy: true }),
        },
      ],
    });
    const serverCard = createServerCardHandler({
      default: {
        name: "example/edge-test",
        title: "Edge Test",
        description: "Test MCP",
        version: "1.0.0",
        remoteUrl: "https://edge.example.org/mcp",
      },
    });
    const agentCard = createAgentCardHandler({
      slug: "edge-test",
      name: "Edge Test",
      role: "Assistant",
      description: "Test agent",
      mcpUrl: "https://edge.example.org/mcp",
    });

    const initRes = await mcp(
      new Request("https://edge.example.org/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }),
      }),
    );
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get("mcp-protocol-version")).toBe("2025-11-25");
    expect(initRes.headers.get("x-content-type-options")).toBe("nosniff");

    const scRes = await serverCard(new Request("https://edge.example.org/mcp/server-card"));
    expect(scRes?.status).toBe(200);
    expect(scRes?.headers.get("etag")).toBeTruthy();

    const acRes = await agentCard(new Request(`https://edge.example.org${AGENT_CARD_PATH}`));
    expect(acRes?.status).toBe(200);
    expect(((await acRes?.json()) as { schemaVersion: string }).schemaVersion).toBe("a2a/1.0");
  });

  it("refuses self-origin OAuth protected resource metadata without authorizationServer endpoints", async () => {
    const mcp = createMcpWorkerHandler({
      server: { name: "self-oauth", version: "1.0.0" },
      auth: {
        mode: "oauth",
        authorizationServers: ["https://edge.example.org"],
        verifyToken: () => true,
      },
    });
    const prm = await mcp(new Request("https://edge.example.org/.well-known/oauth-protected-resource"));
    expect(prm.status).toBe(404);
  });

  it("signs and verifies /link relay nonces using Web Crypto HMAC-SHA256", async () => {
    const secret = "workerd-relay-secret-value-12345";
    const mac = await signLinkNonce(secret, "nonce-abc");
    expect(await verifyLinkNonce(secret, "nonce-abc", mac)).toBe(true);
    expect(await verifyLinkNonce(secret, "nonce-def", mac)).toBe(false);
    expect(typeof HibernatingLinkRelay).toBe("function");
  });
});
