// SPDX-License-Identifier: Apache-2.0

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  BudgetExhaustedError,
  MAX_D1_BUDGET_RESERVATION_METERS,
  ModelRefusedError,
  SPEND_COUNTERS_MIGRATION_SQL,
  abandonedNeurons,
  createBudgetExceededResponse,
  createMeteredWorkersAiBinding,
  createWorkersAiClient,
  getD1BudgetUsed,
  reserveD1Budget,
  reserveD1BudgetAll,
  usageNeurons,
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

    // Large numeric token-ID array on EmbeddingGemma: 400k token IDs => 62 Neurons > 60 cap at 154/1M.
    const largeTokenIds = Array.from({ length: 400_000 }, (_, i) => i);
    await expect(
      binding.run("@cf/google/embeddinggemma-2", { text: largeTokenIds }),
    ).rejects.toThrow(BudgetExhaustedError);
    expect(calls).toBe(0);
    expect(await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" })).toBe(0);

    // Allowed small token-ID array succeeds and settles to actual billed neurons.
    await binding.run("@cf/google/embeddinggemma-2", { text: [1, 2, 3, 4] });
    expect(calls).toBe(1);
    expect(await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" })).toBe(2);

    // Unbounded payloads and invalid image/speech inputs fail closed with ModelRefusedError.
    await expect(binding.run("@cf/openai/gpt-oss-20b", {})).rejects.toThrow(ModelRefusedError);
    await expect(
      binding.run("@cf/openai/gpt-oss-20b", {
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }],
      }),
    ).rejects.toThrow(ModelRefusedError);
    await expect(
      binding.run("@cf/black-forest-labs/flux-2-klein-4b", { prompt: "cat", image: "AAAA" }),
    ).rejects.toThrow(ModelRefusedError);
    await expect(
      binding.run("@cf/openai/whisper-large-v3-turbo", { audio: "bad!" }),
    ).rejects.toThrow(ModelRefusedError);
    expect(calls).toBe(1);
    expect(await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" })).toBe(2);
  });

  it("meters multiple generateImage (including stream return) and transcribe calls inside 9,000 cap (#13)", async () => {
    const db = (env as unknown as TestBindings).DB;
    await resetTable(db);
    const now = () => new Date("2026-12-26T12:00:00Z");

    let imageCall = 0;
    const client = createWorkersAiClient(
      {
        async run(model) {
          if (model === "@cf/black-forest-labs/flux-2-klein-4b") {
            imageCall += 1;
            if (imageCall === 2) {
              return new ReadableStream({
                start(controller) {
                  controller.enqueue(new Uint8Array([1, 2, 3, 4]));
                  controller.close();
                },
              });
            }
            return new Uint8Array([1, 2, 3, 4]);
          }
          return { text: "hello world", transcription_info: { duration: 30 } };
        },
      },
      { budget: { db, dailyNeuronCap: 9_000, now } },
    );

    // 512x512 -> 105 Neurons; 1024x1024 binary stream -> 110 Neurons.
    const img1 = await client.generateImage({ prompt: "mountain", width: 512, height: 512 });
    const img2 = await client.generateImage({ prompt: "lake", width: 1024, height: 1024 });
    expect(img1.ok).toBe(true);
    expect(img2.ok).toBe(true);
    if (img2.ok && img2.image instanceof ReadableStream) {
      const reader = img2.image.getReader();
      while (!(await reader.read()).done) {
        // drain binary image stream without SSE settlement errors
      }
    }
    expect(await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" })).toBe(215);

    // Two whisper calls: each 60,000-byte hold (47 Neurons), settles to 30s (24 Neurons).
    const tr1 = await client.transcribe({ audio: new Uint8Array(60_000) });
    const tr2 = await client.transcribe({ audio: new Uint8Array(60_000) });
    expect(tr1.ok).toBe(true);
    expect(tr2.ok).toBe(true);
    expect(await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" })).toBe(263);
  });

  it("releases hold on 5016, 3042, 3006 and keeps hold on 5xx, timeout, and abort (#15)", async () => {
    const db = (env as unknown as TestBindings).DB;
    await resetTable(db);
    const now = () => new Date("2026-12-26T12:00:00Z");
    const payload = { messages: [{ role: "user", content: "hi" }], max_tokens: 100 };

    for (const msg of ["5016: agreement required", "3042: invalid model", "3006: request too large"]) {
      const binding = createMeteredWorkersAiBinding(
        { async run() { throw new Error(msg); } },
        db,
        { dailyNeuronCap: 9_000, now },
      );
      await expect(binding.run("@cf/openai/gpt-oss-20b", payload)).rejects.toThrow(msg);
      expect(await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" })).toBe(0);
    }

    const keepCases = [
      new Error("500 internal error"),
      Object.assign(new Error("timed out"), { name: "TimeoutError" }),
      Object.assign(new Error("aborted"), { name: "AbortError" }),
    ];
    let prev = 0;
    for (const err of keepCases) {
      const binding = createMeteredWorkersAiBinding(
        { async run() { throw err; } },
        db,
        { dailyNeuronCap: 9_000, now },
      );
      await expect(binding.run("@cf/openai/gpt-oss-20b", payload)).rejects.toThrow();
      const used = await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" });
      expect(used).toBeGreaterThan(prev);
      prev = used;
    }
  });

  it("does not leak hold when aborted pre-call or mid-reservation, but keeps hold post-dispatch (#16)", async () => {
    const db = (env as unknown as TestBindings).DB;
    await resetTable(db);
    const now = () => new Date("2026-12-26T12:00:00Z");
    const payload = { messages: [{ role: "user", content: "hello" }], max_tokens: 100 };
    let aiCalls = 0;

    // 1. Pre-call abort: D1 untouched, ai.run not called.
    const preAbort = new AbortController();
    preAbort.abort(new Error("caller gone"));
    const baseBinding = createMeteredWorkersAiBinding(
      { async run() { aiCalls += 1; return { response: "ok" }; } },
      db,
      { dailyNeuronCap: 9_000, now },
    );
    await expect(baseBinding.run("@cf/openai/gpt-oss-20b", payload, { signal: preAbort.signal })).rejects.toThrow("caller gone");
    expect(aiCalls).toBe(0);
    expect(await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" })).toBe(0);

    // 2. Abort during D1 reservation: reservation released to 0, ai.run not called.
    const midAbort = new AbortController();
    const abortingDb = {
      prepare(query: string) {
        const stmt = db.prepare(query);
        return {
          bind(...values: unknown[]) {
            const bound = stmt.bind(...values);
            return {
              bind: (...next: unknown[]) => bound.bind(...next),
              async first<T = unknown>(colName?: string): Promise<T | null> {
                const row = await bound.first<T>(colName as string);
                if (query.includes("INSERT INTO spend_counters")) {
                  midAbort.abort(new Error("aborted during reserve"));
                }
                return row;
              },
              run: () => bound.run(),
            };
          },
          first: <T = unknown>(colName?: string) => stmt.first<T>(colName as string),
          run: () => stmt.run(),
        };
      },
      batch: db.batch.bind(db),
    };
    const midBinding = createMeteredWorkersAiBinding(
      { async run() { aiCalls += 1; return { response: "ok" }; } },
      abortingDb as unknown as D1Database,
      { dailyNeuronCap: 9_000, now },
    );
    await expect(midBinding.run("@cf/openai/gpt-oss-20b", payload, { signal: midAbort.signal })).rejects.toThrow("aborted during reserve");
    expect(aiCalls).toBe(0);
    expect(await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" })).toBe(0);

    // 3. Abort after dispatch inside ai.run: conservative hold stays intact.
    const postAbort = new AbortController();
    const postBinding = createMeteredWorkersAiBinding(
      {
        async run() {
          aiCalls += 1;
          postAbort.abort();
          throw Object.assign(new Error("aborted mid-inference"), { name: "AbortError" });
        },
      },
      db,
      { dailyNeuronCap: 9_000, now },
    );
    await expect(postBinding.run("@cf/openai/gpt-oss-20b", payload, { signal: postAbort.signal })).rejects.toThrow();
    expect(aiCalls).toBe(1);
    expect(await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" })).toBeGreaterThan(0);
  });

  it("reserves 15+ meters atomically without leaking zero-valued rows on rejection (#19)", async () => {
    const db = (env as unknown as TestBindings).DB;
    await resetTable(db);

    const fifteen = Array.from({ length: 15 }, (_, i) => ({
      meter: `meter_${i}`,
      period: "2026-12-26",
      amount: i + 1,
      limit: 100,
    }));
    expect(await reserveD1BudgetAll(db, fifteen)).toBe(true);
    for (const item of fifteen) {
      expect(await getD1BudgetUsed(db, { meter: item.meter, period: item.period })).toBe(item.amount);
    }

    // Rejected batch containing a previously missing counter leaves zero newly inserted rows.
    const rejected = await reserveD1BudgetAll(db, [
      { meter: "never_existed_meter", period: "2026-12-26", amount: 5, limit: 100 },
      { meter: "meter_0", period: "2026-12-26", amount: 100, limit: 100 },
    ]);
    expect(rejected).toBe(false);
    const leaked = await db
      .prepare("SELECT COUNT(*) AS n FROM spend_counters WHERE meter = ?1")
      .bind("never_existed_meter")
      .first<{ n: number }>();
    expect(leaked?.n).toBe(0);
    expect(await getD1BudgetUsed(db, { meter: "meter_0", period: "2026-12-26" })).toBe(1);

    // Exceeding MAX_D1_BUDGET_RESERVATION_METERS fails closed with zero rows inserted.
    const tooMany = Array.from({ length: MAX_D1_BUDGET_RESERVATION_METERS + 1 }, (_, i) => ({
      meter: `overflow_${i}`,
      period: "2026-12-26",
      amount: 1,
      limit: 10,
    }));
    expect(await reserveD1BudgetAll(db, tooMany)).toBe(false);
    const overflowCount = await db
      .prepare("SELECT COUNT(*) AS n FROM spend_counters WHERE meter LIKE 'overflow_%'")
      .first<{ n: number }>();
    expect(overflowCount?.n).toBe(0);
  });

  it("forwards gateway and signal when allowGateway is true and rejects by default (#20)", async () => {
    const db = (env as unknown as TestBindings).DB;
    await resetTable(db);
    const now = () => new Date("2026-12-26T12:00:00Z");
    const controller = new AbortController();
    const gateway = { id: "primary-gw", cacheTtl: 60 };
    let seenOptions: unknown;
    let calls = 0;

    const defaultBinding = createMeteredWorkersAiBinding(
      { async run(_m, _i, opts) { calls += 1; seenOptions = opts; return { response: "ok", usage: { neurons: 7 } }; } },
      db,
      { dailyNeuronCap: 9_000, now },
    );
    await expect(
      defaultBinding.run("@cf/openai/gpt-oss-20b", { messages: [{ role: "user", content: "hi" }] }, { gateway, signal: controller.signal }),
    ).rejects.toThrow(ModelRefusedError);
    expect(calls).toBe(0);
    expect(await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" })).toBe(0);

    const gwBinding = createMeteredWorkersAiBinding(
      { async run(_m, _i, opts) { calls += 1; seenOptions = opts; return { response: "ok", usage: { neurons: 7 } }; } },
      db,
      { dailyNeuronCap: 9_000, now, allowGateway: true },
    );
    await gwBinding.run(
      "@cf/openai/gpt-oss-20b",
      { messages: [{ role: "user", content: "hi" }] },
      { gateway, signal: controller.signal },
    );
    expect(calls).toBe(1);
    expect(seenOptions).toEqual({ gateway, signal: controller.signal });
    expect(await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" })).toBe(7);
  });

  it("accounts native response SSE chunks on cancel and settles frames containing literal [DONE] (#21)", async () => {
    const db = (env as unknown as TestBindings).DB;
    await resetTable(db);
    const now = () => new Date("2026-12-26T12:00:00Z");
    const encoder = new TextEncoder();
    const model = "@cf/openai/gpt-oss-20b";
    const chunkText = "A".repeat(400);
    const payload = { messages: [{ role: "user", content: "stream" }], max_tokens: 2_000 };

    const nativeBinding = createMeteredWorkersAiBinding(
      {
        async run() {
          return new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(`data: {"response":"${chunkText}"}\n\n`));
            },
          });
        },
      },
      db,
      { dailyNeuronCap: 9_000, now },
    );
    const stream = (await nativeBinding.run(model, payload)) as ReadableStream<Uint8Array>;
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel("client closed");
    const expectedAbandoned = abandonedNeurons(model, payload, { frames: 1, chars: chunkText.length });
    const usedAfterCancel = await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" });
    expect(usedAfterCancel).toBe(expectedAbandoned);
    expect(usedAfterCancel).toBeGreaterThan(abandonedNeurons(model, payload, { frames: 1, chars: 0 }));

    await resetTable(db);
    const doneBinding = createMeteredWorkersAiBinding(
      {
        async run() {
          return new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode('data: {"response":"status [DONE] ok","usage":{"neurons":19}}\n\n'));
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            },
          });
        },
      },
      db,
      { dailyNeuronCap: 9_000, now },
    );
    const doneStream = (await doneBinding.run(model, payload)) as ReadableStream<Uint8Array>;
    const dReader = doneStream.getReader();
    while (!(await dReader.read()).done) {
      // drain
    }
    expect(await getD1BudgetUsed(db, { meter: "neurons", period: "2026-12-26" })).toBe(
      usageNeurons(model, { neurons: 19 }),
    );
  });
});
