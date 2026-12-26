// SPDX-License-Identifier: Apache-2.0
// Zero-dependency Resend REST client with PII-free error reporting.
// Zero node:* imports: compatible with Cloudflare Workers (workerd) and Node >=24.

import { RESEND_FREE_TIER_LIMITS } from "../core/limits.js";

export const RESEND_API_BASE = "https://api.resend.com";
export const RESEND_TIMEOUT_MS = 8_000;
export const RESEND_DEFAULT_USER_AGENT = "cloudflare-free-tier-guard/1.0";
export const RESEND_FREE_CONTACT_CAP = RESEND_FREE_TIER_LIMITS.safeContactCap;
export const RESEND_CLAIM_LEASE_MS = RESEND_FREE_TIER_LIMITS.reservationLeaseSeconds * 1_000;

export type ResendOutcome = "ok" | "invalid" | "unavailable" | "delivery";

export interface ResendClientOptions {
  readonly fetchImpl?: typeof fetch | undefined;
  readonly apiBase?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly userAgent?: string | undefined;
}

export interface ResendContactInput {
  readonly email: string;
  readonly firstName?: string | undefined;
  readonly lastName?: string | undefined;
}

export interface ResendEmailInput {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly replyTo?: string | undefined;
}

export interface ResendContactResult {
  readonly outcome: ResendOutcome;
  readonly contactId: string | null;
  readonly status: number | null;
}

const encoder = new TextEncoder();

export function resendStatusOutcome(status: number): ResendOutcome {
  if (status >= 200 && status < 300) return "ok";
  if (status === 400 || status === 422) return "invalid";
  if (status === 401 || status === 403 || status === 404) return "unavailable";
  return "delivery";
}

export function normalizeContactEmail(email: string): string {
  return String(email ?? "").replace(/[\r\n]+/g, " ").trim().toLowerCase();
}

export async function emailSha256Hex(email: string): Promise<string> {
  const normalized = normalizeContactEmail(email);
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(normalized));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function escapeHtml(value: string): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function buildHeaders(apiKey: string, userAgent: string): HeadersInit {
  return {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": userAgent,
  };
}

function stripTrailingSlash(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) end -= 1;
  return url.slice(0, end);
}

export async function addResendContact(
  apiKey: string,
  audienceId: string,
  contact: ResendContactInput,
  options: ResendClientOptions = {},
): Promise<ResendContactResult> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const apiBase = stripTrailingSlash(options.apiBase ?? RESEND_API_BASE);
  const timeoutMs = options.timeoutMs ?? RESEND_TIMEOUT_MS;
  const userAgent = options.userAgent ?? RESEND_DEFAULT_USER_AGENT;

  const body: Record<string, string | boolean | { id: string }[]> = {
    email: normalizeContactEmail(contact.email),
    unsubscribed: false,
    segments: [{ id: audienceId }],
  };
  if (contact.firstName) body.first_name = contact.firstName;
  if (contact.lastName) body.last_name = contact.lastName;

  try {
    const res = await fetchFn(`${apiBase}/contacts`, {
      method: "POST",
      headers: buildHeaders(apiKey, userAgent),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const outcome = resendStatusOutcome(res.status);
    if (outcome !== "ok") {
      return { outcome, contactId: null, status: res.status };
    }
    let contactId: string | null = null;
    try {
      const data = (await res.json()) as { id?: unknown };
      if (typeof data?.id === "string" && data.id.length > 0 && data.id.length <= 128) {
        contactId = data.id;
      }
    } catch {
      contactId = null;
    }
    return { outcome: "ok", contactId, status: res.status };
  } catch {
    return { outcome: "delivery", contactId: null, status: null };
  }
}

export async function sendResendEmail(
  apiKey: string,
  payload: ResendEmailInput,
  options: ResendClientOptions = {},
): Promise<ResendOutcome> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const apiBase = stripTrailingSlash(options.apiBase ?? RESEND_API_BASE);
  const timeoutMs = options.timeoutMs ?? RESEND_TIMEOUT_MS;
  const userAgent = options.userAgent ?? RESEND_DEFAULT_USER_AGENT;

  const body: Record<string, unknown> = {
    from: payload.from,
    to: [payload.to],
    subject: payload.subject,
    text: payload.text,
    html: payload.html,
  };
  if (payload.replyTo) {
    body.reply_to = payload.replyTo;
  }

  try {
    const res = await fetchFn(`${apiBase}/emails`, {
      method: "POST",
      headers: buildHeaders(apiKey, userAgent),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return resendStatusOutcome(res.status);
  } catch {
    return "delivery";
  }
}

export async function unsubscribeResendEmail(
  apiKey: string | undefined,
  email: string,
  options: ResendClientOptions = {},
): Promise<ResendOutcome | "skipped"> {
  if (!apiKey) return "skipped";
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const apiBase = stripTrailingSlash(options.apiBase ?? RESEND_API_BASE);
  const timeoutMs = options.timeoutMs ?? RESEND_TIMEOUT_MS;
  const userAgent = options.userAgent ?? RESEND_DEFAULT_USER_AGENT;
  const target = normalizeContactEmail(email);

  try {
    const res = await fetchFn(`${apiBase}/contacts/${encodeURIComponent(target)}`, {
      method: "PATCH",
      headers: buildHeaders(apiKey, userAgent),
      body: JSON.stringify({ unsubscribed: true }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404) return "ok";
    return resendStatusOutcome(res.status);
  } catch {
    return "delivery";
  }
}

export async function deleteResendEmail(
  apiKey: string | undefined,
  email: string,
  options: ResendClientOptions = {},
): Promise<ResendOutcome | "skipped"> {
  if (!apiKey) return "skipped";
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const apiBase = stripTrailingSlash(options.apiBase ?? RESEND_API_BASE);
  const timeoutMs = options.timeoutMs ?? RESEND_TIMEOUT_MS;
  const userAgent = options.userAgent ?? RESEND_DEFAULT_USER_AGENT;
  const target = normalizeContactEmail(email);

  try {
    const res = await fetchFn(`${apiBase}/contacts/${encodeURIComponent(target)}`, {
      method: "DELETE",
      headers: buildHeaders(apiKey, userAgent),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404) return "ok";
    return resendStatusOutcome(res.status);
  } catch {
    return "delivery";
  }
}
