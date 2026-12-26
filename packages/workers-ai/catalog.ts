// SPDX-License-Identifier: Apache-2.0
// Standalone Cloudflare Workers AI free-tier catalog (zero node:* imports).

export type WorkersAiTask = "text" | "multimodal" | "embedding" | "image" | "speech";

export interface WorkersAiFreeTierSpec {
  readonly neuronsPerDay: number;
  readonly resetUtc: "00:00";
  readonly quotaExhaustedStatus: 429;
  readonly costUsd: 0;
  readonly docUrl: string;
}

export interface WorkersAiModelEntry {
  readonly id: string;
  readonly name: string;
  readonly task: WorkersAiTask;
  readonly license: string;
  readonly freeTier: true;
  readonly costUsd: 0;
  readonly commercialUse: true;
  readonly checkedAt: string;
  readonly docUrl: string;
  readonly summary: string;
}

export interface WorkersAiRegistry {
  readonly schemaVersion: string;
  readonly checkedAt: string;
  readonly provider: "cloudflare-workers-ai";
  readonly freeTier: WorkersAiFreeTierSpec;
  readonly excludedPrefixes: readonly string[];
  readonly defaultModelIds: Readonly<Record<WorkersAiTask, string>>;
  readonly models: readonly WorkersAiModelEntry[];
}

export const REQUIRED_EXCLUDED_MODEL_PREFIXES: readonly string[] = Object.freeze([
  "@cf/qwen/",
  "@cf/deepseek-ai/",
  "@cf/baai/",
]);

export const PRC_EXCLUDED_MODEL_TOKENS: ReadonlySet<string> = new Set([
  "baai",
  "baidu",
  "baichuan",
  "bigmodel",
  "bytedance",
  "deepseek",
  "doubao",
  "ernie",
  "glm",
  "inclusionai",
  "kimi",
  "lingyiwanwu",
  "minimax",
  "minimaxi",
  "moonshot",
  "qwen",
  "sensetime",
  "tencent",
  "zhipu",
  "zhipuai",
]);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MODEL_ID_RE = /^@cf\/[a-z0-9-]+\/[a-z0-9._-]+$/;
const VALID_TASKS: ReadonlySet<string> = new Set<WorkersAiTask>([
  "text",
  "multimodal",
  "embedding",
  "image",
  "speech",
]);

export const WORKERS_AI_REGISTRY: WorkersAiRegistry = Object.freeze({
  schemaVersion: "1.0.0",
  checkedAt: "2026-12-16",
  provider: "cloudflare-workers-ai",
  freeTier: Object.freeze({
    neuronsPerDay: 10_000,
    resetUtc: "00:00",
    quotaExhaustedStatus: 429,
    costUsd: 0,
    docUrl: "https://developers.cloudflare.com/workers-ai/platform/pricing/",
  }),
  excludedPrefixes: REQUIRED_EXCLUDED_MODEL_PREFIXES,
  defaultModelIds: Object.freeze({
    text: "@cf/openai/gpt-oss-20b",
    multimodal: "@cf/meta/llama-4-scout-17b-16e-instruct",
    embedding: "@cf/google/embeddinggemma-2",
    image: "@cf/black-forest-labs/flux-2-klein-4b",
    speech: "@cf/openai/whisper-large-v3-turbo",
  }),
  models: Object.freeze([
    Object.freeze({
      id: "@cf/openai/gpt-oss-20b",
      name: "GPT-OSS 20B",
      task: "text",
      license: "Apache-2.0",
      freeTier: true,
      costUsd: 0,
      commercialUse: true,
      checkedAt: "2026-12-16",
      docUrl: "https://developers.cloudflare.com/workers-ai/models/gpt-oss-20b/",
      summary: "OpenAI Apache-2.0 20B open-weight text reasoning and generation model on Workers AI.",
    }),
    Object.freeze({
      id: "@cf/meta/llama-3.2-3b-instruct",
      name: "Llama 3.2 3B Instruct",
      task: "text",
      license: "Llama 3.2 Community License",
      freeTier: true,
      costUsd: 0,
      commercialUse: true,
      checkedAt: "2026-12-16",
      docUrl: "https://developers.cloudflare.com/workers-ai/models/llama-3.2-3b-instruct/",
      summary: "Compact Meta 3B instruction-tuned text model for fast Workers AI free-tier tasks.",
    }),
    Object.freeze({
      id: "@cf/meta/llama-3.2-1b-instruct",
      name: "Llama 3.2 1B Instruct",
      task: "text",
      license: "Llama 3.2 Community License",
      freeTier: true,
      costUsd: 0,
      commercialUse: true,
      checkedAt: "2026-12-16",
      docUrl: "https://developers.cloudflare.com/workers-ai/models/llama-3.2-1b-instruct/",
      summary: "Ultra-light Meta 1B instruction-tuned text model for low-neuron inference.",
    }),
    Object.freeze({
      id: "@cf/google/gemma-4-26b-a4b-it",
      name: "Gemma 4 26B A4B IT",
      task: "text",
      license: "Apache-2.0",
      freeTier: true,
      costUsd: 0,
      commercialUse: true,
      checkedAt: "2026-12-16",
      docUrl: "https://developers.cloudflare.com/workers-ai/models/",
      summary: "Google Apache-2.0 Gemma 4 26B (4B active) instruction-tuned text model on Workers AI.",
    }),
    Object.freeze({
      id: "@cf/meta/llama-4-scout-17b-16e-instruct",
      name: "Llama 4 Scout 17B 16E Instruct",
      task: "multimodal",
      license: "Llama 4 Community License",
      freeTier: true,
      costUsd: 0,
      commercialUse: true,
      checkedAt: "2026-12-16",
      docUrl: "https://developers.cloudflare.com/workers-ai/models/llama-4-scout-17b-16e-instruct/",
      summary: "Meta Llama 4 Scout 17B 16-expert multimodal vision-and-text model on Workers AI.",
    }),
    Object.freeze({
      id: "@cf/mistralai/mistral-small-3.1-24b-instruct",
      name: "Mistral Small 3.1 24B Instruct",
      task: "text",
      license: "Apache-2.0",
      freeTier: true,
      costUsd: 0,
      commercialUse: true,
      checkedAt: "2026-12-16",
      docUrl: "https://developers.cloudflare.com/workers-ai/models/mistral-small-3.1-24b-instruct/",
      summary: "Mistral Apache-2.0 24B instruction-tuned text model on Workers AI.",
    }),
    Object.freeze({
      id: "@cf/google/embeddinggemma-2",
      name: "EmbeddingGemma 2",
      task: "embedding",
      license: "Apache-2.0",
      freeTier: true,
      costUsd: 0,
      commercialUse: true,
      checkedAt: "2026-12-16",
      docUrl: "https://developers.cloudflare.com/workers-ai/models/",
      summary: "Google Apache-2.0 text embedding model on Workers AI.",
    }),
    Object.freeze({
      id: "@cf/black-forest-labs/flux-2-klein-4b",
      name: "FLUX.2 [klein] 4B",
      task: "image",
      license: "Apache-2.0",
      freeTier: true,
      costUsd: 0,
      commercialUse: true,
      checkedAt: "2026-12-16",
      docUrl: "https://developers.cloudflare.com/workers-ai/models/",
      summary: "Black Forest Labs Apache-2.0 FLUX.2 [klein] 4B image generation model on Workers AI.",
    }),
    Object.freeze({
      id: "@cf/openai/whisper-large-v3-turbo",
      name: "Whisper Large v3 Turbo",
      task: "speech",
      license: "MIT",
      freeTier: true,
      costUsd: 0,
      commercialUse: true,
      checkedAt: "2026-12-16",
      docUrl: "https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/",
      summary: "OpenAI MIT automatic speech recognition model on Workers AI.",
    }),
  ] satisfies readonly WorkersAiModelEntry[]),
});

export const WORKERS_AI_MODELS: readonly WorkersAiModelEntry[] = WORKERS_AI_REGISTRY.models;

const MODEL_BY_ID = new Map<string, WorkersAiModelEntry>();
for (const model of WORKERS_AI_MODELS) {
  MODEL_BY_ID.set(model.id.toLowerCase(), model);
}

function hasControlOrLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      return true;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (Number.isNaN(next) || next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function isSafeHttpsUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== "string" || rawUrl.slice(0, 8).toLowerCase() !== "https://" || hasControlOrLoneSurrogate(rawUrl)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || !parsed.hostname) {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "cn" || host.endsWith(".cn")) {
    return false;
  }
  const hostParts = host.split(/[^a-z0-9]+/).filter(Boolean);
  return !hostParts.some((part) => PRC_EXCLUDED_MODEL_TOKENS.has(part));
}

export function isExcludedWorkersAiModelId(
  rawValue: string,
  excludedPrefixes: readonly string[] = REQUIRED_EXCLUDED_MODEL_PREFIXES,
): boolean {
  const lower = String(rawValue || "").trim().toLowerCase();
  if (!lower) return true;
  for (const prefix of REQUIRED_EXCLUDED_MODEL_PREFIXES) {
    if (lower.startsWith(prefix)) return true;
  }
  for (const prefix of excludedPrefixes) {
    const clean = String(prefix || "").trim().toLowerCase();
    if (clean && lower.startsWith(clean)) return true;
  }
  const parts = lower.split(/[^a-z0-9]+/).filter(Boolean);
  return parts.some((part) => PRC_EXCLUDED_MODEL_TOKENS.has(part));
}

export function getWorkersAiModel(id: string): WorkersAiModelEntry | null {
  if (typeof id !== "string") return null;
  const clean = id.trim().toLowerCase();
  if (!clean || hasControlOrLoneSurrogate(id)) return null;
  return MODEL_BY_ID.get(clean) ?? null;
}

export function validateWorkersAiModelId(id: string): WorkersAiModelEntry {
  if (typeof id !== "string") {
    throw new TypeError("Workers AI model ID must be a non-empty string");
  }
  const trimmed = id.trim();
  if (!trimmed || hasControlOrLoneSurrogate(id)) {
    throw new TypeError("Workers AI model ID must be a non-empty string without control characters or lone surrogates");
  }
  if (isExcludedWorkersAiModelId(trimmed, WORKERS_AI_REGISTRY.excludedPrefixes)) {
    throw new TypeError(`Excluded PRC Workers AI model ID: ${trimmed}`);
  }
  const model = getWorkersAiModel(trimmed);
  if (!model) {
    throw new TypeError(`Unknown Workers AI catalog model ID: ${trimmed}`);
  }
  return model;
}

export function validateWorkersAiRegistry(
  registry: WorkersAiRegistry = WORKERS_AI_REGISTRY,
): { modelCount: number; checkedAt: string; freeNeuronsPerDay: number } {
  if (!registry || typeof registry !== "object" || Array.isArray(registry)) {
    throw new TypeError("Workers AI registry must be an object");
  }
  if (!registry.schemaVersion || hasControlOrLoneSurrogate(registry.schemaVersion)) {
    throw new TypeError("Workers AI schemaVersion must be a valid string");
  }
  if (!DATE_RE.test(registry.checkedAt)) {
    throw new TypeError("Workers AI checkedAt must use YYYY-MM-DD");
  }
  if (registry.provider !== "cloudflare-workers-ai") {
    throw new TypeError(`Invalid Workers AI provider: ${String(registry.provider)}`);
  }
  if (registry.freeTier.neuronsPerDay !== 10_000) {
    throw new TypeError("Workers AI freeTier.neuronsPerDay must be 10000");
  }
  if (registry.freeTier.resetUtc !== "00:00" || registry.freeTier.quotaExhaustedStatus !== 429 || registry.freeTier.costUsd !== 0) {
    throw new TypeError("Workers AI freeTier specification mismatch");
  }
  if (!isSafeHttpsUrl(registry.freeTier.docUrl)) {
    throw new TypeError("Workers AI freeTier.docUrl must be a safe non-PRC https:// URL");
  }
  for (const requiredPrefix of REQUIRED_EXCLUDED_MODEL_PREFIXES) {
    if (!registry.excludedPrefixes.includes(requiredPrefix)) {
      throw new TypeError(`Workers AI excludedPrefixes missing required prefix: ${requiredPrefix}`);
    }
  }
  if (!Array.isArray(registry.models) || registry.models.length === 0) {
    throw new TypeError("Workers AI models must be a non-empty array");
  }

  const byId = new Map<string, WorkersAiModelEntry>();
  for (const model of registry.models) {
    const cleanId = model.id.trim().toLowerCase();
    if (!MODEL_ID_RE.test(cleanId) || cleanId.includes("..")) {
      throw new TypeError(`Invalid Workers AI model ID format: ${model.id}`);
    }
    if (
      isExcludedWorkersAiModelId(cleanId, registry.excludedPrefixes) ||
      isExcludedWorkersAiModelId(model.name, registry.excludedPrefixes)
    ) {
      throw new TypeError(`Workers AI model violates non-PRC guardrail: ${model.id}`);
    }
    if (byId.has(cleanId)) {
      throw new TypeError(`Duplicate Workers AI model ID: ${model.id}`);
    }
    if (!VALID_TASKS.has(model.task)) {
      throw new TypeError(`Workers AI model ${model.id} has invalid task: ${model.task}`);
    }
    if (!DATE_RE.test(model.checkedAt) || !isSafeHttpsUrl(model.docUrl)) {
      throw new TypeError(`Workers AI model ${model.id} has invalid checkedAt or docUrl`);
    }
    byId.set(cleanId, model);
  }

  for (const [task, modelId] of Object.entries(registry.defaultModelIds)) {
    const resolved = byId.get(modelId.trim().toLowerCase());
    if (!resolved || resolved.task !== task) {
      throw new TypeError(`Workers AI defaultModelIds.${task} references unknown or mismatched model: ${modelId}`);
    }
  }

  return {
    modelCount: registry.models.length,
    checkedAt: registry.checkedAt,
    freeNeuronsPerDay: registry.freeTier.neuronsPerDay,
  };
}
