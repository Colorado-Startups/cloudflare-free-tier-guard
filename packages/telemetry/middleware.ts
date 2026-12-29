// SPDX-License-Identifier: Apache-2.0
// Reusable Worker fetch middleware attaching zero-PII RateLimit-* / Retry-After /
// X-Free-Tier-Headroom headers, enforcing free-tier caps with HTTP 429 short-circuits,
// and dispatching non-blocking operator threshold alerts via ctx.waitUntil.
// Zero node:* imports: compatible with Cloudflare Workers (workerd) and Node >=24.

import {
  CLOUDFLARE_FREE_TIER_LIMITS,
  createBudgetExceededResponse,
} from "../core/limits.js";
import {
  reserveD1BudgetAll,
  type D1BudgetReservation,
  type D1DatabaseLike,
  type WaitUntil,
} from "../workers-ai/d1-budget.js";
import {
  DEFAULT_CRITICAL_THRESHOLD_PCT,
  DEFAULT_WARN_THRESHOLD_PCT,
  MAX_SNAPSHOT_METERS,
  SEVERITY_RANK,
  TELEMETRY_SPEND_METERS,
  assertMeterName,
  assertNonNegativeSafeInteger,
  getFreeTierBudgetSnapshot,
  normalizeBudgetMeterSpec,
  periodKeyForKind,
  resolveNow,
  validateThresholds,
  type BudgetMeterSpec,
  type BudgetPeriodKind,
  type BudgetSeverity,
  type FreeTierBudgetSnapshot,
  type FreeTierBudgetSnapshotOptions,
  type MeterBudgetSnapshot,
  type TelemetryModuleName,
} from "./snapshot.js";

const MAX_ALERT_STATE_KEYS = 512;

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export type WorkerFetchHandler<Env = unknown, Ctx extends ExecutionContextLike = ExecutionContextLike> = (
  request: Request,
  env: Env,
  ctx?: Ctx | undefined,
) => Response | Promise<Response>;

export interface MiddlewareRequestMeter {
  readonly meter: string;
  readonly amount?: number | undefined;
  readonly cap: number;
  readonly hardLimit?: number | undefined;
  readonly periodKind?: Exclude<BudgetPeriodKind, "total"> | undefined;
  readonly module?: TelemetryModuleName | undefined;
  readonly unit?: string | undefined;
  readonly warnPct?: number | undefined;
  readonly criticalPct?: number | undefined;
}

export interface BudgetThresholdEvent {
  readonly severity: Exclude<BudgetSeverity, "ok">;
  readonly blocked: boolean;
  readonly blockedMeter: string | null;
  readonly generatedAt: string;
  readonly retryAfterSeconds: number;
  readonly meters: readonly MeterBudgetSnapshot[];
  readonly snapshot: FreeTierBudgetSnapshot;
}

export type ThresholdAlertCallback = (event: BudgetThresholdEvent) => void | Promise<void>;

export interface ApplyBudgetHeadersOptions {
  readonly cacheControl?: boolean | undefined;
  readonly includeHeadroomHeader?: boolean | undefined;
  readonly includeRateLimitHeaders?: boolean | undefined;
  readonly retryAfterSeconds?: number | undefined;
}

export type MiddlewareSnapshotOptions = Omit<
  FreeTierBudgetSnapshotOptions,
  "now" | "warnPct" | "criticalPct"
>;

export interface FreeTierGuardMiddlewareOptions<Env = unknown> {
  readonly db?: D1DatabaseLike | undefined;
  readonly getDb?: ((env: Env) => D1DatabaseLike | null | undefined) | undefined;
  readonly requestMeters?:
    | readonly MiddlewareRequestMeter[]
    | ((request: Request, env: Env) => readonly MiddlewareRequestMeter[])
    | undefined;
  readonly additionalMeters?: readonly BudgetMeterSpec[] | undefined;
  readonly enforceAdditionalMeters?: boolean | undefined;
  readonly snapshotOptions?:
    | MiddlewareSnapshotOptions
    | ((env: Env) => MiddlewareSnapshotOptions)
    | undefined;
  readonly warnPct?: number | undefined;
  readonly criticalPct?: number | undefined;
  readonly now?: (() => Date) | undefined;
  readonly shouldSkip?: ((request: Request, env: Env) => boolean) | undefined;
  readonly cacheControl?: boolean | undefined;
  readonly includeHeadroomHeader?: boolean | undefined;
  readonly includeRateLimitHeaders?: boolean | undefined;
  readonly alertMinSeverity?: Exclude<BudgetSeverity, "ok"> | undefined;
  readonly onlyOnSeverityTransition?: boolean | undefined;
  readonly alertCooldownMs?: number | undefined;
  readonly onThreshold?: ThresholdAlertCallback | undefined;
}

export const DEFAULT_MIDDLEWARE_REQUEST_METERS: readonly MiddlewareRequestMeter[] = Object.freeze([
  Object.freeze({
    meter: TELEMETRY_SPEND_METERS.workersRequests,
    amount: 1,
    cap: CLOUDFLARE_FREE_TIER_LIMITS.workers.requestsPerDaySafeCap,
    hardLimit: CLOUDFLARE_FREE_TIER_LIMITS.workers.requestsPerDay,
    periodKind: "day",
    module: "platform",
    unit: "requests",
  }),
]);

function compareUtilizationDesc(a: MeterBudgetSnapshot, b: MeterBudgetSnapshot): number {
  if (a.cap === 0 && b.cap === 0) return a.remaining - b.remaining;
  if (a.cap === 0) return -1;
  if (b.cap === 0) return 1;
  const lhs = BigInt(a.used) * BigInt(b.cap);
  const rhs = BigInt(b.used) * BigInt(a.cap);
  if (lhs > rhs) return -1;
  if (lhs < rhs) return 1;
  if (a.remaining !== b.remaining) return a.remaining - b.remaining;
  return 0;
}

/**
 * Selects the most constrained meter from a snapshot using severity rank,
 * exact BigInt utilization ratio, and remaining headroom.
 */
export function selectMostConstrainedMeter(
  snapshot: FreeTierBudgetSnapshot,
): MeterBudgetSnapshot | null {
  if (snapshot.meters.length === 0) return null;
  let best = snapshot.meters[0]!;
  for (let i = 1; i < snapshot.meters.length; i += 1) {
    const candidate = snapshot.meters[i]!;
    const rankDiff = SEVERITY_RANK[candidate.severity] - SEVERITY_RANK[best.severity];
    if (rankDiff > 0) {
      best = candidate;
    } else if (rankDiff === 0 && compareUtilizationDesc(candidate, best) < 0) {
      best = candidate;
    }
  }
  return best;
}

/**
 * Formats a strictly ASCII, zero-PII `X-Free-Tier-Headroom` header value.
 */
export function formatFreeTierHeadroomHeader(meter: MeterBudgetSnapshot): string {
  const cleanMeter = assertMeterName(meter.meter, "meter");
  return `meter=${cleanMeter}; remaining=${meter.remaining}; cap=${meter.cap}; pct=${meter.utilizationPct}; severity=${meter.severity}`;
}

/**
 * Clones a Response (skipping WebSocket 101 upgrades) and attaches standard
 * `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `RateLimit-*`,
 * `X-Free-Tier-Headroom`, and optional `Retry-After` headers.
 */
export function applyBudgetHeaders(
  response: Response,
  meter: MeterBudgetSnapshot | null,
  options: ApplyBudgetHeadersOptions = {},
): Response {
  if (response.status === 101) return response;

  const headers = new Headers(response.headers);
  if (options.cacheControl !== false) {
    headers.set("Cache-Control", "no-store");
  }
  headers.set("X-Content-Type-Options", "nosniff");

  if (meter !== null) {
    if (options.includeRateLimitHeaders !== false) {
      headers.set("RateLimit-Limit", String(meter.cap));
      headers.set("RateLimit-Remaining", String(meter.remaining));
      headers.set("RateLimit-Reset", String(meter.resetAfterSeconds));
    }
    if (options.includeHeadroomHeader !== false) {
      headers.set("X-Free-Tier-Headroom", formatFreeTierHeadroomHeader(meter));
    }
    const defaultRetryAfter =
      response.status === 429 || response.status === 503
        ? meter.retryAfterSeconds
        : 0;
    const retryAfter = options.retryAfterSeconds ?? defaultRetryAfter;
    if (retryAfter !== undefined && retryAfter > 0) {
      assertNonNegativeSafeInteger(retryAfter, "retryAfterSeconds");
      headers.set("Retry-After", String(retryAfter));
    }
  } else if (options.retryAfterSeconds !== undefined && options.retryAfterSeconds > 0) {
    assertNonNegativeSafeInteger(options.retryAfterSeconds, "retryAfterSeconds");
    headers.set("Retry-After", String(options.retryAfterSeconds));
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function validateAlertMinSeverity(
  value: unknown,
): Exclude<BudgetSeverity, "ok"> {
  const resolved = value ?? "warn";
  if (resolved !== "warn" && resolved !== "critical" && resolved !== "exhausted") {
    throw new RangeError('alertMinSeverity must be "warn", "critical", or "exhausted"');
  }
  return resolved;
}

interface NormalizedRequestMeter {
  readonly spec: BudgetMeterSpec;
  readonly amount: number;
  readonly periodKind: Exclude<BudgetPeriodKind, "total">;
}

function normalizeRequestMeters(
  rawMeters: readonly MiddlewareRequestMeter[],
  thresholds: { readonly warnPct: number; readonly criticalPct: number },
): NormalizedRequestMeter[] {
  if (!Array.isArray(rawMeters)) {
    throw new RangeError("requestMeters must be an array");
  }
  const out: NormalizedRequestMeter[] = [];
  for (const item of rawMeters) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new RangeError("requestMeter entry must be a non-null object");
    }
    const periodKind = item.periodKind ?? "day";
    if (periodKind !== "day" && periodKind !== "month") {
      throw new RangeError(`requestMeter periodKind(${String(item.meter)}) must be "day" or "month"`);
    }
    const amount = assertNonNegativeSafeInteger(item.amount ?? 1, `amount(${String(item.meter)})`);
    const spec: BudgetMeterSpec = {
      meter: item.meter,
      cap: item.cap,
      hardLimit: item.hardLimit,
      periodKind,
      module: item.module ?? "platform",
      unit: item.unit ?? "requests",
      source: "spend_counters",
      warnPct: item.warnPct,
      criticalPct: item.criticalPct,
    };
    normalizeBudgetMeterSpec(spec, thresholds);
    out.push({ spec, amount, periodKind });
  }
  return out;
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= MAX_ALERT_STATE_KEYS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function dispatchThresholdAlert(
  callback: ThresholdAlertCallback | undefined,
  event: BudgetThresholdEvent,
  waitUntil?: WaitUntil,
): void {
  if (typeof callback !== "function") return;
  let promise: Promise<unknown>;
  try {
    promise = Promise.resolve(callback(event));
  } catch {
    return;
  }
  const safe = promise.catch(() => undefined);
  if (typeof waitUntil === "function") {
    waitUntil(safe);
  }
}

function mergeMonitoredSpecs(
  requestSpecs: readonly BudgetMeterSpec[],
  additionalSpecs: readonly BudgetMeterSpec[],
  now: Date,
): BudgetMeterSpec[] {
  const merged: BudgetMeterSpec[] = [];
  const indexByKey = new Map<string, number>();
  for (const spec of [...requestSpecs, ...additionalSpecs]) {
    const period = periodKeyForKind(spec.periodKind ?? "day", now);
    const key = JSON.stringify([spec.meter, period]);
    const existingIdx = indexByKey.get(key);
    if (existingIdx !== undefined) {
      const existing = merged[existingIdx]!;
      const existingHardLimit = existing.hardLimit ?? existing.cap;
      const specHardLimit = spec.hardLimit ?? spec.cap;
      merged[existingIdx] = {
        ...existing,
        cap: Math.min(existing.cap, spec.cap),
        hardLimit: Math.min(existingHardLimit, specHardLimit),
        warnPct:
          existing.warnPct !== undefined && spec.warnPct !== undefined
            ? Math.min(existing.warnPct, spec.warnPct)
            : (existing.warnPct ?? spec.warnPct),
        criticalPct:
          existing.criticalPct !== undefined && spec.criticalPct !== undefined
            ? Math.min(existing.criticalPct, spec.criticalPct)
            : (existing.criticalPct ?? spec.criticalPct),
      };
      continue;
    }
    indexByKey.set(key, merged.length);
    merged.push(spec);
  }
  if (merged.length > MAX_SNAPSHOT_METERS) {
    throw new RangeError(`Combined monitored meters exceed ${MAX_SNAPSHOT_METERS}`);
  }
  return merged;
}

function resolveWaitUntil<Ctx extends ExecutionContextLike>(ctx?: Ctx): WaitUntil | undefined {
  if (!ctx || typeof ctx.waitUntil !== "function") return undefined;
  return (promise: Promise<unknown>) => ctx.waitUntil(promise);
}

/**
 * Wraps a Worker `fetch` handler with atomic D1 request reservations, optional
 * multi-module headroom monitoring, hardened HTTP 429 short-circuits, standard
 * `RateLimit-*` / `X-Free-Tier-Headroom` / `Retry-After` headers, and
 * non-blocking zero-PII `onThreshold` alerts via `ctx.waitUntil`.
 */
export function createFreeTierGuardMiddleware<
  Env = unknown,
  Ctx extends ExecutionContextLike = ExecutionContextLike,
>(
  options: FreeTierGuardMiddlewareOptions<Env> = {},
): (handler: WorkerFetchHandler<Env, Ctx>) => WorkerFetchHandler<Env, Ctx> {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new RangeError("options must be a non-null object");
  }

  const thresholds = validateThresholds(
    options.warnPct ?? DEFAULT_WARN_THRESHOLD_PCT,
    options.criticalPct ?? DEFAULT_CRITICAL_THRESHOLD_PCT,
  );
  const alertMinSeverity = validateAlertMinSeverity(options.alertMinSeverity);
  const alertCooldownMs = assertNonNegativeSafeInteger(
    options.alertCooldownMs ?? 0,
    "alertCooldownMs",
  );
  const onlyOnSeverityTransition = options.onlyOnSeverityTransition === true;
  const enforceAdditionalMeters = options.enforceAdditionalMeters === true;
  const nowFn = options.now ?? (() => new Date());

  const staticRequestMeters =
    typeof options.requestMeters === "function"
      ? null
      : normalizeRequestMeters(
          options.requestMeters ?? DEFAULT_MIDDLEWARE_REQUEST_METERS,
          thresholds,
        );
  const additionalMeters = options.additionalMeters ?? [];
  if (!Array.isArray(additionalMeters)) {
    throw new RangeError("additionalMeters must be an array");
  }
  for (const spec of additionalMeters) {
    normalizeBudgetMeterSpec(spec, thresholds);
  }
  if (
    staticRequestMeters !== null &&
    staticRequestMeters.length === 0 &&
    additionalMeters.length === 0
  ) {
    throw new RangeError("Configure at least one requestMeter or additionalMeter");
  }

  const needsStaticDb =
    staticRequestMeters !== null && staticRequestMeters.length > 0 ||
    additionalMeters.some((m) => (m.source ?? "spend_counters") === "spend_counters");
  if (needsStaticDb && !options.db && typeof options.getDb !== "function") {
    throw new RangeError("Provide options.db or options.getDb for D1-backed meters");
  }

  const emittedSeverityByKey = new Map<string, BudgetSeverity>();
  const lastAlertMsByKey = new Map<string, number>();

  function filterAlertMeters(
    snapshot: FreeTierBudgetSnapshot,
    nowMs: number,
  ): MeterBudgetSnapshot[] {
    const minRank = SEVERITY_RANK[alertMinSeverity];
    const qualifying: MeterBudgetSnapshot[] = [];

    for (const meter of snapshot.meters) {
      const rank = SEVERITY_RANK[meter.severity];
      if (rank < minRank) continue;
      const key = `${meter.meter}\u0000${meter.period}`;
      if (onlyOnSeverityTransition) {
        const prev = emittedSeverityByKey.get(key);
        if (prev !== undefined && rank <= SEVERITY_RANK[prev]) {
          continue;
        }
      }
      if (alertCooldownMs > 0) {
        const lastMs = lastAlertMsByKey.get(key);
        if (lastMs !== undefined && nowMs - lastMs < alertCooldownMs) {
          continue;
        }
      }
      qualifying.push(meter);
    }

    for (const meter of qualifying) {
      const key = `${meter.meter}\u0000${meter.period}`;
      if (onlyOnSeverityTransition) {
        setBoundedMap(emittedSeverityByKey, key, meter.severity);
      }
      if (alertCooldownMs > 0) {
        setBoundedMap(lastAlertMsByKey, key, nowMs);
      }
    }
    return qualifying;
  }

  function filterBlockedAlertMeters(
    meters: readonly MeterBudgetSnapshot[],
    nowMs: number,
  ): MeterBudgetSnapshot[] {
    const qualifying: MeterBudgetSnapshot[] = [];
    for (const meter of meters) {
      const key = `${meter.meter}\u0000${meter.period}\u0000blocked`;
      if (onlyOnSeverityTransition) {
        const prev = emittedSeverityByKey.get(key);
        if (prev === "exhausted") {
          continue;
        }
      }
      if (alertCooldownMs > 0) {
        const lastMs = lastAlertMsByKey.get(key);
        if (lastMs !== undefined && nowMs - lastMs < alertCooldownMs) {
          continue;
        }
      }
      qualifying.push(meter);
    }
    for (const meter of qualifying) {
      const key = `${meter.meter}\u0000${meter.period}\u0000blocked`;
      if (onlyOnSeverityTransition) {
        setBoundedMap(emittedSeverityByKey, key, "exhausted");
      }
      if (alertCooldownMs > 0) {
        setBoundedMap(lastAlertMsByKey, key, nowMs);
      }
    }
    return qualifying;
  }

  const headerOpts = {
    cacheControl: options.cacheControl,
    includeHeadroomHeader: options.includeHeadroomHeader,
    includeRateLimitHeaders: options.includeRateLimitHeaders,
  };

  return (handler: WorkerFetchHandler<Env, Ctx>): WorkerFetchHandler<Env, Ctx> => {
    if (typeof handler !== "function") {
      throw new RangeError("handler must be a function");
    }

    return async (request: Request, env: Env, ctx?: Ctx): Promise<Response> => {
      if (options.shouldSkip?.(request, env)) {
        return handler(request, env, ctx);
      }

      const now = resolveNow(nowFn());
      const waitUntil = resolveWaitUntil(ctx);
      const db = options.getDb ? (options.getDb(env) ?? null) : (options.db ?? null);
      const snapOpts =
        typeof options.snapshotOptions === "function"
          ? options.snapshotOptions(env)
          : (options.snapshotOptions ?? {});
      const resolvedSnapOpts: FreeTierBudgetSnapshotOptions = {
        ...snapOpts,
        now,
        warnPct: thresholds.warnPct,
        criticalPct: thresholds.criticalPct,
      };

      const requestMeters =
        staticRequestMeters ??
        normalizeRequestMeters(
          (options.requestMeters as (req: Request, e: Env) => readonly MiddlewareRequestMeter[])(
            request,
            env,
          ),
          thresholds,
        );
      if (requestMeters.length === 0 && additionalMeters.length === 0) {
        throw new RangeError("Configure at least one requestMeter or additionalMeter");
      }

      // Check enforced additional meters BEFORE charging requestMeters so an
      // already-exhausted dependency never burns request quota.
      if (enforceAdditionalMeters && additionalMeters.length > 0) {
        const preSnapshot = await getFreeTierBudgetSnapshot(db, additionalMeters, resolvedSnapOpts);
        if (preSnapshot.exhausted) {
          const blocking = selectMostConstrainedMeter(preSnapshot)!;
          const retryAfter = blocking.retryAfterSeconds > 0 ? blocking.retryAfterSeconds : blocking.resetAfterSeconds;
          const exhaustedMeters = preSnapshot.meters.filter((m) => m.severity === "exhausted");
          const qualifyingBlocked = filterBlockedAlertMeters(exhaustedMeters, now.getTime());
          if (qualifyingBlocked.length > 0) {
            dispatchThresholdAlert(
              options.onThreshold,
              {
                severity: "exhausted",
                blocked: true,
                blockedMeter: blocking.meter,
                generatedAt: preSnapshot.generatedAt,
                retryAfterSeconds: retryAfter,
                meters: qualifyingBlocked,
                snapshot: preSnapshot,
              },
              waitUntil,
            );
          }
          return applyBudgetHeaders(
            createBudgetExceededResponse(blocking.meter, { retryAfterSeconds: retryAfter }),
            blocking,
            { ...headerOpts, retryAfterSeconds: retryAfter },
          );
        }
      }

      const positiveReservations: D1BudgetReservation[] = [];
      const amountByMeterKey = new Map<string, number>();
      const zeroAmountKeys = new Set<string>();

      for (const reqMeter of requestMeters) {
        const period = periodKeyForKind(reqMeter.periodKind, now);
        const key = JSON.stringify([reqMeter.spec.meter, period]);
        amountByMeterKey.set(key, (amountByMeterKey.get(key) ?? 0) + reqMeter.amount);
        if (reqMeter.amount > 0) {
          positiveReservations.push({
            meter: reqMeter.spec.meter,
            period,
            amount: reqMeter.amount,
            limit: reqMeter.spec.cap,
          });
        } else {
          zeroAmountKeys.add(key);
        }
      }

      let allowed = true;
      if (positiveReservations.length > 0) {
        if (!db) {
          throw new RangeError("db is required to enforce requestMeters");
        }
        allowed = await reserveD1BudgetAll(db, positiveReservations);
      }

      const monitoredSpecs = mergeMonitoredSpecs(
        requestMeters.map((m) => m.spec),
        additionalMeters,
        now,
      );
      const snapshot = await getFreeTierBudgetSnapshot(db, monitoredSpecs, resolvedSnapOpts);

      if (allowed && zeroAmountKeys.size > 0) {
        for (const meter of snapshot.meters) {
          const key = JSON.stringify([meter.meter, meter.period]);
          if (zeroAmountKeys.has(key) && meter.used > meter.cap) {
            allowed = false;
            break;
          }
        }
      }

      if (!allowed) {
        const blocking =
          snapshot.meters.find((m) => {
            const key = JSON.stringify([m.meter, m.period]);
            const reqAmount = amountByMeterKey.get(key) ?? 0;
            return reqAmount > 0 ? m.used + reqAmount > m.cap : zeroAmountKeys.has(key) && m.used > m.cap;
          }) ??
          selectMostConstrainedMeter(snapshot)!;

        const retryAfter =
          blocking.retryAfterSeconds > 0
            ? blocking.retryAfterSeconds
            : blocking.resetAfterSeconds;
        const alertMeters = snapshot.meters.filter(
          (m) => m.severity === "exhausted" || m.meter === blocking.meter,
        );
        const qualifyingBlocked = filterBlockedAlertMeters(alertMeters, now.getTime());
        if (qualifyingBlocked.length > 0) {
          dispatchThresholdAlert(
            options.onThreshold,
            {
              severity: "exhausted",
              blocked: true,
              blockedMeter: blocking.meter,
              generatedAt: snapshot.generatedAt,
              retryAfterSeconds: retryAfter,
              meters: qualifyingBlocked,
              snapshot,
            },
            waitUntil,
          );
        }
        return applyBudgetHeaders(
          createBudgetExceededResponse(blocking.meter, { retryAfterSeconds: retryAfter }),
          blocking,
          { ...headerOpts, retryAfterSeconds: retryAfter },
        );
      }

      if (options.onThreshold) {
        const qualifying = filterAlertMeters(snapshot, now.getTime());
        if (qualifying.length > 0) {
          let eventSeverity: Exclude<BudgetSeverity, "ok"> = qualifying[0]!.severity as Exclude<
            BudgetSeverity,
            "ok"
          >;
          for (let i = 1; i < qualifying.length; i += 1) {
            const s = qualifying[i]!.severity as Exclude<BudgetSeverity, "ok">;
            if (SEVERITY_RANK[s] > SEVERITY_RANK[eventSeverity]) {
              eventSeverity = s;
            }
          }
          dispatchThresholdAlert(
            options.onThreshold,
            {
              severity: eventSeverity,
              blocked: false,
              blockedMeter: null,
              generatedAt: snapshot.generatedAt,
              retryAfterSeconds: snapshot.retryAfterSeconds,
              meters: qualifying,
              snapshot,
            },
            waitUntil,
          );
        }
      }

      const response = await handler(request, env, ctx);
      return applyBudgetHeaders(response, selectMostConstrainedMeter(snapshot), headerOpts);
    };
  };
}
