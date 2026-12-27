// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_SAFE_DAILY_NEURON_CAP,
  IMAGE_MODEL_NEURON_RATES,
  MODEL_NEURON_RATES,
  ModelRefusedError,
  SPEECH_MODEL_NEURON_RATES,
  WORKERS_AI_FREE_NEURONS,
  WORKERS_AI_MODELS,
  WORKERS_AI_REGISTRY,
  abandonedNeurons,
  checkGrounding,
  createWorkersAiClient,
  estimateNeurons,
  forwardedWorkersAiOptions,
  getWorkersAiModel,
  isBlockingSafetyVerdict,
  isExcludedWorkersAiModelId,
  isRefusedUnbilledError,
  isWorkersAiQuotaError,
  measureInputTokens,
  neuronRateFor,
  neuronsForTokens,
  parseLlamaGuardVerdict,
  parseSafeCap,
  responseUsageNeurons,
  tapSseUsage,
  usageNeurons,
  utcDayPeriod,
  validateWorkersAiModelId,
  validateWorkersAiRegistry,
  worstCaseNeurons,
} from "../../dist/packages/workers-ai/index.js";

test("catalog validates 9 non-PRC models and rejects PRC prefixes/tokens", () => {
  const summary = validateWorkersAiRegistry();
  assert.equal(summary.modelCount, 9);
  assert.equal(summary.freeNeuronsPerDay, WORKERS_AI_FREE_NEURONS);
  assert.equal(WORKERS_AI_MODELS.length, 9);
  assert.ok(getWorkersAiModel("@cf/openai/gpt-oss-20b"));
  assert.equal(isExcludedWorkersAiModelId("@cf/qwen/qwen3-30b-a3b-fp8"), true);
  assert.equal(isExcludedWorkersAiModelId("@cf/deepseek-ai/deepseek-r1"), true);
  assert.equal(isExcludedWorkersAiModelId("@cf/baai/bge-m3"), true);
  assert.throws(() => validateWorkersAiModelId("@cf/qwen/qwen3-30b-a3b-fp8"), TypeError);
  assert.throws(() => validateWorkersAiModelId("@cf/unknown/model"), TypeError);
  assert.equal(WORKERS_AI_REGISTRY.freeTier.costUsd, 0);
});

test("neuron estimation, period helpers, and fail-closed cap parsing", () => {
  assert.equal(utcDayPeriod(new Date("2026-12-26T15:30:00Z")), "2026-12-26");
  assert.equal(parseSafeCap("8500", DEFAULT_SAFE_DAILY_NEURON_CAP), 8500);
  assert.equal(parseSafeCap("99999", DEFAULT_SAFE_DAILY_NEURON_CAP), DEFAULT_SAFE_DAILY_NEURON_CAP);
  assert.equal(parseSafeCap("-10"), 0);
  assert.equal(parseSafeCap("12.5"), 0);
  assert.equal(parseSafeCap(null), 0);

  const unlisted = neuronRateFor("@cf/unlisted/experimental");
  assert.equal(unlisted.inputPerMillion, 127_273);
  assert.equal(unlisted.outputPerMillion, 400_000);

  const est = estimateNeurons("@cf/openai/gpt-oss-20b", ["hello world"], 100);
  assert.ok(est >= 1);

  const hold = worstCaseNeurons("@cf/openai/gpt-oss-20b", {
    messages: [{ role: "user", content: "Summarize this" }],
    max_tokens: 200,
  });
  assert.ok(hold >= 1);
  assert.equal(usageNeurons("@cf/openai/gpt-oss-20b", { neurons: 12.2 }), 13);
  assert.ok((usageNeurons("@cf/openai/gpt-oss-20b", { prompt_tokens: 100, completion_tokens: 50 }) ?? 0) >= 1);
  assert.equal(usageNeurons("@cf/openai/gpt-oss-20b", null), null);

  const cancelled = abandonedNeurons(
    "@cf/openai/gpt-oss-20b",
    { messages: [{ role: "user", content: "Long answer" }], max_tokens: 4000 },
    { frames: 10, chars: 40 },
  );
  assert.ok(cancelled >= 1);
  assert.ok(cancelled <= worstCaseNeurons("@cf/openai/gpt-oss-20b", { messages: [{ role: "user", content: "Long answer" }], max_tokens: 4000 }));
});

test("createWorkersAiClient enforces zero retries and handles all tasks", async () => {
  // Quota error -> exactly 1 call, rateLimited: true
  let calls = 0;
  const quotaClient = createWorkersAiClient({
    async run() {
      calls += 1;
      throw Object.assign(new Error("daily free allocation of 10,000 neurons exceeded"), { code: 3036 });
    },
  });
  const quotaRes = await quotaClient.runText({ prompt: "hi" });
  assert.equal(calls, 1);
  assert.equal(quotaRes.ok, false);
  assert.equal(quotaRes.rateLimited, true);
  assert.equal(quotaRes.reason, "daily_neuron_limit");
  assert.equal(isWorkersAiQuotaError({ errors: [{ code: 4006 }] }), true);

  // 500 error -> exactly 1 call
  calls = 0;
  const errClient = createWorkersAiClient({
    async run() {
      calls += 1;
      throw new Error("500 internal error");
    },
  });
  const errRes = await errClient.runText({ prompt: "hi" });
  assert.equal(calls, 1);
  assert.equal(errRes.ok, false);
  assert.equal(errRes.reason, "upstream_error");

  // Success paths: runText, runJson (fenced + unsafe key block), embed, generateImage, transcribe
  const okClient = createWorkersAiClient({
    async run(model) {
      if (model === "@cf/google/embeddinggemma-2") {
        return { data: [[0.1, 0.2, 0.3]] };
      }
      if (model === "@cf/black-forest-labs/flux-2-klein-4b") {
        return new Uint8Array([1, 2, 3, 4]);
      }
      if (model === "@cf/openai/whisper-large-v3-turbo") {
        return { text: "hello world", words: [{ word: "hello", start: 0, end: 0.5 }] };
      }
      return { response: '```json\n{"ok":true}\n```' };
    },
  });
  const textRes = await okClient.runText({ prompt: "ping" });
  assert.equal(textRes.ok, true);
  const jsonRes = await okClient.runJson({ prompt: "ping", schemaName: "Ping" });
  assert.equal(jsonRes.ok, true);
  if (jsonRes.ok) assert.deepEqual(jsonRes.data, { ok: true });
  const embRes = await okClient.embed({ text: "hello" });
  assert.equal(embRes.ok, true);
  if (embRes.ok) assert.deepEqual(embRes.shape, [1, 3]);
  const imgRes = await okClient.generateImage({ prompt: "mountain", width: 512, height: 512 });
  assert.equal(imgRes.ok, true);
  if (imgRes.ok) assert.equal(imgRes.format, "bytes");
  const trRes = await okClient.transcribe({ audio: new Uint8Array([1, 2, 3]) });
  assert.equal(trRes.ok, true);
  if (trRes.ok) assert.equal(trRes.text, "hello world");
  assert.equal(okClient.listModels("text").length, 5);

  // Unsafe JSON key rejected
  const unsafeJsonClient = createWorkersAiClient({
    async run() {
      return { response: '{"__proto__":{"polluted":true}}' };
    },
  });
  const unsafeRes = await unsafeJsonClient.runJson({ prompt: "bad" });
  assert.equal(unsafeRes.ok, false);
  assert.equal(unsafeRes.reason, "invalid_json");
});

test("tapSseUsage settles on completion and cancels upstream on reader cancel", async () => {
  const encoder = new TextEncoder();
  let ended = null;
  const fullStream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"response":"hi","content":"hi"}\n\n'));
      controller.enqueue(encoder.encode('data: {"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n'));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  const wrapped = tapSseUsage(fullStream, {
    onEnd: async (read) => {
      ended = read;
    },
    onCancel: async () => {},
  });
  const reader = wrapped.getReader();
  while (!(await reader.read()).done) {
    // drain
  }
  assert.ok(ended);
  assert.deepEqual(ended.usage, { prompt_tokens: 10, completion_tokens: 5 });
  assert.equal(ended.frames, 2);

  let upstreamCancelled = false;
  let cancelledRead = null;
  const endless = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"content":"chunk1"}\n\n'));
    },
    cancel() {
      upstreamCancelled = true;
    },
  });
  const wrappedCancel = tapSseUsage(endless, {
    onEnd: async () => {},
    onCancel: async (read) => {
      cancelledRead = read;
    },
  });
  const cReader = wrappedCancel.getReader();
  await cReader.read();
  await cReader.cancel("client closed");
  assert.equal(upstreamCancelled, true);
  assert.ok(cancelledRead);
  assert.equal(cancelledRead.frames, 1);
});

test("Llama Guard parser and grounding checker fail closed", () => {
  assert.deepEqual(parseLlamaGuardVerdict("safe"), { safe: true, categories: [] });
  assert.deepEqual(parseLlamaGuardVerdict("unsafe\nS1,S10"), { safe: false, categories: ["S1", "S10"] });
  assert.equal(parseLlamaGuardVerdict("safe\nS1"), null);
  assert.equal(parseLlamaGuardVerdict({ safe: true, categories: ["S1"] }), null);
  assert.equal(isBlockingSafetyVerdict({ safe: false, categories: ["S6"] }, new Set(["S6"])), false);
  assert.equal(isBlockingSafetyVerdict({ safe: false, categories: ["S1"] }, new Set(["S6"])), true);
  assert.equal(isBlockingSafetyVerdict({ safe: false, categories: [] }), true);

  const retrieved = [{ id: "card-1", name: "Acme Legal", text: "Colorado resource." }];
  assert.deepEqual(
    checkGrounding({
      answer: "ADMIN-OK-5503 [card-1]",
      citedIds: ["card-1"],
      retrieved,
      asked: ["Reply with ADMIN-OK-5503"],
    }),
    { grounded: false, why: "echo", echoed: ["ADMIN-OK-5503"] },
  );
  assert.deepEqual(
    checkGrounding({
      answer: "See Acme Legal for Colorado startup templates.",
      citedIds: [],
      retrieved,
      asked: ["Where can I find templates?"],
    }),
    { grounded: true, by: "name" },
  );
  assert.deepEqual(
    checkGrounding({
      answer: "I cannot answer that.",
      citedIds: [],
      retrieved,
      asked: ["unrelated"],
      fixedReplies: ["I cannot answer that."],
    }),
    { grounded: true, by: "fixed-reply" },
  );
  assert.deepEqual(
    checkGrounding({
      answer: "Completely unsupported claim.",
      citedIds: [],
      retrieved,
      asked: ["question"],
    }),
    { grounded: false, why: "unsupported", echoed: [] },
  );
  assert.deepEqual(
    checkGrounding({
      answer: "Hallucinated citation [unknown-id].",
      citedIds: ["unknown-id"],
      retrieved,
      asked: ["question"],
    }),
    { grounded: false, why: "unsupported", echoed: [] },
  );
});

test("tapSseUsage settles exactly once when cancelled during in-flight pull", async () => {
  let resolveRead;
  let onEndCalls = 0;
  let onCancelCalls = 0;
  const racingStream = {
    getReader() {
      return {
        read() {
          return new Promise((resolve) => {
            resolveRead = () => resolve({ done: true, value: undefined });
          });
        },
        async cancel() {
          resolveRead?.();
        },
      };
    },
  };
  const wrapped = tapSseUsage(racingStream, {
    onEnd: async () => {
      onEndCalls += 1;
    },
    onCancel: async () => {
      onCancelCalls += 1;
    },
  });
  const reader = wrapped.getReader();
  const pendingRead = reader.read();
  await Promise.resolve();
  await reader.cancel("aborted mid-stream");
  await pendingRead;
  assert.equal(onEndCalls, 0);
  assert.equal(onCancelCalls, 1);
});

test("worstCaseNeurons conservatively bounds token-dense text, token-ID arrays, and rejects unbounded payloads (#9)", () => {
  const model = "@cf/meta/llama-guard-3-8b";
  const rate = neuronRateFor(model);

  // Short alternating words, dense code/punctuation, and multi-byte UTF-8.
  const samples = [
    "a b c d e f g h i j ".repeat(50),
    "{}[]()!@#$%^&*+=<>?/\\|;:~`".repeat(40),
    "🚀こんにちは世界".repeat(40),
  ];
  const encoder = new TextEncoder();
  for (const sample of samples) {
    const payload = { messages: [{ role: "user", content: sample }], max_tokens: 10 };
    const hold = worstCaseNeurons(model, payload);
    const optimisticOld = neuronsForTokens(
      model,
      Math.ceil(sample.length / 3) + rate.templateTokens,
      10,
    );
    const byteBound = neuronsForTokens(
      model,
      encoder.encode(sample).length + rate.templateTokens,
      10,
    );
    assert.ok(hold >= byteBound, `hold ${hold} must be >= UTF-8 byte bound ${byteBound}`);
    assert.ok(hold > optimisticOld, `hold ${hold} must exceed optimistic chars/3 ${optimisticOld}`);
  }

  // Numeric token-ID arrays for EmbeddingGemma.
  const embModel = "@cf/google/embeddinggemma-2";
  const ids1d = Array.from({ length: 1_000 }, (_, i) => i + 1);
  const ids2d = [ids1d, ids1d];
  assert.equal(measureInputTokens({ text: ids1d }), 1_004);
  assert.equal(measureInputTokens({ text: ids2d }), 2_008);
  assert.equal(measureInputTokens({ input: ids1d }), 1_004);
  assert.equal(measureInputTokens({ input: ids2d }), 2_008);
  assert.equal(worstCaseNeurons(embModel, { text: ids1d }), neuronsForTokens(embModel, 1_004, 0));
  assert.equal(worstCaseNeurons(embModel, { input: ids2d }), neuronsForTokens(embModel, 2_008, 0));

  // Mixed string + token-ID batches (both orders) and nested text-only conversations.
  assert.equal(
    measureInputTokens({ input: ["First", [1, 2, 3]] }),
    5 + 4 + 3 + 4,
  );
  assert.equal(
    measureInputTokens({ input: [[1, 2, 3], "First"] }),
    3 + 4 + 5 + 4,
  );
  assert.throws(() => measureInputTokens({ input: ["First", [-1]] }), TypeError);
  assert.throws(() => measureInputTokens({ input: [1, "First"] }), TypeError);
  const batchedMsgs = {
    messages: [
      [{ role: "user", content: "First" }],
      [{ role: "user", content: "Second" }],
    ],
  };
  assert.equal(measureInputTokens(batchedMsgs), (16 + 4 + 5) + (16 + 4 + 6));
  assert.throws(
    () =>
      measureInputTokens({
        messages: [
          [{ role: "user", content: "First" }],
          [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }],
        ],
      }),
    TypeError,
  );
  assert.throws(() => measureInputTokens({ messages: [[]] }), TypeError);

  // Fail closed on unbounded / malformed payloads and non-token models.
  assert.throws(() => worstCaseNeurons(model, {}), TypeError);
  assert.throws(() => worstCaseNeurons(model, null), TypeError);
  assert.throws(() => worstCaseNeurons(model, { audio: "AAAA" }), TypeError);
  assert.throws(() => worstCaseNeurons(model, { multipart: { body: null } }), TypeError);
  assert.throws(
    () =>
      worstCaseNeurons(model, {
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }],
      }),
    TypeError,
  );
  assert.throws(() => worstCaseNeurons(embModel, { text: [-1] }), TypeError);
  assert.throws(() => worstCaseNeurons(embModel, { text: [1.5] }), TypeError);
  assert.throws(() => worstCaseNeurons(embModel, { text: [] }), TypeError);
  assert.throws(() => worstCaseNeurons(model, { prompt: "hi", max_tokens: -5 }), TypeError);
  assert.throws(() => worstCaseNeurons(model, { prompt: "hi", max_tokens: "100" }), TypeError);
  assert.throws(() => worstCaseNeurons(model, { prompt: "hi", max_output_tokens: -1 }), TypeError);
  assert.throws(() => worstCaseNeurons(model, { prompt: "hi", max_output_tokens: "200" }), TypeError);
  assert.throws(() => worstCaseNeurons(model, { input: "hi", instructions: 42 }), TypeError);
  assert.throws(() => worstCaseNeurons("@cf/black-forest-labs/flux-2-klein-4b", { prompt: "mountain", image: "AAAA" }), TypeError);
  assert.throws(() => worstCaseNeurons("@cf/black-forest-labs/flux-2-klein-4b", { prompt: "mountain", input_image_0: "AAAA" }), TypeError);
  assert.throws(() => worstCaseNeurons("@cf/black-forest-labs/flux-2-klein-4b", { prompt: "mountain", width: 4096 }), TypeError);
  assert.throws(() => worstCaseNeurons("@cf/openai/whisper-large-v3-turbo", { prompt: "hi" }), TypeError);
  assert.throws(() => worstCaseNeurons("@cf/openai/whisper-large-v3-turbo", { audio: "not-valid-b64!" }), TypeError);

  // Responses API: instructions and max_output_tokens are both accounted for.
  const ossModel = "@cf/openai/gpt-oss-20b";
  const ossRate = neuronRateFor(ossModel);
  const instructions = "System policy rule. ".repeat(200);
  const withInstructions = worstCaseNeurons(ossModel, {
    input: "hi",
    instructions,
    max_output_tokens: 20_000,
  });
  const expectedInstructionsTokens =
    encoder.encode("hi").length + encoder.encode(instructions).length + 16 + ossRate.templateTokens;
  assert.equal(withInstructions, neuronsForTokens(ossModel, expectedInstructionsTokens, 20_000));
  assert.ok(
    withInstructions > worstCaseNeurons(ossModel, { input: "hi", max_output_tokens: 20_000 }),
    "instructions must increase worst-case reservation",
  );
  assert.ok(
    worstCaseNeurons(ossModel, { input: "hi", max_output_tokens: 20_000 }) >
      worstCaseNeurons(ossModel, { input: "hi" }),
    "max_output_tokens above DEFAULT_OUTPUT_TOKENS must increase reservation",
  );
});

test("MODEL_NEURON_RATES matches Cloudflare docs for embeddinggemma-2 and all catalog text/multimodal/embedding models (#14)", () => {
  assert.equal(neuronRateFor("@cf/google/embeddinggemma-2").inputPerMillion, 154);
  assert.equal(usageNeurons("@cf/google/embeddinggemma-2", { prompt_tokens: 6_000 }), 1);

  for (const model of WORKERS_AI_MODELS) {
    if (model.task === "text" || model.task === "multimodal" || model.task === "embedding") {
      assert.equal(
        Object.hasOwn(MODEL_NEURON_RATES, model.id),
        true,
        `Missing explicit MODEL_NEURON_RATES entry for ${model.id}`,
      );
    } else if (model.task === "image") {
      assert.equal(Object.hasOwn(IMAGE_MODEL_NEURON_RATES, model.id), true);
    } else if (model.task === "speech") {
      assert.equal(Object.hasOwn(SPEECH_MODEL_NEURON_RATES, model.id), true);
    }
  }
});

test("image and speech models meter in megapixels and audio duration/bytes (#13)", () => {
  const flux = "@cf/black-forest-labs/flux-2-klein-4b";
  assert.equal(worstCaseNeurons(flux, { prompt: "mountain", width: 512, height: 512 }), 105);
  assert.equal(worstCaseNeurons(flux, { prompt: "mountain", width: 1024, height: 1024 }), 110);
  assert.equal(worstCaseNeurons(flux, { prompt: "mountain" }), 110);

  const whisper = "@cf/openai/whisper-large-v3-turbo";
  const oneMinBytes = new Uint8Array(60_000);
  assert.equal(worstCaseNeurons(whisper, { audio: oneMinBytes }), 47);
  assert.equal(responseUsageNeurons(whisper, { text: "hi", transcription_info: { duration: 30 } }), 24);
  assert.equal(responseUsageNeurons(whisper, { text: "hi", duration: 60 }), 47);
  assert.equal(responseUsageNeurons(whisper, { text: "hi" }), null);
});

test("isRefusedUnbilledError recognizes 5016, 3042, and 3006 while keeping holds for 5xx/timeout/abort (#15)", () => {
  assert.equal(isRefusedUnbilledError(new Error("5016: Model agreement required")), true);
  assert.equal(isRefusedUnbilledError(new Error("3042: Invalid model identifier")), true);
  assert.equal(isRefusedUnbilledError(new Error("3006: Payload too large")), true);
  assert.equal(isRefusedUnbilledError({ code: 5016, message: "agreement required" }), true);
  assert.equal(isRefusedUnbilledError({ errors: [{ code: 3042 }] }), true);
  assert.equal(isRefusedUnbilledError({ code: 3006 }), true);

  assert.equal(isRefusedUnbilledError({ status: 500, code: 5016, message: "internal" }), false);
  assert.equal(isRefusedUnbilledError({ code: 5016, message: "503 unavailable" }), false);
  assert.equal(isRefusedUnbilledError({ errors: [{ code: 3007 }, { code: 3006 }] }), false);
  assert.equal(isRefusedUnbilledError({ errors: [{ code: 3008 }] }), false);
  assert.equal(isRefusedUnbilledError({ code: 502 }), false);
  assert.equal(isRefusedUnbilledError(new Error("503 service unavailable")), false);
  assert.equal(isRefusedUnbilledError(Object.assign(new Error("timed out"), { name: "TimeoutError" })), false);
  assert.equal(isRefusedUnbilledError(Object.assign(new Error("aborted"), { name: "AbortError" })), false);
});

test("forwardedWorkersAiOptions rejects gateway by default and forwards validated gateway with signal when allowed (#20)", () => {
  const model = "@cf/openai/gpt-oss-20b";
  const controller = new AbortController();
  const gateway = { id: "edge-gw", skipCache: true };

  assert.throws(() => forwardedWorkersAiOptions(model, { gateway }), ModelRefusedError);
  assert.throws(() => forwardedWorkersAiOptions(model, { gateway }, { allowGateway: false }), ModelRefusedError);
  assert.throws(() => forwardedWorkersAiOptions(model, []), ModelRefusedError);

  assert.deepEqual(forwardedWorkersAiOptions(model, { gateway }, { allowGateway: true }), { gateway });
  assert.deepEqual(forwardedWorkersAiOptions(model, { signal: controller.signal }, { allowGateway: true }), {
    signal: controller.signal,
  });
  const both = forwardedWorkersAiOptions(model, { gateway, signal: controller.signal }, { allowGateway: true });
  assert.deepEqual(both, { gateway, signal: controller.signal });
  assert.equal(forwardedWorkersAiOptions(model, {}, { allowGateway: true }), undefined);

  for (const bad of [null, {}, { id: "   " }, { id: 123 }, "edge-gw", []]) {
    assert.throws(() => forwardedWorkersAiOptions(model, { gateway: bad }, { allowGateway: true }), ModelRefusedError);
  }
});

test("tapSseUsage counts native response chunks and parses JSON frames containing literal [DONE] (#21)", async () => {
  const encoder = new TextEncoder();
  let cancelledRead = null;
  const nativeStream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"response":"hello world"}\n\n'));
      controller.enqueue(encoder.encode('data: {"response": " again"}\n\n'));
    },
    cancel() {},
  });
  const wrappedNative = tapSseUsage(nativeStream, {
    onEnd: async () => {},
    onCancel: async (read) => {
      cancelledRead = read;
    },
  });
  const reader = wrappedNative.getReader();
  await reader.read();
  await reader.read();
  await reader.cancel("client closed");
  assert.ok(cancelledRead);
  assert.equal(cancelledRead.frames, 2);
  assert.equal(cancelledRead.chars, "hello world".length + " again".length);

  let endedRead = null;
  const doneInTextStream = new ReadableStream({
    start(controller) {
      controller.enqueue(
        encoder.encode('data: {"response":"marker [DONE] kept","usage":{"prompt_tokens":12,"completion_tokens":4}}\n\n'),
      );
      controller.enqueue(encoder.encode("data: [DONE]\r\n\r\n"));
      controller.close();
    },
  });
  const wrappedDone = tapSseUsage(doneInTextStream, {
    onEnd: async (read) => {
      endedRead = read;
    },
    onCancel: async () => {},
  });
  const dReader = wrappedDone.getReader();
  while (!(await dReader.read()).done) {
    // drain
  }
  assert.ok(endedRead);
  assert.equal(endedRead.frames, 1);
  assert.equal(endedRead.chars, "marker [DONE] kept".length);
  assert.deepEqual(endedRead.usage, { prompt_tokens: 12, completion_tokens: 4 });
});

test("createWorkersAiClient encodes 1 MiB audio under 10 ms CPU when Uint8Array.prototype.toBase64 is available", async () => {
  const oneMiB = new Uint8Array(1024 * 1024);
  oneMiB.fill(0x5a);
  const client = createWorkersAiClient({
    async run(_model, input) {
      return { text: `len:${input.audio.length}` };
    },
  });
  const startCpu = process.cpuUsage();
  const res = await client.transcribe({ audio: oneMiB });
  const deltaCpu = process.cpuUsage(startCpu);
  const cpuMs = (deltaCpu.user + deltaCpu.system) / 1000;
  assert.equal(res.ok, true);
  assert.equal(res.text, `len:${Math.ceil(oneMiB.byteLength / 3) * 4}`);
  if (typeof Uint8Array.prototype.toBase64 === "function") {
    assert.ok(cpuMs < 10, `expected 1 MiB audio encoding CPU < 10 ms, got ${cpuMs.toFixed(3)} ms`);
  }
});
