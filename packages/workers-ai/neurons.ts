// SPDX-License-Identifier: Apache-2.0
// Conservative Workers AI Neuron estimator and UTC period helpers (zero node:* imports).

export const WORKERS_AI_FREE_NEURONS = 10_000;
export const DEFAULT_SAFE_DAILY_NEURON_CAP = 9_000;
export const CANCEL_MARGIN_TOKENS = 256;
export const DEFAULT_OUTPUT_TOKENS = 16_384;
export const CHARS_PER_TOKEN = 3;

export interface ModelNeuronRate {
  readonly inputPerMillion: number;
  readonly outputPerMillion: number;
  readonly templateTokens: number;
}

/**
 * Rates per 1M tokens from Cloudflare Workers AI pricing docs.
 * Models without an entry fall back to UNLISTED_MODEL_RATE so holds never under-reserve.
 */
export const MODEL_NEURON_RATES: Readonly<Record<string, ModelNeuronRate>> = Object.freeze({
  "@cf/meta/llama-guard-3-8b": Object.freeze({
    inputPerMillion: 44_003,
    outputPerMillion: 2_730,
    templateTokens: 1_200,
  }),
  "@cf/openai/gpt-oss-120b": Object.freeze({
    inputPerMillion: 31_818,
    outputPerMillion: 68_182,
    templateTokens: 64,
  }),
  "@cf/openai/gpt-oss-20b": Object.freeze({
    inputPerMillion: 18_182,
    outputPerMillion: 27_273,
    templateTokens: 64,
  }),
  "@cf/meta/llama-3.2-3b-instruct": Object.freeze({
    inputPerMillion: 4_625,
    outputPerMillion: 30_475,
    templateTokens: 64,
  }),
  "@cf/meta/llama-3.2-1b-instruct": Object.freeze({
    inputPerMillion: 2_457,
    outputPerMillion: 18_252,
    templateTokens: 64,
  }),
  "@cf/google/embeddinggemma-2": Object.freeze({
    inputPerMillion: 1_075,
    outputPerMillion: 0,
    templateTokens: 0,
  }),
});

export const UNLISTED_MODEL_RATE: ModelNeuronRate = Object.freeze({
  inputPerMillion: 127_273,
  outputPerMillion: 400_000,
  templateTokens: 1_200,
});

const UTF8_ENCODER = new TextEncoder();

export function utcDayPeriod(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function utcMonthPeriod(now: Date = new Date()): string {
  return now.toISOString().slice(0, 7);
}

export function secondsUntilUtcMidnight(now: Date = new Date()): number {
  const nextMidnight = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
  );
  return Math.max(1, Math.ceil((nextMidnight - now.getTime()) / 1000));
}

/**
 * Parses a cap string/number strictly as a non-negative safe integer, clamped to maxCeiling.
 * Missing, empty, negative, float, or malformed values return 0 (fail-closed).
 */
export function parseSafeCap(raw: unknown, maxCeiling: number = DEFAULT_SAFE_DAILY_NEURON_CAP): number {
  if (typeof raw !== "string" && typeof raw !== "number") return 0;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return 0;
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return 0;
  const ceiling = Number.isSafeInteger(maxCeiling) && maxCeiling >= 0 ? maxCeiling : 0;
  return Math.min(parsed, ceiling);
}

export function neuronRateFor(model: string): ModelNeuronRate {
  return Object.hasOwn(MODEL_NEURON_RATES, model)
    ? MODEL_NEURON_RATES[model]!
    : UNLISTED_MODEL_RATE;
}

export function estimateUtf8Tokens(text: string): number {
  return UTF8_ENCODER.encode(text).length;
}

export function tokensFromChars(chars: number): number {
  return Math.ceil(Math.max(0, chars) / CHARS_PER_TOKEN);
}

export function neuronsForTokens(model: string, inputTokens: number, outputTokens: number): number {
  const rate = neuronRateFor(model);
  return Math.ceil(
    (Math.max(0, inputTokens) * rate.inputPerMillion + Math.max(0, outputTokens) * rate.outputPerMillion) / 1_000_000,
  );
}

export function estimateNeurons(
  model: string,
  inputTexts: readonly string[],
  maxOutputTokens: number,
): number {
  const rate = neuronRateFor(model);
  const inputTokens =
    inputTexts.reduce((sum, text) => sum + estimateUtf8Tokens(text), 0) + rate.templateTokens;
  const outputTokens = Math.max(0, maxOutputTokens);
  const neurons =
    (inputTokens * rate.inputPerMillion + outputTokens * rate.outputPerMillion) / 1_000_000;
  return Math.max(1, Math.ceil(neurons));
}

function contentChars(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const part of content) {
    if (typeof part === "string") {
      chars += part.length;
    } else if (part && typeof part === "object") {
      const text = (part as { text?: unknown }).text;
      chars += typeof text === "string" ? text.length : JSON.stringify(part).length;
    }
  }
  return chars;
}

export function measureInputChars(input: unknown): number {
  if (!input || typeof input !== "object") return 0;
  const record = input as {
    messages?: unknown;
    tools?: unknown;
    text?: unknown;
    input?: unknown;
    prompt?: unknown;
  };
  let chars = 0;
  if (Array.isArray(record.messages)) {
    for (const message of record.messages) {
      if (!message || typeof message !== "object") continue;
      const { content, role: _role, ...rest } = message as Record<string, unknown>;
      chars += contentChars(content);
      if (Object.keys(rest).length > 0) chars += JSON.stringify(rest).length;
    }
  }
  if (Array.isArray(record.tools) && record.tools.length > 0) {
    chars += JSON.stringify(record.tools).length;
  }
  if (typeof record.text === "string") chars += record.text.length;
  if (Array.isArray(record.text)) {
    for (const item of record.text) {
      if (typeof item === "string") chars += item.length;
    }
  }
  if (typeof record.input === "string") chars += record.input.length;
  if (Array.isArray(record.input)) {
    for (const item of record.input) {
      if (typeof item === "string") chars += item.length;
    }
  }
  if (typeof record.prompt === "string") chars += record.prompt.length;
  return chars;
}

export function outputCeilingOf(input: unknown): number | null {
  if (!input || typeof input !== "object") return null;
  const record = input as { max_tokens?: unknown; max_completion_tokens?: unknown };
  const set = [record.max_tokens, record.max_completion_tokens].filter(
    (n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0,
  );
  return set.length > 0 ? Math.max(...set) : null;
}

export function worstCaseNeurons(model: string, input: unknown): number {
  const rate = neuronRateFor(model);
  const inputTokens = tokensFromChars(measureInputChars(input)) + rate.templateTokens;
  const outputTokens = rate.outputPerMillion === 0 ? 0 : (outputCeilingOf(input) ?? DEFAULT_OUTPUT_TOKENS);
  return Math.max(1, neuronsForTokens(model, inputTokens, outputTokens));
}

export function usageNeurons(model: string, usage: unknown): number | null {
  if (!usage || typeof usage !== "object") return null;
  const record = usage as { neurons?: unknown; prompt_tokens?: unknown; completion_tokens?: unknown };
  if (record.neurons !== undefined && record.neurons !== null) {
    const neurons = Number(record.neurons);
    if (Number.isFinite(neurons) && neurons >= 0) return Math.ceil(neurons);
  }
  if (record.prompt_tokens === undefined || record.prompt_tokens === null) {
    return null;
  }
  const prompt = Number(record.prompt_tokens);
  const completion = Number(record.completion_tokens ?? 0);
  if (!Number.isFinite(prompt) || !Number.isFinite(completion) || prompt < 0 || completion < 0) {
    return null;
  }
  return neuronsForTokens(model, prompt, completion);
}

export function abandonedNeurons(
  model: string,
  input: unknown,
  read: { frames: number; chars: number },
): number {
  const rate = neuronRateFor(model);
  const inputTokens = tokensFromChars(measureInputChars(input)) + rate.templateTokens;
  const outputTokens = Math.max(read.frames, tokensFromChars(read.chars)) + CANCEL_MARGIN_TOKENS;
  return Math.min(worstCaseNeurons(model, input), neuronsForTokens(model, inputTokens, outputTokens));
}
