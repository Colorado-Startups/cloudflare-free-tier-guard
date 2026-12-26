// SPDX-License-Identifier: Apache-2.0

import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  CLOUDFLARE_FREE_TIER_LIMITS,
  checkWorkerdRuntimeCompatibility,
} from "../../packages/core/index.ts";

interface TestBindings {
  DB: D1Database;
  BACKUP_BUCKET: R2Bucket;
}

describe("workerd runtime harness (CFG-1)", () => {
  it("exposes required Web Standard globals and test D1/R2 bindings", async () => {
    const bindings = env as unknown as TestBindings;
    expect(checkWorkerdRuntimeCompatibility()).toEqual({
      compatible: true,
      missingGlobals: [],
    });

    const res = await SELF.fetch("https://example.test/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      hasDb: boolean;
      hasBucket: boolean;
      neuronsPerDay: number;
    };
    expect(body.ok).toBe(true);
    expect(body.hasDb).toBe(true);
    expect(body.hasBucket).toBe(true);
    expect(body.neuronsPerDay).toBe(CLOUDFLARE_FREE_TIER_LIMITS.workersAi.neuronsPerDay);

    const row = await bindings.DB.prepare("SELECT 1 AS ok").first<{ ok: number }>();
    expect(row?.ok).toBe(1);

    await bindings.BACKUP_BUCKET.put("cfg-1-probe.txt", "ok");
    const obj = await bindings.BACKUP_BUCKET.get("cfg-1-probe.txt");
    expect(await obj?.text()).toBe("ok");
  });

  it("returns 200 within cap and hardened 429 above cap inside workerd", async () => {
    const okRes = await SELF.fetch("https://example.test/check?used=9950&requested=50");
    expect(okRes.status).toBe(200);

    const overRes = await SELF.fetch("https://example.test/check?used=9950&requested=51");
    expect(overRes.status).toBe(429);
    expect(overRes.headers.get("Cache-Control")).toBe("no-store");
    expect(overRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(overRes.headers.get("Retry-After")).toBe("60");
  });
});
