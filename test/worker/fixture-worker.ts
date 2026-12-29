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

export interface GuardTestEnv {
  DB: D1Database;
  BACKUP_BUCKET: R2Bucket;
  GUARD_DO: DurableObjectNamespace;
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
    return new Response("Not Found", { status: 404 });
  },
};
