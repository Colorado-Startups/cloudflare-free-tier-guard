// SPDX-License-Identifier: Apache-2.0
// Hardened authenticated budget health endpoint for operators and setup UIs.
// Zero node:* imports: compatible with Cloudflare Workers (workerd) and Node >=24.

import { applySecurityHeaders, jsonResponse } from "../edge/headers.js";
import type { D1DatabaseLike } from "../workers-ai/d1-budget.js";
import {
  DEFAULT_FREE_TIER_METERS,
  formatHeadroomHeader,
  getFreeTierBudgetSnapshot,
  normalizeBudgetThresholds,
  selectTightestBudgetMeter,
  type BudgetMeterSnapshot,
  type BudgetMeterSpec,
  type BudgetSeverity,
  type BudgetThresholds,
} from "./snapshot.js";

export type BudgetHealthAuthDecision =
  | boolean
  | Response
  | {
      readonly ok: boolean;
      readonly status?: number | undefined;
      readonly error?: string | undefined;
      readonly headers?: HeadersInit | undefined;
    };

export type BudgetHealthAuthGate<Env = unknown> = (
  request: Request,
  env: Env,
) => BudgetHealthAuthDecision | Promise<BudgetHealthAuthDecision>;

export interface BudgetHealthSummaryCounts {
  readonly total: number;
  readonly ok: number;
  readonly warn: number;
  readonly critical: number;
  readonly exhausted: number;
}

export interface BudgetHealthPayload {
  readonly ok: boolean;
  readonly status: BudgetSeverity;
  readonly generatedAt: string;
  readonly worstMeter: string | null;
  readonly summary: BudgetHealthSummaryCounts;
  readonly meters: readonly BudgetMeterSnapshot[];
}

export interface BudgetHealthHandlerOptions<Env = unknown> {
  readonly authorize: BudgetHealthAuthGate<Env>;
  readonly getDb: (env: Env) => D1DatabaseLike;
  readonly meters?: readonly BudgetMeterSpec[] | undefined;
  readonly extraMeters?:
    | ((env: Env) => readonly BudgetMeterSpec[] | Promise<readonly BudgetMeterSpec[]>)
    | undefined;
  readonly thresholds?: BudgetThresholds | undefined;
  readonly exhaustedStatus?: 200 | 429 | 503 | undefined;
  readonly corsOrigin?: string | undefined;
  readonly now?: (() => Date) | undefined;
}

function assertValidCorsOrigin(origin: string): string {
  if (typeof origin !== "string" || origin.length === 0 || /[\r\n]/.test(origin)) {
    throw new RangeError("options.corsOrigin must be a non-empty string without CR/LF");
  }
  if (origin.trim() === "*") {
    throw new RangeError('options.corsOrigin must not be "*" on an authenticated health endpoint');
  }
  return origin;
}

function buildSummary(meters: readonly BudgetMeterSnapshot[]): BudgetHealthSummaryCounts {
  let ok = 0;
  let warn = 0;
  let critical = 0;
  let exhausted = 0;
  for (const m of meters) {
    if (m.severity === "ok") ok += 1;
    else if (m.severity === "warn") warn += 1;
    else if (m.severity === "critical") critical += 1;
    else exhausted += 1;
  }
  return { total: meters.length, ok, warn, critical, exhausted };
}

/**
 * Creates a hardened `GET`/`HEAD` operator budget health handler.
 * Never auto-authenticates: callers must supply `options.authorize`.
 * Returns strictly zero-PII budget telemetry with `Cache-Control: no-store`.
 */
export function createBudgetHealthHandler<Env = unknown>(
  options: BudgetHealthHandlerOptions<Env>,
): (request: Request, env: Env) => Promise<Response> {
  if (typeof options !== "object" || options === null) {
    throw new TypeError("options must be a non-null object");
  }
  if (typeof options.authorize !== "function") {
    throw new TypeError("options.authorize must be a function (health endpoints never auto-authenticate)");
  }
  if (typeof options.getDb !== "function") {
    throw new TypeError("options.getDb must be a function");
  }
  if (options.meters !== undefined && !Array.isArray(options.meters)) {
    throw new TypeError("options.meters must be an array");
  }
  if (options.extraMeters !== undefined && typeof options.extraMeters !== "function") {
    throw new TypeError("options.extraMeters must be a function");
  }
  if (options.now !== undefined && typeof options.now !== "function") {
    throw new TypeError("options.now must be a function");
  }

  const thresholds = normalizeBudgetThresholds(options.thresholds);
  const exhaustedStatus = options.exhaustedStatus ?? 200;
  if (exhaustedStatus !== 200 && exhaustedStatus !== 429 && exhaustedStatus !== 503) {
    throw new RangeError("options.exhaustedStatus must be 200, 429, or 503");
  }
  const corsOrigin =
    options.corsOrigin !== undefined ? assertValidCorsOrigin(options.corsOrigin) : undefined;
  const securityOpts = { cacheControl: "no-store" as const, corsOrigin };
  const baseMeters = options.meters ?? DEFAULT_FREE_TIER_METERS;

  return async (request: Request, env: Env): Promise<Response> => {
    const method = request.method.toUpperCase();
    if (method === "OPTIONS" && corsOrigin !== undefined) {
      const reqOrigin = request.headers.get("origin");
      if (reqOrigin === corsOrigin) {
        return applySecurityHeaders(
          new Response(null, {
            status: 204,
            headers: {
              "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
              "Access-Control-Allow-Headers": "Authorization",
              "Access-Control-Max-Age": "600",
            },
          }),
          securityOpts,
        );
      }
      return jsonResponse({ ok: false, error: "origin_not_allowed" }, 403, {}, securityOpts);
    }
    if (method !== "GET" && method !== "HEAD") {
      return jsonResponse(
        { ok: false, error: "method_not_allowed" },
        405,
        { Allow: corsOrigin !== undefined ? "GET, HEAD, OPTIONS" : "GET, HEAD" },
        securityOpts,
      );
    }

    let authResult: BudgetHealthAuthDecision;
    try {
      authResult = await options.authorize(request, env);
    } catch {
      return jsonResponse({ ok: false, error: "auth_unavailable" }, 503, {}, securityOpts);
    }

    if (authResult instanceof Response) {
      return applySecurityHeaders(authResult, securityOpts);
    }

    if (authResult === false) {
      return jsonResponse({ ok: false, error: "unauthorized" }, 401, {}, securityOpts);
    }

    if (typeof authResult === "object" && authResult !== null) {
      if (authResult.ok !== true) {
        const rawStatus = authResult.status;
        const status =
          typeof rawStatus === "number" &&
          Number.isSafeInteger(rawStatus) &&
          rawStatus >= 400 &&
          rawStatus <= 599
            ? rawStatus
            : 401;
        const errorText =
          typeof authResult.error === "string" && authResult.error.trim().length > 0
            ? authResult.error.trim()
            : status === 403
              ? "forbidden"
              : "unauthorized";
        return jsonResponse(
          { ok: false, error: errorText },
          status,
          authResult.headers ?? {},
          securityOpts,
        );
      }
    } else if (authResult !== true) {
      return jsonResponse({ ok: false, error: "unauthorized" }, 401, {}, securityOpts);
    }

    try {
      const extra = options.extraMeters ? await options.extraMeters(env) : [];
      if (!Array.isArray(extra)) {
        throw new RangeError("extraMeters must return an array");
      }
      const allMeters = [...baseMeters, ...extra];
      const db = options.getDb(env);
      const snapshot = await getFreeTierBudgetSnapshot(db, allMeters, {
        thresholds,
        now: options.now?.(),
      });

      const payload: BudgetHealthPayload = {
        ok: snapshot.overallSeverity !== "exhausted",
        status: snapshot.overallSeverity,
        generatedAt: snapshot.generatedAt,
        worstMeter: snapshot.worstMeter,
        summary: buildSummary(snapshot.meters),
        meters: snapshot.meters,
      };

      const status = snapshot.overallSeverity === "exhausted" ? exhaustedStatus : 200;
      const tightest = selectTightestBudgetMeter(snapshot.meters);
      const headers = new Headers();
      if (tightest) {
        headers.set("X-Free-Tier-Headroom", formatHeadroomHeader(tightest));
      }

      const response = jsonResponse(payload, status, headers, securityOpts);
      if (method === "HEAD") {
        return new Response(null, { status: response.status, headers: response.headers });
      }
      return response;
    } catch {
      return jsonResponse(
        { ok: false, error: "budget_telemetry_unavailable" },
        503,
        {},
        securityOpts,
      );
    }
  };
}
