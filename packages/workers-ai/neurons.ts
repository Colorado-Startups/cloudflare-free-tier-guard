// SPDX-License-Identifier: Apache-2.0
// Conservative Workers AI Neuron estimator and UTC period helpers (zero node:* imports).

import { getWorkersAiModel } from "./catalog.js";

export const WORKERS_AI_FREE_NEURONS = 10_000;
export const DEFAULT_SAFE_DAILY_NEURON_CAP = 9_000;
export const CANCEL_MARGIN_TOKENS = 256;
export const DEFAULT_OUTPUT_TOKENS = 16_384;
export const CHARS_PER_TOKEN = 1;
export const MESSAGE_OVERHEAD_TOKENS = 16;
export const SEQUENCE_OVERHEAD_TOKENS = 4;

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

const UNBOUNDED_PAYLOAD_KEYS = new Set([
  "audio",
  "image",
  "images",
  "image_b64",
  "image_url",
  "mask",
  "multipart",
  "video",
  "file",
  "files",
  "blob",
]);

const MULTIMODAL_PART_TYPES = new Set([
  "image",
  "image_url",
  "input_image",
  "audio",
  "input_audio",
  "video",
  "file",
]);

const MULTIMODAL_PART_KEYS = new Set([
  "image_url",
  "image",
  "audio",
  "input_audio",
  "video",
  "file",
  "data",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function isBinaryOrStream(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return true;
  if (typeof ReadableStream !== "undefined" && value instanceof ReadableStream) return true;
  if (typeof FormData !== "undefined" && value instanceof FormData) return true;
  if (typeof Blob !== "undefined" && value instanceof Blob) return true;
  return false;
}

function assertNoBinaryOrStream(value: unknown, label: string, seen = new WeakSet<object>()): void {
  if (!value || typeof value !== "object") return;
  if (isBinaryOrStream(value)) {
    throw new TypeError(`${label} contains binary or stream data that cannot be safely bounded`);
  }
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoBinaryOrStream(value[i], `${label}[${i}]`, seen);
    }
    return;
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    assertNoBinaryOrStream((value as Record<string, unknown>)[key], `${label}.${key}`, seen);
  }
}

function countNonNegativeTokenIds(values: readonly unknown[], label: string): number {
  if (values.length === 0) {
    throw new TypeError(`${label} token-ID array must be non-empty`);
  }
  for (let i = 0; i < values.length; i += 1) {
    const id = values[i];
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0) {
      throw new TypeError(`${label}[${i}] must be a non-negative safe integer token ID`);
    }
  }
  return values.length + SEQUENCE_OVERHEAD_TOKENS;
}

function countTokenIdMatrix(value: unknown, label: string): number {
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty token-ID array`);
  }
  if (typeof value[0] === "number") {
    return countNonNegativeTokenIds(value, label);
  }
  if (Array.isArray(value[0])) {
    let tokens = 0;
    for (let i = 0; i < value.length; i += 1) {
      const inner = value[i];
      if (!Array.isArray(inner)) {
        throw new TypeError(`${label}[${i}] must be a token-ID array`);
      }
      tokens += countNonNegativeTokenIds(inner, `${label}[${i}]`);
    }
    return tokens;
  }
  throw new TypeError(`${label} must be number[] or number[][]`);
}

function countTokenIdOrTextField(value: unknown, label: string): number {
  if (typeof value === "string") {
    return estimateUtf8Tokens(value);
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError(`${label} must be a string or non-empty array of strings/token IDs`);
  }
  if (typeof value[0] === "number") {
    return countNonNegativeTokenIds(value, label);
  }
  let tokens = 0;
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item === "string") {
      tokens += estimateUtf8Tokens(item) + SEQUENCE_OVERHEAD_TOKENS;
    } else if (Array.isArray(item)) {
      tokens += countNonNegativeTokenIds(item, `${label}[${i}]`);
    } else {
      throw new TypeError(`${label}[${i}] must be a string or token-ID array`);
    }
  }
  return tokens;
}

function measureMessageTokens(message: unknown, label: string): number {
  if (!isPlainObject(message)) {
    throw new TypeError(`Workers AI ${label} must be a plain object`);
  }
  let tokens = MESSAGE_OVERHEAD_TOKENS;
  const { content, role, ...rest } = message;
  if (role !== undefined) {
    if (typeof role !== "string") {
      throw new TypeError(`Workers AI ${label}.role must be a string`);
    }
    tokens += estimateUtf8Tokens(role);
  }
  if (typeof content === "string") {
    tokens += estimateUtf8Tokens(content);
  } else if (content === null || content === undefined) {
    // Empty content allowed (e.g. assistant tool-call message).
  } else if (Array.isArray(content)) {
    for (let j = 0; j < content.length; j += 1) {
      const part = content[j];
      if (typeof part === "string") {
        tokens += estimateUtf8Tokens(part);
      } else if (isPlainObject(part)) {
        const partType = typeof part.type === "string" ? part.type.toLowerCase() : undefined;
        if (partType !== undefined && MULTIMODAL_PART_TYPES.has(partType)) {
          throw new TypeError(`Workers AI multimodal message part "${partType}" cannot be safely bounded`);
        }
        for (const key of Object.keys(part)) {
          if (MULTIMODAL_PART_KEYS.has(key) && part[key] !== undefined) {
            throw new TypeError(`Workers AI message part field "${key}" cannot be safely bounded`);
          }
        }
        if ((partType === undefined || partType === "text") && typeof part.text === "string") {
          tokens += estimateUtf8Tokens(part.text) + 4;
        } else {
          throw new TypeError(`Workers AI ${label}.content[${j}] cannot be safely bounded`);
        }
      } else {
        throw new TypeError(`Workers AI ${label}.content[${j}] must be a string or text part object`);
      }
    }
  } else {
    throw new TypeError(`Workers AI ${label}.content must be a string, array, or null`);
  }
  if (Object.keys(rest).length > 0) {
    assertNoBinaryOrStream(rest, label);
    const json = JSON.stringify(rest);
    if (json === undefined) {
      throw new TypeError(`Workers AI ${label} cannot be serialized`);
    }
    tokens += estimateUtf8Tokens(json);
  }
  return tokens;
}

/**
 * Conservatively counts worst-case input tokens (UTF-8 bytes = 1 token/byte plus
 * message/sequence overhead, and direct counts for numeric token-ID arrays).
 * Fails closed with TypeError on non-text/unbounded or malformed payloads.
 */
export function measureInputTokens(input: unknown): number {
  if (!isPlainObject(input)) {
    throw new TypeError("Workers AI payload must be a plain object");
  }
  for (const key of Object.keys(input)) {
    const val = input[key];
    if (val === undefined) continue;
    if (UNBOUNDED_PAYLOAD_KEYS.has(key)) {
      throw new TypeError(`Workers AI payload field "${key}" cannot be safely bounded`);
    }
    if (isBinaryOrStream(val)) {
      throw new TypeError(`Workers AI payload field "${key}" contains binary or stream data`);
    }
  }

  for (const capKey of ["max_tokens", "max_completion_tokens", "max_output_tokens"] as const) {
    const capVal = input[capKey];
    if (capVal !== undefined) {
      if (typeof capVal !== "number" || !Number.isSafeInteger(capVal) || capVal <= 0) {
        throw new TypeError(`Workers AI payload field "${capKey}" must be a positive safe integer`);
      }
    }
  }

  let hasBoundableInput = false;
  let tokens = 0;

  if (input.messages !== undefined) {
    if (!Array.isArray(input.messages) || input.messages.length === 0) {
      throw new TypeError("Workers AI payload messages must be a non-empty array");
    }
    hasBoundableInput = true;
    if (Array.isArray(input.messages[0])) {
      for (let i = 0; i < input.messages.length; i += 1) {
        const conversation = input.messages[i];
        if (!Array.isArray(conversation) || conversation.length === 0) {
          throw new TypeError(`Workers AI messages[${i}] must be a non-empty conversation array`);
        }
        for (let j = 0; j < conversation.length; j += 1) {
          tokens += measureMessageTokens(conversation[j], `messages[${i}][${j}]`);
        }
      }
    } else {
      for (let i = 0; i < input.messages.length; i += 1) {
        tokens += measureMessageTokens(input.messages[i], `messages[${i}]`);
      }
    }
  }

  if (input.prompt !== undefined) {
    if (typeof input.prompt !== "string") {
      throw new TypeError("Workers AI payload prompt must be a string");
    }
    hasBoundableInput = true;
    tokens += estimateUtf8Tokens(input.prompt);
  }

  for (const sysKey of ["system", "instructions"] as const) {
    const val = input[sysKey];
    if (val !== undefined) {
      if (typeof val !== "string") {
        throw new TypeError(`Workers AI payload ${sysKey} must be a string`);
      }
      tokens += estimateUtf8Tokens(val) + MESSAGE_OVERHEAD_TOKENS;
    }
  }

  if (input.text !== undefined) {
    hasBoundableInput = true;
    tokens += countTokenIdOrTextField(input.text, "text");
  }

  if (input.input !== undefined) {
    hasBoundableInput = true;
    tokens += countTokenIdOrTextField(input.input, "input");
  }

  if (input.input_ids !== undefined) {
    hasBoundableInput = true;
    tokens += countTokenIdMatrix(input.input_ids, "input_ids");
  }

  if (input.tokens !== undefined) {
    hasBoundableInput = true;
    tokens += countTokenIdMatrix(input.tokens, "tokens");
  }

  for (const jsonKey of ["tools", "response_format", "guided_json"] as const) {
    const val = input[jsonKey];
    if (val !== undefined) {
      assertNoBinaryOrStream(val, jsonKey);
      const json = JSON.stringify(val);
      if (json === undefined) {
        throw new TypeError(`Workers AI payload field "${jsonKey}" cannot be serialized`);
      }
      tokens += estimateUtf8Tokens(json);
    }
  }

  if (!hasBoundableInput) {
    throw new TypeError("Workers AI payload has no boundable text or token input");
  }

  return tokens;
}

export function outputCeilingOf(input: unknown): number | null {
  if (!input || typeof input !== "object") return null;
  const record = input as {
    max_tokens?: unknown;
    max_completion_tokens?: unknown;
    max_output_tokens?: unknown;
  };
  const set = [record.max_tokens, record.max_completion_tokens, record.max_output_tokens].filter(
    (n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0,
  );
  return set.length > 0 ? Math.max(...set) : null;
}

export function worstCaseNeurons(model: string, input: unknown): number {
  const entry = getWorkersAiModel(model);
  if (entry && (entry.task === "image" || entry.task === "speech")) {
    throw new TypeError("Workers AI non-token model cost cannot be safely bounded");
  }
  const rate = neuronRateFor(model);
  const inputTokens = measureInputTokens(input) + rate.templateTokens;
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
  const inputTokens = measureInputTokens(input) + rate.templateTokens;
  const outputTokens = Math.max(read.frames, Math.max(0, read.chars) * 3) + CANCEL_MARGIN_TOKENS;
  return Math.min(worstCaseNeurons(model, input), neuronsForTokens(model, inputTokens, outputTokens));
}
