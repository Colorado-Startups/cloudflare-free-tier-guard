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

export interface ResendRemoteContactSummary {
  readonly id: string;
  readonly emailSha256: string;
  readonly unsubscribed: boolean;
  readonly createdAt: string | null;
}

export interface ListResendContactsOptions extends ResendClientOptions {
  readonly segmentId?: string | undefined;
  readonly pageSize?: number | undefined;
  readonly maxPages?: number | undefined;
}

export interface ListResendContactsResult {
  readonly outcome: ResendOutcome | "skipped";
  readonly status: number | null;
  readonly complete: boolean;
  readonly pagesFetched: number;
  readonly totalContacts: number;
  readonly unsubscribedCount: number;
  readonly contacts: readonly ResendRemoteContactSummary[];
}

export interface DeleteResendContactResult {
  readonly outcome: ResendOutcome | "skipped";
  readonly confirmedDeleted: boolean;
  readonly status: number | null;
}

export interface ResendContactExistsResult {
  readonly outcome: ResendOutcome | "skipped";
  readonly exists: boolean | null;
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

export async function listResendContacts(
  apiKey: string | undefined,
  options: ListResendContactsOptions = {},
): Promise<ListResendContactsResult> {
  const pageSize = options.pageSize ?? 100;
  const maxPages = options.maxPages ?? 100;
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw new RangeError("pageSize must be an integer between 1 and 100");
  }
  if (!Number.isSafeInteger(maxPages) || maxPages <= 0) {
    throw new RangeError("maxPages must be a positive safe integer");
  }
  if (!apiKey) {
    return {
      outcome: "skipped",
      status: null,
      complete: false,
      pagesFetched: 0,
      totalContacts: 0,
      unsubscribedCount: 0,
      contacts: [],
    };
  }

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const apiBase = stripTrailingSlash(options.apiBase ?? RESEND_API_BASE);
  const timeoutMs = options.timeoutMs ?? RESEND_TIMEOUT_MS;
  const userAgent = options.userAgent ?? RESEND_DEFAULT_USER_AGENT;

  const contacts: ResendRemoteContactSummary[] = [];
  const seenHashes = new Set<string>();
  const seenCursors = new Set<string>();
  let unsubscribedCount = 0;
  let pagesFetched = 0;
  let after: string | null = null;
  let lastStatus: number | null = null;

  while (pagesFetched < maxPages) {
    const params = new URLSearchParams({ limit: String(pageSize) });
    if (options.segmentId) params.set("segment_id", options.segmentId);
    if (after) params.set("after", after);

    let res: Response;
    try {
      res = await fetchFn(`${apiBase}/contacts?${params.toString()}`, {
        method: "GET",
        headers: buildHeaders(apiKey, userAgent),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return {
        outcome: "delivery",
        status: null,
        complete: false,
        pagesFetched,
        totalContacts: contacts.length,
        unsubscribedCount,
        contacts,
      };
    }

    lastStatus = res.status;
    pagesFetched += 1;
    const outcome = resendStatusOutcome(res.status);
    if (outcome !== "ok") {
      return {
        outcome,
        status: res.status,
        complete: false,
        pagesFetched,
        totalContacts: contacts.length,
        unsubscribedCount,
        contacts,
      };
    }

    let payload: { data?: unknown; has_more?: unknown };
    try {
      payload = (await res.json()) as { data?: unknown; has_more?: unknown };
    } catch {
      return {
        outcome: "delivery",
        status: res.status,
        complete: false,
        pagesFetched,
        totalContacts: contacts.length,
        unsubscribedCount,
        contacts,
      };
    }

    if (!payload || !Array.isArray(payload.data) || typeof payload.has_more !== "boolean") {
      return {
        outcome: "delivery",
        status: res.status,
        complete: false,
        pagesFetched,
        totalContacts: contacts.length,
        unsubscribedCount,
        contacts,
      };
    }

    let lastId: string | null = null;
    for (const rawItem of payload.data) {
      if (!rawItem || typeof rawItem !== "object") {
        return {
          outcome: "delivery",
          status: res.status,
          complete: false,
          pagesFetched,
          totalContacts: contacts.length,
          unsubscribedCount,
          contacts,
        };
      }
      const item = rawItem as {
        id?: unknown;
        email?: unknown;
        unsubscribed?: unknown;
        created_at?: unknown;
      };
      const id = typeof item.id === "string" && item.id.length > 0 && item.id.length <= 128 ? item.id : null;
      const rawEmail = typeof item.email === "string" ? normalizeContactEmail(item.email) : "";
      if (!id || !rawEmail) {
        return {
          outcome: "delivery",
          status: res.status,
          complete: false,
          pagesFetched,
          totalContacts: contacts.length,
          unsubscribedCount,
          contacts,
        };
      }
      lastId = id;
      const emailSha256 = await emailSha256Hex(rawEmail);
      if (seenHashes.has(emailSha256)) continue;
      seenHashes.add(emailSha256);
      const unsubscribed = item.unsubscribed === true;
      if (unsubscribed) unsubscribedCount += 1;
      contacts.push({
        id,
        emailSha256,
        unsubscribed,
        createdAt: typeof item.created_at === "string" ? item.created_at : null,
      });
    }

    if (!payload.has_more) {
      return {
        outcome: "ok",
        status: res.status,
        complete: true,
        pagesFetched,
        totalContacts: contacts.length,
        unsubscribedCount,
        contacts,
      };
    }

    if (!lastId || seenCursors.has(lastId)) {
      return {
        outcome: "delivery",
        status: res.status,
        complete: false,
        pagesFetched,
        totalContacts: contacts.length,
        unsubscribedCount,
        contacts,
      };
    }
    seenCursors.add(lastId);
    after = lastId;
  }

  return {
    outcome: "ok",
    status: lastStatus,
    complete: false,
    pagesFetched,
    totalContacts: contacts.length,
    unsubscribedCount,
    contacts,
  };
}

export async function deleteResendContactVerified(
  apiKey: string | undefined,
  email: string,
  options: ResendClientOptions = {},
): Promise<DeleteResendContactResult> {
  if (!apiKey) {
    return { outcome: "skipped", confirmedDeleted: false, status: null };
  }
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
    if (res.status === 404) {
      return { outcome: "ok", confirmedDeleted: true, status: 404 };
    }
    if (res.status >= 200 && res.status < 300) {
      const text = await res.text();
      if (text.trim().length > 0) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          return { outcome: "delivery", confirmedDeleted: false, status: res.status };
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || (parsed as { deleted?: unknown }).deleted !== true) {
          return { outcome: "delivery", confirmedDeleted: false, status: res.status };
        }
      }
      return { outcome: "ok", confirmedDeleted: true, status: res.status };
    }
    return { outcome: resendStatusOutcome(res.status), confirmedDeleted: false, status: res.status };
  } catch {
    return { outcome: "delivery", confirmedDeleted: false, status: null };
  }
}

export async function checkResendContactExists(
  apiKey: string | undefined,
  email: string,
  options: ResendClientOptions = {},
): Promise<ResendContactExistsResult> {
  if (!apiKey) {
    return { outcome: "skipped", exists: null, status: null };
  }
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const apiBase = stripTrailingSlash(options.apiBase ?? RESEND_API_BASE);
  const timeoutMs = options.timeoutMs ?? RESEND_TIMEOUT_MS;
  const userAgent = options.userAgent ?? RESEND_DEFAULT_USER_AGENT;
  const target = normalizeContactEmail(email);

  try {
    const res = await fetchFn(`${apiBase}/contacts/${encodeURIComponent(target)}`, {
      method: "GET",
      headers: buildHeaders(apiKey, userAgent),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404) {
      return { outcome: "ok", exists: false, status: 404 };
    }
    if (res.status >= 200 && res.status < 300) {
      return { outcome: "ok", exists: true, status: res.status };
    }
    return { outcome: resendStatusOutcome(res.status), exists: null, status: res.status };
  } catch {
    return { outcome: "delivery", exists: null, status: null };
  }
}

export async function deleteResendEmail(
  apiKey: string | undefined,
  email: string,
  options: ResendClientOptions = {},
): Promise<ResendOutcome | "skipped"> {
  const result = await deleteResendContactVerified(apiKey, email, options);
  return result.outcome;
}
