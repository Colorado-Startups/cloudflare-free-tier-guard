// SPDX-License-Identifier: Apache-2.0
// Atomic D1 $0 spend caps, SSE usage settlement, and metered Workers AI binding wrapper.
// Zero node:* imports: compatible with Cloudflare Workers (workerd) and Node >=24.

import { isExcludedWorkersAiModelId } from "./catalog.js";
import {
  DEFAULT_SAFE_DAILY_NEURON_CAP,
  IMAGE_MODEL_NEURON_RATES,
  WORKERS_AI_FREE_NEURONS,
  abandonedNeurons,
  responseUsageNeurons,
  secondsUntilUtcMidnight,
  usageNeurons,
  utcDayPeriod,
  worstCaseNeurons,
} from "./neurons.js";

export const SPEND_COUNTERS_MIGRATION_SQL =
  "CREATE TABLE IF NOT EXISTS spend_counters (" +
  "meter TEXT NOT NULL, " +
  "period TEXT NOT NULL, " +
  "used INTEGER NOT NULL DEFAULT 0, " +
  "PRIMARY KEY (meter, period)" +
  ");";

export interface D1ResultLike<T = unknown> {
  readonly results?: readonly T[] | undefined;
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = unknown>(colName?: string): Promise<T | null>;
  run(): Promise<unknown>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = unknown>(statements: D1PreparedStatementLike[]): Promise<D1ResultLike<T>[]>;
}

export type WaitUntil = (promise: Promise<unknown>) => void;

export interface BudgetExhaustedDetails {
  readonly meter: string;
  readonly period: string;
  readonly requested: number;
  readonly limit: number;
  readonly retryAfterSeconds: number;
}

export class BudgetExhaustedError extends Error {
  override readonly name = "BudgetExhaustedError";
  readonly meter: string;
  readonly period: string;
  readonly requested: number;
  readonly limit: number;
  readonly retryAfterSeconds: number;

  constructor(details: BudgetExhaustedDetails) {
    super(`Budget exhausted for ${details.meter} (${details.period})`);
    this.meter = details.meter;
    this.period = details.period;
    this.requested = details.requested;
    this.limit = details.limit;
    this.retryAfterSeconds = details.retryAfterSeconds;
  }
}

export class ModelRefusedError extends Error {
  override readonly name = "ModelRefusedError";
  readonly reason: string;

  constructor(reason: string) {
    super(`Workers AI call refused: ${reason}`);
    this.reason = reason;
  }
}

export interface D1BudgetReservation {
  readonly meter: string;
  readonly period: string;
  readonly amount: number;
  readonly limit: number;
}

export interface D1BudgetAdjustment {
  readonly meter: string;
  readonly period: string;
  readonly delta: number;
}

function ceilNonNegativeAmount(amount: number): number | null {
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) {
    return null;
  }
  const rounded = Math.ceil(amount);
  return Number.isSafeInteger(rounded) ? rounded : null;
}

function floorNonNegativeLimit(limit: number): number | null {
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit < 0) {
    return null;
  }
  const rounded = Math.floor(limit);
  return Number.isSafeInteger(rounded) ? rounded : null;
}

/**
 * Single-statement atomic D1 reservation. Returns true only when `used + amount <= limit`.
 * Fails closed (false) on invalid amounts, non-positive limits, or amounts exceeding limit.
 */
export async function reserveD1Budget(
  db: D1DatabaseLike,
  input: D1BudgetReservation,
): Promise<boolean> {
  const n = ceilNonNegativeAmount(input.amount);
  const limit = floorNonNegativeLimit(input.limit);
  if (n === null || limit === null || n <= 0 || limit <= 0 || n > limit) {
    return false;
  }
  const row = await db
    .prepare(
      "INSERT INTO spend_counters (meter, period, used) VALUES (?1, ?2, ?3) " +
        "ON CONFLICT (meter, period) DO UPDATE SET used = used + ?3 WHERE used + ?3 <= ?4 " +
        "RETURNING used",
    )
    .bind(input.meter, input.period, n, limit)
    .first<{ used: number }>();
  return row !== null;
}

/**
 * Maximum number of distinct `(meter, period)` entries accepted by a single
 * atomic `reserveD1BudgetAll` call. Larger batches fail closed without
 * chunking into independently committed reservations.
 */
export const MAX_D1_BUDGET_RESERVATION_METERS = 100;

/**
 * Atomically reserves multiple meters inside one D1 statement (1 bound JSON parameter).
 * Evaluates missing counters as `0` and inserts/updates zero rows when the gate rejects.
 * Either every meter succeeds or none is modified.
 */
export async function reserveD1BudgetAll(
  db: D1DatabaseLike,
  items: readonly D1BudgetReservation[],
): Promise<boolean> {
  if (items.length === 0) return false;
  const merged = new Map<string, { meter: string; period: string; amount: number; limit: number }>();
  for (const item of items) {
    const n = ceilNonNegativeAmount(item.amount);
    const limit = floorNonNegativeLimit(item.limit);
    if (n === null || limit === null || n <= 0 || limit <= 0) {
      return false;
    }
    const key = JSON.stringify([item.meter, item.period]);
    const existing = merged.get(key);
    if (existing) {
      const nextAmount = existing.amount + n;
      if (!Number.isSafeInteger(nextAmount)) return false;
      existing.amount = nextAmount;
      existing.limit = Math.min(existing.limit, limit);
    } else {
      merged.set(key, { meter: item.meter, period: item.period, amount: n, limit });
    }
  }

  const rows = [...merged.values()];
  if (rows.length > MAX_D1_BUDGET_RESERVATION_METERS) {
    return false;
  }
  if (rows.some((r) => r.amount > r.limit)) {
    return false;
  }
  if (rows.length === 1) {
    return reserveD1Budget(db, rows[0]!);
  }

  const payload = JSON.stringify(
    rows.map((r) => ({ m: r.meter, p: r.period, a: r.amount, l: r.limit })),
  );
  const reserveSql =
    "WITH req(meter, period, amount, lim) AS (" +
    "SELECT CAST(json_extract(value, '$.m') AS TEXT), " +
    "CAST(json_extract(value, '$.p') AS TEXT), " +
    "CAST(json_extract(value, '$.a') AS INTEGER), " +
    "CAST(json_extract(value, '$.l') AS INTEGER) " +
    "FROM json_each(?1)" +
    "), " +
    "gate AS MATERIALIZED (" +
    "SELECT CASE WHEN NOT EXISTS (" +
    "SELECT 1 FROM req r " +
    "LEFT JOIN spend_counters s ON s.meter = r.meter AND s.period = r.period " +
    "WHERE COALESCE(s.used, 0) > r.lim - r.amount" +
    ") THEN 1 ELSE 0 END AS allowed" +
    ") " +
    "INSERT INTO spend_counters (meter, period, used) " +
    "SELECT r.meter, r.period, r.amount FROM req r WHERE (SELECT allowed FROM gate) = 1 " +
    "ON CONFLICT (meter, period) DO UPDATE SET used = spend_counters.used + excluded.used " +
    "RETURNING meter, period, used";

  const results = await db.batch<{ meter: string; period: string; used: number }>([
    db.prepare(reserveSql).bind(payload),
  ]);
  const updated = results[0];
  return (updated?.results?.length ?? 0) === rows.length;
}

export async function adjustD1Budget(
  db: D1DatabaseLike,
  input: D1BudgetAdjustment,
): Promise<void> {
  if (typeof input.delta !== "number" || !Number.isFinite(input.delta) || input.delta === 0) {
    return;
  }
  const rounded = Math.round(input.delta);
  if (!Number.isSafeInteger(rounded) || rounded === 0) {
    return;
  }
  await db
    .prepare("UPDATE spend_counters SET used = MAX(0, used + ?3) WHERE meter = ?1 AND period = ?2")
    .bind(input.meter, input.period, rounded)
    .run();
}

export async function getD1BudgetUsed(
  db: D1DatabaseLike,
  input: { readonly meter: string; readonly period: string },
): Promise<number> {
  const row = await db
    .prepare("SELECT used FROM spend_counters WHERE meter = ?1 AND period = ?2")
    .bind(input.meter, input.period)
    .first<{ used: number }>();
  return row?.used ?? 0;
}

export interface StreamUsageRead {
  usage: unknown;
  frames: number;
  chars: number;
}

const DELTA_TEXT_RE = /"(?:(?:reasoning_)?content|response)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;

/**
 * Zero-copy SSE stream wrapper capturing usage metadata, frame count, and output chars.
 * Cancels upstream immediately on reader cancel and invokes `onCancel` (via `waitUntil` if provided).
 */
export function tapSseUsage(
  stream: ReadableStream<Uint8Array>,
  handlers: {
    onEnd: (read: StreamUsageRead) => Promise<void>;
    onCancel: (read: StreamUsageRead) => Promise<void>;
  },
  waitUntil?: WaitUntil,
): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const read: StreamUsageRead = { usage: null, frames: 0, chars: 0 };
  let buffer = "";
  let settled = false;

  const scan = (line: string): void => {
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") return;
    read.frames += 1;
    for (const match of payload.matchAll(DELTA_TEXT_RE)) {
      read.chars += match[1]!.length;
    }
    if (!payload.includes('"usage"')) return;
    try {
      const frame = JSON.parse(payload) as { usage?: unknown } | null;
      if (frame?.usage && typeof frame.usage === "object") {
        read.usage = frame.usage;
      }
    } catch {
      // Ignore non-JSON SSE data frames.
    }
  };

  const take = (chunk?: Uint8Array): void => {
    buffer += chunk ? decoder.decode(chunk, { stream: true }) : decoder.decode();
    const lines = buffer.split("\n");
    buffer = chunk ? (lines.pop() ?? "") : "";
    for (const line of lines) scan(line);
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (settled) {
        return;
      }
      if (!done) {
        take(value);
        controller.enqueue(value);
        return;
      }
      settled = true;
      take();
      await handlers.onEnd(read);
      controller.close();
    },
    cancel(reason) {
      const shouldSettle = !settled;
      settled = true;
      const settle = (async () => {
        await reader.cancel(reason).catch(() => undefined);
        if (shouldSettle) {
          await handlers.onCancel(read);
        }
      })().catch((err: unknown) => {
        console.error("spend_cancel_failed", err instanceof Error ? err.name : typeof err);
      });
      waitUntil?.(settle);
      return settle;
    },
  });
}

const REFUSED_UNBILLED_CODES = new Set([3006, 3036, 3040, 3042, 5016]);
const MAX_IMAGE_MULTIPART_BYTES = 65_536;
const ALLOWED_IMAGE_MULTIPART_FIELDS = new Set([
  "prompt",
  "width",
  "height",
  "steps",
  "seed",
  "guidance",
  "negative_prompt",
]);

function abortErrorFromSignal(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const message =
    typeof signal.reason === "string" && signal.reason.trim()
      ? signal.reason
      : "The operation was aborted.";
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

async function readBoundedStreamBytes(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("multipart payload too large").catch(() => undefined);
        throw new ModelRefusedError("unbounded_multipart");
      }
      chunks.push(value);
    }
  } catch (err) {
    await reader.cancel().catch(() => undefined);
    throw err;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function inspectImageMultipart(
  model: string,
  input: unknown,
): Promise<{ hold: number; forwardInput: unknown; cancelForward: () => Promise<void> } | null> {
  if (!Object.hasOwn(IMAGE_MODEL_NEURON_RATES, model) || !isPlainRecord(input)) {
    return null;
  }
  if (!("multipart" in input) || input.multipart === undefined) {
    return null;
  }
  for (const key of Object.keys(input)) {
    if (key !== "multipart" && input[key] !== undefined) {
      throw new ModelRefusedError(`Workers AI image payload field "${key}" cannot be combined with multipart`);
    }
  }
  const multipart = input.multipart;
  if (!isPlainRecord(multipart)) {
    throw new ModelRefusedError("Workers AI image multipart payload must be a plain object");
  }
  const body = multipart.body;
  const contentType = multipart.contentType;
  if (
    typeof ReadableStream === "undefined" ||
    !(body instanceof ReadableStream) ||
    typeof contentType !== "string" ||
    !/^multipart\/form-data\b/i.test(contentType.trim())
  ) {
    throw new ModelRefusedError("Workers AI image multipart payload must contain a ReadableStream and multipart/form-data contentType");
  }

  let inspectStream: ReadableStream<Uint8Array>;
  let forwardStream: ReadableStream<Uint8Array>;
  try {
    [inspectStream, forwardStream] = (body as ReadableStream<Uint8Array>).tee();
  } catch (err) {
    throw new ModelRefusedError(err instanceof Error ? err.message : "invalid_multipart_stream");
  }
  const cancelForward = async (): Promise<void> => {
    await forwardStream.cancel().catch(() => undefined);
  };

  try {
    const bytes = await readBoundedStreamBytes(inspectStream, MAX_IMAGE_MULTIPART_BYTES);
    const formData = await new Response(bytes, { headers: { "content-type": contentType } }).formData();
    const fields: Record<string, string> = {};
    for (const [key, value] of formData.entries()) {
      if (!ALLOWED_IMAGE_MULTIPART_FIELDS.has(key)) {
        throw new ModelRefusedError(`Workers AI image multipart field "${key}" is not allowed`);
      }
      if (typeof value !== "string") {
        throw new ModelRefusedError(`Workers AI image multipart field "${key}" cannot be binary`);
      }
      if (Object.hasOwn(fields, key)) {
        throw new ModelRefusedError(`Workers AI image multipart field "${key}" must not repeat`);
      }
      fields[key] = value;
    }
    const prompt = fields.prompt;
    if (typeof prompt !== "string" || !prompt.trim()) {
      throw new ModelRefusedError("Workers AI image multipart prompt must be a non-empty string");
    }
    const parseOptDim = (raw: string | undefined, label: string): number | undefined => {
      if (raw === undefined) return undefined;
      if (!/^\d+$/.test(raw)) {
        throw new ModelRefusedError(`Workers AI image multipart ${label} must be a positive integer`);
      }
      const n = Number(raw);
      if (!Number.isSafeInteger(n) || n <= 0) {
        throw new ModelRefusedError(`Workers AI image multipart ${label} must be a positive integer`);
      }
      return n;
    };
    const hold = worstCaseNeurons(model, {
      prompt,
      width: parseOptDim(fields.width, "width"),
      height: parseOptDim(fields.height, "height"),
    });
    return {
      hold,
      forwardInput: { ...input, multipart: { body: forwardStream, contentType } },
      cancelForward,
    };
  } catch (err) {
    await cancelForward();
    if (err instanceof ModelRefusedError) throw err;
    throw new ModelRefusedError(err instanceof Error ? err.message : "invalid_multipart");
  }
}

/**
 * True only when a Workers AI error was refused before execution (no Neurons billed).
 * 5xx, timeouts, aborts, and unknown errors return false so worst-case holds stay intact.
 */
export function isRefusedUnbilledError(error: unknown): boolean {
  const parts: string[] = [];
  if (error instanceof Error) {
    parts.push(error.name, error.message);
  } else if (error && typeof error === "object") {
    const record = error as {
      status?: unknown;
      statusCode?: unknown;
      name?: unknown;
      message?: unknown;
      code?: unknown;
      errors?: unknown;
    };
    if (typeof record.name === "string") parts.push(record.name);
    if (typeof record.message === "string") parts.push(record.message);
    if (Array.isArray(record.errors)) {
      for (const entry of record.errors) {
        if (entry && typeof entry === "object" && typeof (entry as { message?: unknown }).message === "string") {
          parts.push((entry as { message: string }).message);
        }
      }
    }
  } else {
    parts.push(String(error));
  }

  let hasRefusedCode = false;
  if (error && typeof error === "object") {
    const record = error as { status?: unknown; statusCode?: unknown; name?: unknown; code?: unknown; errors?: unknown };
    if (typeof record.status === "number" && record.status >= 500) return false;
    if (typeof record.statusCode === "number" && record.statusCode >= 500) return false;
    if (record.name === "TimeoutError" || record.name === "AbortError") return false;
    if (typeof record.code === "number") {
      if (record.code === 3007 || record.code === 3008 || (record.code >= 500 && record.code <= 599)) return false;
      if (REFUSED_UNBILLED_CODES.has(record.code)) hasRefusedCode = true;
    }
    if (Array.isArray(record.errors)) {
      for (const entry of record.errors) {
        if (!entry || typeof entry !== "object") continue;
        const e = entry as { status?: unknown; statusCode?: unknown; code?: unknown };
        if (typeof e.status === "number" && e.status >= 500) return false;
        if (typeof e.statusCode === "number" && e.statusCode >= 500) return false;
        if (typeof e.code === "number") {
          if (e.code === 3007 || e.code === 3008 || (e.code >= 500 && e.code <= 599)) return false;
          if (REFUSED_UNBILLED_CODES.has(e.code)) hasRefusedCode = true;
        }
      }
    }
  }

  const text = parts.join(" ");
  if (/TimeoutError|AbortError|timed?\s*out|\b(?:3007|3008|5\d{2})\b/i.test(text)) {
    return false;
  }
  return (
    hasRefusedCode ||
    /\b(?:3006|3036|3040|3042|5016|400|401|403|404|405|409|413|415|422|429)\b|capacity|too many requests|rate.?limit/i.test(text)
  );
}

export interface WorkersAiGatewayOptions {
  readonly id: string;
  readonly [key: string]: unknown;
}

export interface ForwardedWorkersAiOptions {
  readonly signal?: AbortSignal | undefined;
  readonly gateway?: WorkersAiGatewayOptions | undefined;
}

export interface ForwardedOptionsConfig {
  readonly allowGateway?: boolean | undefined;
  readonly enforceNonPrc?: boolean | undefined;
}

export function forwardedWorkersAiOptions(
  model: string,
  options?: unknown,
  config: ForwardedOptionsConfig = {},
): ForwardedWorkersAiOptions | undefined {
  if (typeof model !== "string" || !model.startsWith("@cf/")) {
    throw new ModelRefusedError("model");
  }
  const enforceNonPrc = config.enforceNonPrc ?? true;
  if (enforceNonPrc && isExcludedWorkersAiModelId(model)) {
    throw new ModelRefusedError("prc_excluded_model");
  }
  if (options !== undefined && options !== null && (typeof options !== "object" || Array.isArray(options))) {
    throw new ModelRefusedError("options");
  }
  const record = (options ?? {}) as { gateway?: unknown; signal?: unknown };
  let gateway: WorkersAiGatewayOptions | undefined;
  if (record.gateway !== undefined) {
    if (!config.allowGateway) {
      throw new ModelRefusedError("gateway");
    }
    if (
      !isPlainRecord(record.gateway) ||
      typeof record.gateway.id !== "string" ||
      record.gateway.id.trim().length === 0
    ) {
      throw new ModelRefusedError("gateway");
    }
    gateway = { ...record.gateway, id: record.gateway.id };
  }
  const signal = record.signal instanceof AbortSignal ? record.signal : undefined;
  if (signal === undefined && gateway === undefined) {
    return undefined;
  }
  const forwarded: { signal?: AbortSignal; gateway?: WorkersAiGatewayOptions } = {};
  if (signal !== undefined) forwarded.signal = signal;
  if (gateway !== undefined) forwarded.gateway = gateway;
  return forwarded;
}

export interface WorkersAiBindingLike {
  run(model: string, input: unknown, options?: unknown): Promise<unknown>;
}

export interface MeteredWorkersAiOptions {
  readonly dailyNeuronCap?: number | undefined;
  readonly meter?: string | undefined;
  readonly now?: (() => Date) | undefined;
  readonly waitUntil?: WaitUntil | undefined;
  readonly allowGateway?: boolean | undefined;
  readonly enforceNonPrc?: boolean | undefined;
}

/**
 * Wraps `env.AI` with atomic pre-flight D1 Neuron reservation, zero retries,
 * SSE stream settlement, and unbilled-refusal release.
 */
export function createMeteredWorkersAiBinding(
  ai: WorkersAiBindingLike,
  db: D1DatabaseLike,
  options: MeteredWorkersAiOptions = {},
): WorkersAiBindingLike {
  const rawCap = options.dailyNeuronCap ?? DEFAULT_SAFE_DAILY_NEURON_CAP;
  const dailyNeuronCap =
    typeof rawCap === "number" && Number.isSafeInteger(rawCap) && rawCap >= 0
      ? Math.min(rawCap, WORKERS_AI_FREE_NEURONS)
      : 0;
  const meter = options.meter ?? "neurons";
  const now = options.now ?? (() => new Date());
  const waitUntil = options.waitUntil;
  const forwardConfig: ForwardedOptionsConfig = {
    allowGateway: options.allowGateway,
    enforceNonPrc: options.enforceNonPrc,
  };

  return {
    async run(model: string, input: unknown, callOptions?: unknown): Promise<unknown> {
      const forward = forwardedWorkersAiOptions(model, callOptions, forwardConfig);
      if (forward?.signal?.aborted) {
        throw abortErrorFromSignal(forward.signal);
      }
      const current = now();
      const period = utcDayPeriod(current);
      const multipart = await inspectImageMultipart(model, input);
      let hold: number;
      const forwardInput = multipart ? multipart.forwardInput : input;
      if (multipart) {
        hold = multipart.hold;
      } else {
        try {
          hold = worstCaseNeurons(model, input);
        } catch (err) {
          throw new ModelRefusedError(err instanceof Error ? err.message : "unbounded_payload");
        }
      }
      if (forward?.signal?.aborted) {
        await multipart?.cancelForward();
        throw abortErrorFromSignal(forward.signal);
      }
      const reserved = await reserveD1Budget(db, {
        meter,
        period,
        amount: hold,
        limit: dailyNeuronCap,
      });
      if (!reserved) {
        await multipart?.cancelForward();
        throw new BudgetExhaustedError({
          meter,
          period,
          requested: hold,
          limit: dailyNeuronCap,
          retryAfterSeconds: secondsUntilUtcMidnight(current),
        });
      }
      if (forward?.signal?.aborted) {
        await multipart?.cancelForward();
        const release = adjustD1Budget(db, { meter, period, delta: -hold }).catch((settleErr: unknown) => {
          console.error("spend_release_failed", settleErr instanceof Error ? settleErr.name : typeof settleErr);
        });
        waitUntil?.(release);
        await release;
        throw abortErrorFromSignal(forward.signal);
      }

      let result: unknown;
      try {
        result = forward ? await ai.run(model, forwardInput, forward) : await ai.run(model, forwardInput);
      } catch (err) {
        if (isRefusedUnbilledError(err)) {
          await adjustD1Budget(db, { meter, period, delta: -hold }).catch((settleErr: unknown) => {
            console.error("spend_release_failed", settleErr instanceof Error ? settleErr.name : typeof settleErr);
          });
        }
        throw err;
      }

      const settleTo = async (spent: number | null): Promise<void> => {
        if (spent !== null) {
          await adjustD1Budget(db, { meter, period, delta: spent - hold }).catch((settleErr: unknown) => {
            console.error("spend_settle_failed", settleErr instanceof Error ? settleErr.name : typeof settleErr);
          });
        }
      };

      if (
        typeof ReadableStream !== "undefined" &&
        result instanceof ReadableStream &&
        !Object.hasOwn(IMAGE_MODEL_NEURON_RATES, model)
      ) {
        return tapSseUsage(
          result as ReadableStream<Uint8Array>,
          {
            onEnd: (read) => settleTo(usageNeurons(model, read.usage)),
            onCancel: (read) => settleTo(usageNeurons(model, read.usage) ?? abandonedNeurons(model, input, read)),
          },
          waitUntil,
        );
      }

      await settleTo(responseUsageNeurons(model, result));
      return result;
    },
  };
}
