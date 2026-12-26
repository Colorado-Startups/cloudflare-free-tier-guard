// SPDX-License-Identifier: Apache-2.0
// CSP-safe interactive SEP-1865 MCP Apps UI card builder (unbranded defaults).
// Zero node:* imports.

import { escapeHtml } from "./headers.js";

export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
export const DEFAULT_MCP_APP_NAMESPACE = "mcp-app";

const VALID_STATUSES = new Set(["sample", "idle", "drafting", "needs_approval", "live"]);
const PNG_DATA_URI_RE = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;

function normalizeStatus(status: unknown): string {
  const clean = String(status || "idle").trim().toLowerCase();
  return VALID_STATUSES.has(clean) ? clean : "idle";
}

function statusLabel(status: string): string {
  switch (status) {
    case "sample":
      return "Sample Mode";
    case "drafting":
      return "Drafting";
    case "needs_approval":
      return "Needs Approval";
    case "live":
      return "Connected Live";
    default:
      return "Ready";
  }
}

export interface McpAppCardState {
  readonly slug?: string | undefined;
  readonly name?: string | undefined;
  readonly role?: string | undefined;
  readonly status?: string | undefined;
  readonly summary?: string | undefined;
  readonly xp?: number | undefined;
  readonly pendingAction?: string | undefined;
  readonly handoffTo?: string | undefined;
  readonly avatarDataUri?: string | undefined;
}

/** Builds a self-contained HTML card (no external scripts or remote images) for MCP Apps hosts. */
export function buildMcpAppCardHtml(cardState: McpAppCardState): string {
  if (!cardState || typeof cardState !== "object" || Array.isArray(cardState)) {
    throw new TypeError("buildMcpAppCardHtml expects a cardState object");
  }
  const rawName = String(cardState.name || "Agent").trim() || "Agent";
  const name = escapeHtml(rawName);
  const initial = escapeHtml(Array.from(rawName)[0] || "A");
  const role = escapeHtml(String(cardState.role || "Agent").trim());
  const status = normalizeStatus(cardState.status);
  const badge = escapeHtml(statusLabel(status));
  const summary = escapeHtml(String(cardState.summary || "").trim());
  const xp = Number.isFinite(Number(cardState.xp)) ? Math.max(0, Math.floor(Number(cardState.xp))) : 0;
  const pendingAction = cardState.pendingAction ? escapeHtml(String(cardState.pendingAction).trim()) : "";
  const handoffTo = cardState.handoffTo ? escapeHtml(String(cardState.handoffTo).trim()) : "";
  const rawAvatar = typeof cardState.avatarDataUri === "string" ? cardState.avatarDataUri.trim() : "";
  const avatarDataUri = PNG_DATA_URI_RE.test(rawAvatar) ? escapeHtml(rawAvatar) : "";

  const avatarMarkup = avatarDataUri
    ? `<img src="${avatarDataUri}" alt="${name}" width="48" height="48" style="border-radius:12px;object-fit:cover;border:1px solid #d5e2f5;">`
    : `<div style="width:48px;height:48px;border-radius:12px;background:#1e293b;color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:18px;">${initial}</div>`;

  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${name}</title>`,
    "<style>",
    "body{margin:0;padding:12px;font-family:system-ui,-apple-system,sans-serif;background:#f8fafc;color:#0f172a;}",
    ".card{border:1px solid #cbd5e1;border-radius:14px;padding:14px;background:#ffffff;max-width:460px;}",
    ".row{display:flex;align-items:center;gap:12px;}",
    ".meta{flex:1;min-width:0;}",
    ".name{font-size:15px;font-weight:700;margin:0;color:#0f172a;}",
    ".role{font-size:12px;color:#475569;margin:2px 0 0;}",
    ".badge{font-size:11px;font-weight:600;padding:4px 8px;border-radius:999px;background:#e0f2fe;color:#0369a1;white-space:nowrap;}",
    ".badge.needs_approval{background:#fef3c7;color:#92400e;}",
    ".badge.live{background:#dcfce7;color:#166534;}",
    ".summary{margin:10px 0 0;font-size:13px;line-height:1.45;color:#1e293b;}",
    ".foot{margin-top:10px;padding-top:10px;border-top:1px solid #e2e8f0;display:flex;justify-content:space-between;font-size:11px;color:#475569;}",
    "</style>",
    "</head>",
    "<body>",
    '<article class="card">',
    '<div class="row">',
    avatarMarkup,
    '<div class="meta">',
    `<h2 class="name">${name}</h2>`,
    `<p class="role">${role}</p>`,
    "</div>",
    `<span class="badge ${escapeHtml(status)}">${badge}</span>`,
    "</div>",
    summary ? `<p class="summary">${summary}</p>` : "",
    pendingAction ? `<p class="summary"><strong>Approval waiting in Desktop App:</strong> ${pendingAction}</p>` : "",
    '<div class="foot">',
    `<span>${xp} XP</span>`,
    handoffTo ? `<span>Next handoff: ${handoffTo}</span>` : "<span>Protected by human approval gate</span>",
    "</div>",
    "</article>",
    "</body>",
    "</html>",
  ].join("");
}

export interface McpAppUriOptions {
  readonly namespace?: string | undefined;
  readonly uri?: string | undefined;
  readonly name?: string | undefined;
  readonly description?: string | undefined;
}

function normalizeUiUri(slugOrUri: string, namespace: string = DEFAULT_MCP_APP_NAMESPACE): string {
  const raw = String(slugOrUri || "agent").trim();
  if (raw.startsWith("ui://")) {
    return raw;
  }
  const ns = String(namespace || DEFAULT_MCP_APP_NAMESPACE).toLowerCase().replace(/[^a-z0-9_-]/g, "") || DEFAULT_MCP_APP_NAMESPACE;
  const slug = raw.toLowerCase().replace(/[^a-z0-9_-]/g, "") || "agent";
  return `ui://${ns}/${slug}/card.html`;
}

/** Builds SEP-1865 `_meta.ui.resourceUri` metadata linking a tool to its UI resource. */
export function buildMcpAppToolMeta(
  slugOrUri: string,
  opts: Pick<McpAppUriOptions, "namespace"> = {},
): { ui: { resourceUri: string } } {
  return {
    ui: {
      resourceUri: normalizeUiUri(slugOrUri, opts.namespace),
    },
  };
}

/** Builds a static `resources/list` + `resources/read` MCP Apps resource entry. */
export function buildMcpAppUiResource(cardState: McpAppCardState, opts: McpAppUriOptions = {}) {
  const html = buildMcpAppCardHtml(cardState);
  const uri = normalizeUiUri(opts.uri || cardState.slug || "agent", opts.namespace);
  const title = String(opts.name || cardState.name || "Agent Card").trim() || "Agent Card";
  return {
    uri,
    name: title,
    mimeType: MCP_APP_MIME_TYPE,
    ...(opts.description ? { description: String(opts.description).trim() } : {}),
    text: html,
  };
}

/** Formats an MCP tool result combining JSON text and an optional MCP Apps HTML resource block. */
export function buildMcpAppToolResult(
  data: unknown,
  cardState?: McpAppCardState,
  opts: Pick<McpAppUriOptions, "namespace"> = {},
) {
  const content: Array<Record<string, unknown>> = [
    {
      type: "text",
      text: JSON.stringify(data, null, 2),
    },
  ];
  if (cardState) {
    const html = buildMcpAppCardHtml(cardState);
    content.push({
      type: "resource",
      resource: {
        uri: normalizeUiUri(cardState.slug || "agent", opts.namespace),
        mimeType: MCP_APP_MIME_TYPE,
        text: html,
      },
    });
  }
  return { content };
}
