// SPDX-License-Identifier: Apache-2.0

import {
  CLOUDFLARE_FREE_TIER_LIMITS,
  checkWorkerdRuntimeCompatibility,
  createBudgetExceededResponse,
  evaluateFreeTierCap,
} from "../../packages/core/index.ts";

export interface GuardTestEnv {
  DB: D1Database;
  BACKUP_BUCKET: R2Bucket;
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
    return new Response("Not Found", { status: 404 });
  },
};
