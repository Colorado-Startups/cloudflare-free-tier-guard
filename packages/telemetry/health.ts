// SPDX-License-Identifier: Apache-2.0
// Hardened authenticated JSON health handler reporting zero-PII free-tier budget
// status across all shipped modules for operator dashboards and setup UIs.
// Zero node:* imports: compatible with Cloudflare Workers (workerd) and Node >=24.

import { applySecurityHeaders } from "../edge/headers.js";
import type { D1DatabaseLike } from "../workers-ai/d1-budget.js";
import {
  applyBudgetHeaders,
  dispatchThresholdAlert,
  selectMostConstrainedMeter,
  type ExecutionContextLike,
  type MiddlewareSnapshotOptions,
  type ThresholdAlertCallback,
} from "./middleware.js";
import {
  DEFAULT_CRITICAL_THRESHOLD_PCT,
  DEFAULT_WARN_THRESHOLD_PCT,
  SEVERITY_RANK,
  getFreeTierBudgetSnapshot,
  resolveNow,
  validateThresholds,
  type BudgetMeterSpec,
  type BudgetSeverity,
  type BudgetSnapshotSummary,
  type MeterBudgetSnapshot,
  type TelemetryModuleName,
  type ThresholdConfig,
} from "./snapshot.js";

export interface BudgetHealthAuthResult {
  readonly ok: boolean;
  readonly status?: number | undefined;
  readonly error?: string | undefined;
  readonly headers?: HeadersInit | undefined;
}

export type BudgetHealthAuthorize<Env = unknown> = (
  request: Request,
  env: Env,
) => BudgetHealthAuthResult | Promise<BudgetHealthAuthResult>;

export interface BudgetModuleSummary {
  readonly severity: BudgetSeverity;
  readonly exhausted: boolean;
  readonly meterCount: number;
  readonly maxUtilizationPct: number;
}

export interface BudgetHealthPayload {
  readonly ok: boolean;
  readonly status: BudgetSeverity;
  readonly costUsd: 0;
  readonly generatedAt: string;
  readonly retryAfterSeconds: number;
  readonly thresholds: ThresholdConfig;
  readonly summary: BudgetSnapshotSummary;
  readonly modules: Partial<Record<TelemetryModuleName, BudgetModuleSummary>>;
  readonly meters: readonly MeterBudgetSnapshot[];
}

export interface BudgetHealthHandlerOptions<Env = unknown> {
  readonly authorize: BudgetHealthAuthorize<Env>;
  readonly meters:
    | readonly BudgetMeterSpec[]
    | ((env: Env) => readonly BudgetMeterSpec[]);
  readonly db?: D1DatabaseLike | undefined;
  readonly getDb?: ((env: Env) => D1DatabaseLike | null | undefined) | undefined;
  readonly snapshotOptions?:
    | MiddlewareSnapshotOptions
    | ((env: Env) => MiddlewareSnapshotOptions)
    | undefined;
  readonly warnPct?: number | undefined;
  readonly criticalPct?: number | undefined;
  readonly now?: (() => Date) | undefined;
  readonly exhaustedStatus?: 200 | 429 | 503 | undefined;
  readonly includeHeadroomHeader?: boolean | undefined;
  readonly includeRateLimitHeaders?: boolean | undefined;
  readonly alertMinSeverity?: Exclude<BudgetSeverity, "ok"> | undefined;
  readonly onThreshold?: ThresholdAlertCallback | undefined;
}

function summarizeByModule(
  meters: readonly MeterBudgetSnapshot[],
): Partial<Record<TelemetryModuleName, BudgetModuleSummary>> {
  const modules: Partial<Record<TelemetryModuleName, BudgetModuleSummary>> = {};
  for (const meter of meters) {
    const existing = modules[meter.module];
    if (!existing) {
      modules[meter.module] = {
        severity: meter.severity,
        exhausted: meter.severity === "exhausted",
        meterCount: 1,
        maxUtilizationPct: meter.utilizationPct,
      };
      continue;
    }
    const nextSeverity =
      SEVERITY_RANK[meter.severity] > SEVERITY_RANK[existing.severity]
        ? meter.severity
        : existing.severity;
    modules[meter.module] = {
      severity: nextSeverity,
      exhausted: existing.exhausted || meter.severity === "exhausted",
      meterCount: existing.meterCount + 1,
      maxUtilizationPct: Math.max(existing.maxUtilizationPct, meter.utilizationPct),
    };
  }
  return modules;
}

/**
 * Creates a hardened `GET`/`HEAD` operator budget health handler.
 * Never auto-authenticates: callers MUST supply `options.authorize` (for example
 * from edge auth gates or an external OAuth/passkey verifier).
 */
export function createBudgetHealthHandler<
  Env = unknown,
  Ctx extends ExecutionContextLike = ExecutionContextLike,
>(
  options: BudgetHealthHandlerOptions<Env>,
): (request: Request, env: Env, ctx?: Ctx) => Promise<Response> {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new RangeError("options must be a non-null object");
  }
  if (typeof options.authorize !== "function") {
    throw new RangeError("options.authorize function is required; health handlers never auto-authenticate");
  }
  if (!Array.isArray(options.meters) && typeof options.meters !== "function") {
    throw new RangeError("options.meters must be an array or factory function");
  }

  const exhaustedStatus = options.exhaustedStatus ?? 200;
  if (exhaustedStatus !== 200 && exhaustedStatus !== 429 && exhaustedStatus !== 503) {
    throw new RangeError("exhaustedStatus must be 200, 429, or 503");
  }

  const alertMinSeverity = options.alertMinSeverity ?? "warn";
  if (
    alertMinSeverity !== "warn" &&
    alertMinSeverity !== "critical" &&
    alertMinSeverity !== "exhausted"
  ) {
    throw new RangeError('alertMinSeverity must be "warn", "critical", or "exhausted"');
  }

  const thresholds = validateThresholds(
    options.warnPct ?? DEFAULT_WARN_THRESHOLD_PCT,
    options.criticalPct ?? DEFAULT_CRITICAL_THRESHOLD_PCT,
  );
  const nowFn = options.now ?? (() => new Date());

  return async (request: Request, env: Env, ctx?: Ctx): Promise<Response> => {
    const method = String(request.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return applySecurityHeaders(
        new Response(JSON.stringify({ error: "method_not_allowed" }), {
          status: 405,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            Allow: "GET, HEAD",
          },
        }),
        { cacheControl: "no-store" },
      );
    }

    const auth = await options.authorize(request, env);
    if (!auth || auth.ok !== true) {
      const headers = new Headers(auth?.headers);
      headers.set("Content-Type", "application/json; charset=utf-8");
      const status = auth?.status ?? 401;
      return applySecurityHeaders(
        new Response(
          JSON.stringify({ error: auth?.error ?? "unauthorized" }),
          { status, headers },
        ),
        { cacheControl: "no-store" },
      );
    }

    const now = resolveNow(nowFn());
    const db = options.getDb ? (options.getDb(env) ?? null) : (options.db ?? null);
    const meters = typeof options.meters === "function" ? options.meters(env) : options.meters;
    const snapOpts =
      typeof options.snapshotOptions === "function"
        ? options.snapshotOptions(env)
        : (options.snapshotOptions ?? {});

    const snapshot = await getFreeTierBudgetSnapshot(db, meters, {
      ...snapOpts,
      now,
      warnPct: thresholds.warnPct,
      criticalPct: thresholds.criticalPct,
    });

    if (
      options.onThreshold &&
      SEVERITY_RANK[snapshot.severity] >= SEVERITY_RANK[alertMinSeverity]
    ) {
      const waitUntil =
        ctx && typeof ctx.waitUntil === "function"
          ? (promise: Promise<unknown>) => ctx.waitUntil(promise)
          : undefined;
      const qualifying = snapshot.meters.filter(
        (m) => SEVERITY_RANK[m.severity] >= SEVERITY_RANK[alertMinSeverity],
      );
      dispatchThresholdAlert(
        options.onThreshold,
        {
          severity: snapshot.severity as Exclude<BudgetSeverity, "ok">,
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

    const payload: BudgetHealthPayload = {
      ok: !snapshot.exhausted,
      status: snapshot.severity,
      costUsd: 0,
      generatedAt: snapshot.generatedAt,
      retryAfterSeconds: snapshot.retryAfterSeconds,
      thresholds: snapshot.thresholds,
      summary: snapshot.summary,
      modules: summarizeByModule(snapshot.meters),
      meters: snapshot.meters,
    };

    const status = snapshot.exhausted ? exhaustedStatus : 200;
    const baseResponse = new Response(
      method === "HEAD" ? null : JSON.stringify(payload),
      {
        status,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
        },
      },
    );

    const secured = applySecurityHeaders(baseResponse, { cacheControl: "no-store" });
    return applyBudgetHeaders(secured, selectMostConstrainedMeter(snapshot), {
      cacheControl: true,
      includeHeadroomHeader: options.includeHeadroomHeader,
      includeRateLimitHeaders: options.includeRateLimitHeaders,
      retryAfterSeconds:
        snapshot.exhausted && (status === 429 || status === 503)
          ? snapshot.retryAfterSeconds
          : 0,
    });
  };
}
