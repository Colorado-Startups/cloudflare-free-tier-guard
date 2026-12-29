// SPDX-License-Identifier: Apache-2.0

import {
  CLOUDFLARE_FREE_TIER_LIMITS,
  checkWorkerdRuntimeCompatibility,
  createBudgetExceededResponse,
  evaluateFreeTierCap,
} from "../../packages/core/index.ts";
import {
  ensureDurableObjectSpendCountersTable,
  getDurableObjectSqlUsage,
  reserveDurableObjectSqlBudget,
  type DurableObjectSqlReservationInput,
} from "../../packages/durable-objects/index.ts";
import {
  createHibernatingLinkRelay,
  type HibernatingLinkRelayInstance,
  type LinkWebSocketLike,
} from "../../packages/link/index.ts";

export interface GuardTestEnv {
  DB: D1Database;
  BACKUP_BUCKET: R2Bucket;
  GUARD_DO: DurableObjectNamespace;
  LINK_DO: DurableObjectNamespace;
}

export class GuardTestDurableObject {
  constructor(private readonly ctx: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/usage") {
      const nowParam = url.searchParams.get("now");
      const usage = getDurableObjectSqlUsage(
        this.ctx.storage,
        nowParam ? new Date(nowParam) : undefined,
      );
      return Response.json(usage);
    }
    if (url.pathname === "/reserve" && request.method === "POST") {
      const body = (await request.json()) as Omit<DurableObjectSqlReservationInput, "now"> & {
        now?: string;
      };
      const input: DurableObjectSqlReservationInput = {
        ...body,
        now: body.now ? new Date(body.now) : undefined,
      };
      const result = reserveDurableObjectSqlBudget(this.ctx.storage, input);
      return Response.json(result, { status: result.status });
    }
    if (url.pathname === "/reset" && request.method === "POST") {
      ensureDurableObjectSpendCountersTable(this.ctx.storage);
      this.ctx.storage.sql.exec("DELETE FROM spend_counters");
      return Response.json({ ok: true });
    }
    return new Response("Not Found", { status: 404 });
  }
}

export class LinkRelayTestDurableObject {
  private readonly relays = new Map<string, HibernatingLinkRelayInstance>();

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: GuardTestEnv,
  ) {}

  private getRelay(mode: string): HibernatingLinkRelayInstance {
    const existing = this.relays.get(mode);
    if (existing) return existing;

    const maxBodyBytes = mode === "tiny-body" ? 64 : 512 * 1024;
    const waitTimeoutMs = mode === "short-timeout" ? 80 : 15_000;
    const perIpMaxRequests = mode === "tight-rate" ? 2 : 120;
    const requestsPerDay = mode === "tight-budget" ? 2 : 90_000;

    const relay = createHibernatingLinkRelay(
      this.ctx as unknown as {
        acceptWebSocket(ws: LinkWebSocketLike): void;
        getWebSockets(): LinkWebSocketLike[];
        setWebSocketAutoResponse?(pair: unknown): void;
      },
      this.env,
      {
        linkPath: "/link",
        mcpPath: "/mcp",
        limits: {
          maxBodyBytes,
          waitTimeoutMs,
          perIpMaxRequests,
        },
        authorizeRequest: (req) => {
          const auth = req.headers.get("authorization");
          if (auth === "Bearer test-ok-token") return true;
          return {
            ok: false,
            status: 401,
            error: "Missing or invalid bearer token",
            headers: { "WWW-Authenticate": 'Bearer realm="link-test"' },
          };
        },
        verifyLinkHandshake: ({ frame }) => frame.token === "handshake-ok",
        budgetGuard: {
          storage: this.ctx.storage,
          perObjectStorageBytesCap: 45_000_000,
          caps: { requestsPerDay, sqlRowsWrittenPerDay: 90_000 },
        },
      },
    );
    this.relays.set(mode, relay);
    return relay;
  }

  private currentMode = "default";

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const mode = url.searchParams.get("mode") ?? this.currentMode;
    this.currentMode = mode;
    if (url.pathname === "/reset-budget" && request.method === "POST") {
      ensureDurableObjectSpendCountersTable(this.ctx.storage);
      this.ctx.storage.sql.exec("DELETE FROM spend_counters");
      this.relays.clear();
      return Response.json({ ok: true });
    }
    return this.getRelay(mode).fetch(request);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.getRelay(this.currentMode).webSocketMessage(
      ws as unknown as LinkWebSocketLike,
      message,
    );
  }

  webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): void {
    this.getRelay(this.currentMode).webSocketClose(
      ws as unknown as LinkWebSocketLike,
      code,
      reason,
      wasClean,
    );
  }

  webSocketError(ws: WebSocket, error: unknown): void {
    this.getRelay(this.currentMode).webSocketError(
      ws as unknown as LinkWebSocketLike,
      error,
    );
  }
}

export default {
  async fetch(request: Request, env: GuardTestEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({
        ok: true,
        runtime: checkWorkerdRuntimeCompatibility(),
        hasDb: Boolean(env.DB),
        hasBucket: Boolean(env.BACKUP_BUCKET),
        neuronsPerDay: CLOUDFLARE_FREE_TIER_LIMITS.workersAi.neuronsPerDay,
      });
    }
    if (url.pathname === "/check") {
      const used = Number(url.searchParams.get("used") ?? "0");
      const requested = Number(url.searchParams.get("requested") ?? "0");
      const result = evaluateFreeTierCap({
        used,
        requested,
        cap: CLOUDFLARE_FREE_TIER_LIMITS.workersAi.neuronsPerDay,
      });
      if (!result.allowed) {
        return createBudgetExceededResponse("workers_ai_neurons", {
          retryAfterSeconds: 60,
        });
      }
      return Response.json(result);
    }
    if (url.pathname.startsWith("/do/")) {
      const name = url.searchParams.get("name") ?? "default";
      const stub = env.GUARD_DO.get(env.GUARD_DO.idFromName(name));
      const targetUrl = new URL(request.url);
      targetUrl.pathname = url.pathname.slice(3);
      return stub.fetch(new Request(targetUrl.toString(), request));
    }
    if (url.pathname.startsWith("/link-do/")) {
      const name = url.searchParams.get("name") ?? "default";
      const stub = env.LINK_DO.get(env.LINK_DO.idFromName(name));
      const targetUrl = new URL(request.url);
      targetUrl.pathname = url.pathname.slice(8);
      return stub.fetch(new Request(targetUrl.toString(), request));
    }
    return new Response("Not Found", { status: 404 });
  },
};
