// SPDX-License-Identifier: Apache-2.0
// Reusable Worker fetch middleware for atomic free-tier caps, headroom headers,
// and non-blocking zero-PII threshold alerts.
// Zero node:* imports: compatible with Cloudflare Workers (workerd) and Node >=24.

import { createBudgetExceededResponse } from "../core/limits.js";
import { applySecurityHeaders } from "../edge/headers.js";
import {
  MAX_D1_BUDGET_RESERVATION_METERS,
  type D1DatabaseLike,
} from "../workers-ai/d1-budget.js";
import {
  SEVERITY_RANK,
  evaluateBudgetMeterSnapshot,
  formatHeadroomHeader,
  getFreeTierBudgetSnapshot,
  normalizeBudgetThresholds,
  resolveMeterPeriod,
  resolveMeterWindow,
  resolveTelemetryNow,
  selectTightestBudgetMeter,
  validateTelemetryMeterName,
  type BudgetMeterSnapshot,
  type BudgetMeterWindow,
  type BudgetThresholds,
} from "./snapshot.js";

const MAX_DEDUPE_KEYS = 1_024;

export interface WorkerExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export type WorkerFetchHandler<Env = unknown, Ctx extends WorkerExecutionContextLike = WorkerExecutionContextLike> = (
  request: Request,
  env: Env,
  ctx: Ctx,
) => Response | Promise<Response>;

export interface MiddlewareMeterReservation {
  readonly meter: string;
  readonly cap: number;
  readonly amount?: number | undefined;
  readonly window?: BudgetMeterWindow | undefined;
  readonly period?: string | undefined;
  readonly thresholds?: BudgetThresholds | undefined;
}

export type BudgetAlertSeverity = "warn" | "critical" | "exhausted";

export interface BudgetThresholdEvent {
  readonly meter: string;
  readonly window: BudgetMeterWindow;
  readonly period: string;
  readonly used: number;
  readonly cap: number;
  readonly remaining: number;
  readonly utilizationPct: number;
  readonly severity: BudgetAlertSeverity;
  readonly retryAfterSeconds: number;
  readonly blocked: boolean;
  readonly timestamp: string;
}

export interface FreeTierGuardMiddlewareOptions<
  Env = unknown,
  Ctx extends WorkerExecutionContextLike = WorkerExecutionContextLike,
> {
  readonly getDb: (env: Env) => D1DatabaseLike;
  readonly meters:
    | readonly MiddlewareMeterReservation[]
    | ((
        request: Request,
        env: Env,
        ctx: Ctx,
      ) =>
        | readonly MiddlewareMeterReservation[]
        | Promise<readonly MiddlewareMeterReservation[]>);
  readonly thresholds?: BudgetThresholds | undefined;
  readonly minAlertSeverity?: BudgetAlertSeverity | undefined;
  readonly alertDedupeWindowMs?: number | undefined;
  readonly includeRateLimitHeaders?: boolean | undefined;
  readonly includeHeadroomHeader?: boolean | undefined;
  readonly enforceNoStore?: boolean | undefined;
  readonly onThreshold?: ((event: BudgetThresholdEvent) => void | Promise<void>) | undefined;
  readonly now?: (() => Date) | undefined;
}

interface MergedMeterReservation {
  readonly key: string;
  readonly meter: string;
  readonly window: BudgetMeterWindow;
  readonly period: string;
  amount: number;
  cap: number;
  thresholds: { readonly warnPct: number; readonly criticalPct: number };
}

const ATOMIC_RESERVE_SQL =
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

function assertNonNegativeSafeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

function assertObjectInput(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RangeError(`${label} must be a non-null object`);
  }
  return value as Record<string, unknown>;
}

function meterPeriodKey(meter: string, period: string): string {
  return JSON.stringify([meter, period]);
}

function isAlertSeverity(value: unknown): value is BudgetAlertSeverity {
  return value === "warn" || value === "critical" || value === "exhausted";
}

function guardUnavailableResponse(): Response {
  return applySecurityHeaders(
    new Response(
      JSON.stringify({
        error: "budget_guard_unavailable",
        message: "Free-tier budget guard unavailable.",
      }),
      {
        status: 503,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "Retry-After": "60",
        },
      },
    ),
    { cacheControl: "no-store" },
  );
}

function applyBudgetHeaders(
  headers: Headers,
  tightest: BudgetMeterSnapshot | null,
  options: {
    readonly includeRateLimitHeaders: boolean;
    readonly includeHeadroomHeader: boolean;
    readonly enforceNoStore: boolean;
  },
): void {
  if (options.enforceNoStore) {
    headers.set("Cache-Control", "no-store");
  }
  if (!tightest) {
    return;
  }
  if (options.includeRateLimitHeaders) {
    headers.set("RateLimit-Limit", String(tightest.cap));
    headers.set("RateLimit-Remaining", String(tightest.remaining));
    headers.set("RateLimit-Reset", String(tightest.retryAfterSeconds));
  }
  if (options.includeHeadroomHeader) {
    headers.set("X-Free-Tier-Headroom", formatHeadroomHeader(tightest));
  }
}

function attachHeadersToResponse(
  response: Response,
  tightest: BudgetMeterSnapshot | null,
  options: {
    readonly includeRateLimitHeaders: boolean;
    readonly includeHeadroomHeader: boolean;
    readonly enforceNoStore: boolean;
  },
): Response {
  if (response.status === 101) {
    return response;
  }
  const headers = new Headers(response.headers);
  applyBudgetHeaders(headers, tightest, options);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function mergeReservations(
  rawMeters: readonly MiddlewareMeterReservation[],
  now: Date,
  defaultThresholds: { readonly warnPct: number; readonly criticalPct: number },
): MergedMeterReservation[] {
  if (!Array.isArray(rawMeters)) {
    throw new RangeError("meters must be an array");
  }
  const merged = new Map<string, MergedMeterReservation>();
  for (let i = 0; i < rawMeters.length; i += 1) {
    const raw = assertObjectInput(rawMeters[i], `meters[${i}]`);
    const meter = validateTelemetryMeterName(raw.meter, `meters[${i}].meter`);
    const cap = assertNonNegativeSafeInteger(raw.cap, `meters[${i}].cap`);
    const amount = assertNonNegativeSafeInteger(raw.amount ?? 1, `meters[${i}].amount`);
    const window = resolveMeterWindow(raw.window, `meters[${i}].window`);
    const period = resolveMeterPeriod(window, raw.period, now, `meters[${i}].period`);
    const thresholds =
      raw.thresholds !== undefined
        ? normalizeBudgetThresholds(raw.thresholds as BudgetThresholds)
        : defaultThresholds;

    const key = meterPeriodKey(meter, period);
    const existing = merged.get(key);
    if (existing) {
      const nextAmount = existing.amount + amount;
      if (!Number.isSafeInteger(nextAmount)) {
        throw new RangeError(`meters[${i}].amount sum exceeds Number.MAX_SAFE_INTEGER`);
      }
      existing.amount = nextAmount;
      existing.cap = Math.min(existing.cap, cap);
      if (
        thresholds.warnPct < existing.thresholds.warnPct ||
        (thresholds.warnPct === existing.thresholds.warnPct &&
          thresholds.criticalPct < existing.thresholds.criticalPct)
      ) {
        existing.thresholds = thresholds;
      }
    } else {
      merged.set(key, { key, meter, window, period, amount, cap, thresholds });
    }
  }
  const entries = [...merged.values()];
  if (entries.length > MAX_D1_BUDGET_RESERVATION_METERS) {
    throw new RangeError(
      `At most ${MAX_D1_BUDGET_RESERVATION_METERS} distinct meters may be enforced per request`,
    );
  }
  return entries;
}

function buildDeniedResponse(
  breached: BudgetMeterSnapshot,
  headerOptions: {
    readonly includeRateLimitHeaders: boolean;
    readonly includeHeadroomHeader: boolean;
    readonly enforceNoStore: boolean;
  },
): Response {
  const base = createBudgetExceededResponse(breached.meter, {
    retryAfterSeconds: breached.retryAfterSeconds,
  });
  const secured = applySecurityHeaders(base, { cacheControl: "no-store" });
  return attachHeadersToResponse(secured, breached, headerOptions);
}

function toAlertEvent(
  snapshot: BudgetMeterSnapshot,
  severity: BudgetAlertSeverity,
  blocked: boolean,
  now: Date,
): BudgetThresholdEvent {
  return {
    meter: snapshot.meter,
    window: snapshot.window,
    period: snapshot.period,
    used: snapshot.used,
    cap: snapshot.cap,
    remaining: snapshot.remaining,
    utilizationPct: snapshot.utilizationPct,
    severity,
    retryAfterSeconds: snapshot.retryAfterSeconds,
    blocked,
    timestamp: now.toISOString(),
  };
}

/**
 * Wraps a Worker `fetch` handler with atomic D1 free-tier budget enforcement,
 * standard `RateLimit-*` / `X-Free-Tier-Headroom` / `Retry-After` headers,
 * and non-blocking zero-PII threshold alerts dispatched via `ctx.waitUntil`.
 */
export function createFreeTierGuardMiddleware<
  Env = unknown,
  Ctx extends WorkerExecutionContextLike = WorkerExecutionContextLike,
>(
  options: FreeTierGuardMiddlewareOptions<Env, Ctx>,
): (handler: WorkerFetchHandler<Env, Ctx>) => WorkerFetchHandler<Env, Ctx> {
  if (typeof options !== "object" || options === null) {
    throw new TypeError("options must be a non-null object");
  }
  if (typeof options.getDb !== "function") {
    throw new TypeError("options.getDb must be a function");
  }
  if (!Array.isArray(options.meters) && typeof options.meters !== "function") {
    throw new TypeError("options.meters must be an array or function");
  }
  if (options.now !== undefined && typeof options.now !== "function") {
    throw new TypeError("options.now must be a function");
  }
  if (options.onThreshold !== undefined && typeof options.onThreshold !== "function") {
    throw new TypeError("options.onThreshold must be a function");
  }

  const defaultThresholds = normalizeBudgetThresholds(options.thresholds);
  const minAlertSeverity: BudgetAlertSeverity = options.minAlertSeverity ?? "warn";
  if (!isAlertSeverity(minAlertSeverity)) {
    throw new RangeError('options.minAlertSeverity must be "warn", "critical", or "exhausted"');
  }
  const minAlertRank = SEVERITY_RANK[minAlertSeverity];
  const alertDedupeWindowMs = options.alertDedupeWindowMs ?? 0;
  if (
    typeof alertDedupeWindowMs !== "number" ||
    !Number.isSafeInteger(alertDedupeWindowMs) ||
    alertDedupeWindowMs < 0
  ) {
    throw new RangeError("options.alertDedupeWindowMs must be a non-negative safe integer");
  }

  const headerOptions = {
    includeRateLimitHeaders: options.includeRateLimitHeaders ?? true,
    includeHeadroomHeader: options.includeHeadroomHeader ?? true,
    enforceNoStore: options.enforceNoStore ?? true,
  };

  const dedupeCache = new Map<string, number>();

  const shouldEmitAlert = (
    meter: string,
    period: string,
    severity: BudgetAlertSeverity,
    blocked: boolean,
    nowMs: number,
  ): boolean => {
    if (alertDedupeWindowMs === 0) {
      return true;
    }
    const key = `${meter}\u0000${period}\u0000${severity}\u0000${blocked ? "1" : "0"}`;
    const last = dedupeCache.get(key);
    if (last !== undefined && nowMs >= last && nowMs - last < alertDedupeWindowMs) {
      return false;
    }
    if (dedupeCache.size >= MAX_DEDUPE_KEYS && !dedupeCache.has(key)) {
      const oldest = dedupeCache.keys().next();
      if (!oldest.done) {
        dedupeCache.delete(oldest.value);
      }
    }
    dedupeCache.set(key, nowMs);
    return true;
  };

  const dispatchAlert = (ctx: Ctx | undefined, event: BudgetThresholdEvent, nowMs: number): void => {
    if (!options.onThreshold) {
      return;
    }
    if (!shouldEmitAlert(event.meter, event.period, event.severity, event.blocked, nowMs)) {
      return;
    }
    const callback = options.onThreshold;
    const task = Promise.resolve()
      .then(() => callback(event))
      .catch(() => undefined);
    ctx?.waitUntil?.(task);
  };

  const dispatchThresholdEvents = (
    ctx: Ctx | undefined,
    snapshots: readonly BudgetMeterSnapshot[],
    blockedKey: string | null,
    now: Date,
  ): void => {
    if (!options.onThreshold) {
      return;
    }
    const nowMs = now.getTime();
    for (const snap of snapshots) {
      const isBlocked = blockedKey !== null && meterPeriodKey(snap.meter, snap.period) === blockedKey;
      if (isBlocked) {
        dispatchAlert(ctx, toAlertEvent(snap, "exhausted", true, now), nowMs);
        continue;
      }
      if (snap.severity !== "ok" && SEVERITY_RANK[snap.severity] >= minAlertRank) {
        dispatchAlert(ctx, toAlertEvent(snap, snap.severity, false, now), nowMs);
      }
    }
  };

  return (handler: WorkerFetchHandler<Env, Ctx>): WorkerFetchHandler<Env, Ctx> => {
    if (typeof handler !== "function") {
      throw new TypeError("handler must be a function");
    }

    return async (request: Request, env: Env, ctx: Ctx): Promise<Response> => {
      let now: Date;
      let entries: MergedMeterReservation[];
      let db: D1DatabaseLike | undefined;

      try {
        now = resolveTelemetryNow(options.now?.());
        const rawMeters =
          typeof options.meters === "function"
            ? await options.meters(request, env, ctx)
            : options.meters;
        entries = mergeReservations(rawMeters, now, defaultThresholds);
        if (entries.length > 0) {
          db = options.getDb(env);
        }
      } catch {
        return guardUnavailableResponse();
      }

      if (entries.length === 0) {
        return handler(request, env, ctx);
      }
      if (!db) {
        return guardUnavailableResponse();
      }

      let tightest: BudgetMeterSnapshot | null;
      try {
        const impossible = entries.find((entry) => entry.cap === 0 || entry.amount > entry.cap);
        if (impossible) {
          const snapshot = await getFreeTierBudgetSnapshot(
            db,
            entries.map((e) => ({
              meter: e.meter,
              cap: e.cap,
              window: e.window,
              period: e.period,
              thresholds: e.thresholds,
            })),
            { now },
          );
          const breached =
            snapshot.meters.find(
              (m) => m.meter === impossible.meter && m.period === impossible.period,
            ) ??
            evaluateBudgetMeterSnapshot({
              meter: impossible.meter,
              used: 0,
              cap: impossible.cap,
              window: impossible.window,
              period: impossible.period,
              thresholds: impossible.thresholds,
              now,
            });
          dispatchThresholdEvents(
            ctx,
            snapshot.meters,
            meterPeriodKey(breached.meter, breached.period),
            now,
          );
          return buildDeniedResponse(breached, headerOptions);
        }

        const checkOnly = entries.filter((entry) => entry.amount === 0);
        const reserving = entries.filter((entry) => entry.amount > 0);
        const checkOnlySnapshots = new Map<string, BudgetMeterSnapshot>();

        if (checkOnly.length > 0) {
          const checkSnap = await getFreeTierBudgetSnapshot(
            db,
            checkOnly.map((e) => ({
              meter: e.meter,
              cap: e.cap,
              window: e.window,
              period: e.period,
              thresholds: e.thresholds,
            })),
            { now },
          );
          let breachedCheck: BudgetMeterSnapshot | null = null;
          for (const snap of checkSnap.meters) {
            const key = meterPeriodKey(snap.meter, snap.period);
            checkOnlySnapshots.set(key, snap);
            if (breachedCheck === null && snap.used > snap.cap) {
              breachedCheck = snap;
            }
          }
          if (breachedCheck !== null) {
            dispatchThresholdEvents(
              ctx,
              checkSnap.meters,
              meterPeriodKey(breachedCheck.meter, breachedCheck.period),
              now,
            );
            return buildDeniedResponse(breachedCheck, headerOptions);
          }
        }

        const reservedUsed = new Map<string, number>();
        if (reserving.length > 0) {
          const payload = JSON.stringify(
            reserving.map((r) => ({ m: r.meter, p: r.period, a: r.amount, l: r.cap })),
          );
          const batchResults = await db.batch<{ meter: string; period: string; used: number }>([
            db.prepare(ATOMIC_RESERVE_SQL).bind(payload),
          ]);
          const returnedRows = batchResults[0]?.results ?? [];

          if (returnedRows.length !== reserving.length) {
            const currentSnapshot = await getFreeTierBudgetSnapshot(
              db,
              entries.map((e) => ({
                meter: e.meter,
                cap: e.cap,
                window: e.window,
                period: e.period,
                thresholds: e.thresholds,
              })),
              { now },
            );
            const entryByKey = new Map(entries.map((e) => [e.key, e]));
            const breached =
              currentSnapshot.meters.find((m) => {
                const entry = entryByKey.get(meterPeriodKey(m.meter, m.period));
                if (!entry) return false;
                return entry.cap === 0 || m.used > entry.cap - entry.amount;
              }) ?? selectTightestBudgetMeter(currentSnapshot.meters);

            if (!breached) {
              return guardUnavailableResponse();
            }
            dispatchThresholdEvents(
              ctx,
              currentSnapshot.meters,
              meterPeriodKey(breached.meter, breached.period),
              now,
            );
            return buildDeniedResponse(breached, headerOptions);
          }

          for (const row of returnedRows) {
            if (typeof row.meter !== "string" || typeof row.period !== "string") {
              return guardUnavailableResponse();
            }
            const used = assertNonNegativeSafeInteger(row.used, "reserved.used");
            reservedUsed.set(meterPeriodKey(row.meter, row.period), used);
          }
        }

        const snapshots: BudgetMeterSnapshot[] = entries.map((entry) => {
          if (entry.amount === 0) {
            return checkOnlySnapshots.get(entry.key)!;
          }
          const used = reservedUsed.get(entry.key);
          if (used === undefined) {
            throw new Error("Missing reserved counter row");
          }
          return evaluateBudgetMeterSnapshot({
            meter: entry.meter,
            used,
            cap: entry.cap,
            window: entry.window,
            period: entry.period,
            thresholds: entry.thresholds,
            now,
          });
        });

        tightest = selectTightestBudgetMeter(snapshots);
        dispatchThresholdEvents(ctx, snapshots, null, now);
      } catch {
        return guardUnavailableResponse();
      }

      const response = await handler(request, env, ctx);
      return attachHeadersToResponse(response, tightest, headerOptions);
    };
  };
}
