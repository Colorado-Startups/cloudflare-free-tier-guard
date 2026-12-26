// SPDX-License-Identifier: Apache-2.0

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  BudgetExhaustedError,
  ModelRefusedError,
  SPEND_COUNTERS_MIGRATION_SQL,
  createBudgetExceededResponse,
  createMeteredWorkersAiBinding,
  createWorkersAiClient,
  getD1BudgetUsed,
  reserveD1Budget,
  reserveD1BudgetAll,
} from "../../packages/index.ts";

interface TestBindings {
  DB: D1Database;
}

async function resetTable(db: D1Database): Promise<void> {
  await db.exec(SPEND_COUNTERS_MIGRATION_SQL);
  await db.exec("DELETE FROM spend_counters;");
}

describe("atomic D1 Workers AI Neuron caps & zero-retry client (CFG-2)", () => {
  it("prevents concurrent overshoot with single-statement D1 reservations", async () => {
    const db = (env as unknown as TestBindings).DB;
    await resetTable(db);

    const attempts = await Promise.all(
      Array.from({ length: 10 }, () =>
        reserveD1Budget(db, {
          meter: "neurons",
          period: "2026-12-26",
          amount: 2_000,
          limit: 9_000,
        }),
      ),
    );
    const succeeded = attempts.filter(Boolean).length;
    const failed = attempts.length - succeeded;
    expect(succeeded).toBe(4);
    expect(failed).toBe(6);
    expect(await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" })).toBe(8_000);
  });

  it("reserves multiple meters atomically or leaves all untouched", async () => {
    const db = (env as unknown as TestBindings).DB;
    await resetTable(db);

    const ok = await reserveD1BudgetAll(db, [
      { meter: "neurons", period: "2026-12-26", amount: 500, limit: 9_000 },
      { meter: "model_calls", period: "2026-12", amount: 1, limit: 10 },
    ]);
    expect(ok).toBe(true);

    const fail = await reserveD1BudgetAll(db, [
      { meter: "neurons", period: "2026-12-26", amount: 500, limit: 9_000 },
      { meter: "model_calls", period: "2026-12", amount: 10, limit: 10 },
    ]);
    expect(fail).toBe(false);

    // Neither meter advanced on the failed batch.
    expect(await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" })).toBe(500);
    expect(await getD1BudgetUsed(db, { meter: "model_calls", period: "2026-12" })).toBe(1);
  });

  it("meters JSON, SSE completion, SSE cancel, unbilled release, and ambiguous 500 hold", async () => {
    const db = (env as unknown as TestBindings).DB;
    await resetTable(db);
    const now = () => new Date("2026-12-26T12:00:00Z");
    const encoder = new TextEncoder();

    // 1. JSON usage settlement
    const jsonBinding = createMeteredWorkersAiBinding(
      {
        async run() {
          return { response: "ok", usage: { neurons: 25 } };
        },
      },
      db,
      { dailyNeuronCap: 9_000, now },
    );
    await jsonBinding.run("@cf/openai/gpt-oss-20b", {
      messages: [{ role: "user", content: "hello" }],
      max_tokens: 1_000,
    });
    expect(await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" })).toBe(25);

    // 2. SSE usage settlement
    const sseBinding = createMeteredWorkersAiBinding(
      {
        async run() {
          return new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode('data: {"content":"hi"}\n\n'));
              controller.enqueue(encoder.encode('data: {"usage":{"neurons":15}}\n\n'));
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            },
          });
        },
      },
      db,
      { dailyNeuronCap: 9_000, now },
    );
    const stream = (await sseBinding.run("@cf/openai/gpt-oss-20b", {
      messages: [{ role: "user", content: "stream" }],
      max_tokens: 1_000,
    })) as ReadableStream<Uint8Array>;
    const reader = stream.getReader();
    while (!(await reader.read()).done) {
      // drain
    }
    expect(await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" })).toBe(40);

    // 3. Unbilled refusal (429 / 3036) releases hold back to 40
    const refusedBinding = createMeteredWorkersAiBinding(
      {
        async run() {
          throw new Error("3036 rate limit exceeded");
        },
      },
      db,
      { dailyNeuronCap: 9_000, now },
    );
    await expect(
      refusedBinding.run("@cf/openai/gpt-oss-20b", {
        messages: [{ role: "user", content: "retry" }],
        max_tokens: 1_000,
      }),
    ).rejects.toThrow("3036");
    expect(await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" })).toBe(40);

    // 3b. Cancelled SSE stream settles once to abandonedNeurons (no double-refund)
    const cancelBinding = createMeteredWorkersAiBinding(
      {
        async run() {
          return new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode('data: {"content":"partial"}\n\n'));
            },
          });
        },
      },
      db,
      { dailyNeuronCap: 9_000, now },
    );
    const cancelStream = (await cancelBinding.run("@cf/openai/gpt-oss-20b", {
      messages: [{ role: "user", content: "cancel-me" }],
      max_tokens: 2_000,
    })) as ReadableStream<Uint8Array>;
    const cancelReader = cancelStream.getReader();
    await cancelReader.read();
    await cancelReader.cancel("client closed");
    const afterCancel = await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" });
    expect(afterCancel).toBeGreaterThan(40);

    // 4. Ambiguous 500 (including misleading "400 ms") keeps worst-case hold
    const errBinding = createMeteredWorkersAiBinding(
      {
        async run() {
          throw new Error("500 internal error after 400 ms");
        },
      },
      db,
      { dailyNeuronCap: 9_000, now },
    );
    await expect(
      errBinding.run("@cf/openai/gpt-oss-20b", {
        messages: [{ role: "user", content: "oops" }],
        max_tokens: 1_000,
      }),
    ).rejects.toThrow("500");
    expect(await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" })).toBeGreaterThan(afterCancel);

    // 5. Blocks non-@cf/, PRC models, and gateway options
    await expect(jsonBinding.run("openai/gpt-5", {})).rejects.toThrow(ModelRefusedError);
    await expect(jsonBinding.run("@cf/qwen/qwen3-30b-a3b-fp8", {})).rejects.toThrow(ModelRefusedError);
    await expect(
      jsonBinding.run("@cf/openai/gpt-oss-20b", {}, { gateway: { id: "log-prompts" } }),
    ).rejects.toThrow(ModelRefusedError);

    // 6. Exhausted cap throws BudgetExhaustedError with Retry-After to 00:00 UTC
    const tinyBinding = createMeteredWorkersAiBinding(
      { async run() { return { response: "never" }; } },
      db,
      { dailyNeuronCap: 10, now },
    );
    try {
      await tinyBinding.run("@cf/openai/gpt-oss-20b", {
        messages: [{ role: "user", content: "blocked" }],
        max_tokens: 100,
      });
      expect.unreachable("should have thrown BudgetExhaustedError");
    } catch (err) {
      expect(err).toBeInstanceOf(BudgetExhaustedError);
      const ex = err as BudgetExhaustedError;
      expect(ex.retryAfterSeconds).toBe(43_200);
      const res = createBudgetExceededResponse(ex.meter, { retryAfterSeconds: ex.retryAfterSeconds });
      expect(res.status).toBe(429);
      expect(res.headers.get("Retry-After")).toBe("43200");
    }
  });

  it("enforces zero retries in createWorkersAiClient when D1 budget is exhausted", async () => {
    const db = (env as unknown as TestBindings).DB;
    await resetTable(db);
    let calls = 0;

    const client = createWorkersAiClient(
      {
        async run() {
          calls += 1;
          return { response: "ok", usage: { neurons: 50 } };
        },
      },
      {
        budget: {
          db,
          dailyNeuronCap: 10,
          now: () => new Date("2026-12-26T12:00:00Z"),
        },
      },
    );

    const res = await client.runText({ prompt: "hello", maxTokens: 500 });
    expect(calls).toBe(0);
    expect(res.ok).toBe(false);
    expect(res.rateLimited).toBe(true);
    if (!res.ok) {
      expect(res.reason).toBe("daily_neuron_limit");
    }
  });

  it("blocks token-dense UTF-8 and token-ID arrays before ai.run() and refuses unbounded payloads (#9)", async () => {
    const db = (env as unknown as TestBindings).DB;
    await resetTable(db);
    const now = () => new Date("2026-12-26T12:00:00Z");
    let calls = 0;

    const binding = createMeteredWorkersAiBinding(
      {
        async run() {
          calls += 1;
          return { data: [[0.1]], usage: { neurons: 2 } };
        },
      },
      db,
      { dailyNeuronCap: 60, now },
    );

    // Multi-byte UTF-8 prompt: UTF-8 byte length pushes worst-case hold past dailyNeuronCap.
    const utf8Prompt = "🚀".repeat(500);
    await expect(
      binding.run("@cf/meta/llama-guard-3-8b", {
        messages: [{ role: "user", content: utf8Prompt }],
        max_tokens: 1,
      }),
    ).rejects.toThrow(BudgetExhaustedError);
    expect(calls).toBe(0);
    expect(await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" })).toBe(0);

    // Large numeric token-ID array on EmbeddingGemma: 100k token IDs => 108 Neurons > 60 cap.
    const largeTokenIds = Array.from({ length: 100_000 }, (_, i) => i);
    await expect(
      binding.run("@cf/google/embeddinggemma-2", { text: largeTokenIds }),
    ).rejects.toThrow(BudgetExhaustedError);
    expect(calls).toBe(0);
    expect(await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" })).toBe(0);

    // Allowed small token-ID array succeeds and settles to actual billed neurons.
    await binding.run("@cf/google/embeddinggemma-2", { text: [1, 2, 3, 4] });
    expect(calls).toBe(1);
    expect(await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" })).toBe(2);

    // Unbounded payloads and non-token models fail closed with ModelRefusedError.
    await expect(binding.run("@cf/openai/gpt-oss-20b", {})).rejects.toThrow(ModelRefusedError);
    await expect(
      binding.run("@cf/openai/gpt-oss-20b", {
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }],
      }),
    ).rejects.toThrow(ModelRefusedError);
    await expect(
      binding.run("@cf/black-forest-labs/flux-2-klein-4b", { prompt: "cat" }),
    ).rejects.toThrow(ModelRefusedError);
    await expect(
      binding.run("@cf/openai/whisper-large-v3-turbo", { audio: "AAAA" }),
    ).rejects.toThrow(ModelRefusedError);
    expect(calls).toBe(1);
    expect(await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" })).toBe(2);
  });
});
