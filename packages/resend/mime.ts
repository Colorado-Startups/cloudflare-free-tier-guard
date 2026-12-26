// SPDX-License-Identifier: Apache-2.0
// Zero-dependency RFC 5322 / RFC 2047 / RFC 2045 plain-text MIME builder.
// Zero node:* imports: compatible with Cloudflare Workers (workerd) and Node >=24.

const BASE64_LINE = 76;
const WORD_BYTES = 45;
const HEADER_CONTROL_RE = /[\r\n\u0000-\u001f\u007f]+/g;
const HEADER_CONTROL_TEST_RE = /[\r\n\u0000-\u001f\u007f]/;
const ADDR_FORBIDDEN_RE = /[\s<>,;"'\\():[\]]/;
const encoder = new TextEncoder();

function validateAddrSpec(raw: unknown, errorMessage: string): string {
  if (typeof raw !== "string" || HEADER_CONTROL_TEST_RE.test(raw)) {
    throw new TypeError(errorMessage);
  }
  const value = raw.trim();
  if (!value || ADDR_FORBIDDEN_RE.test(value)) {
    throw new TypeError(errorMessage);
  }
  const parts = value.split("@");
  if (parts.length !== 2) {
    throw new TypeError(errorMessage);
  }
  const [local, domain] = parts as [string, string];
  if (!local || !domain || domain.startsWith(".") || domain.endsWith(".") || domain.includes("..")) {
    throw new TypeError(errorMessage);
  }
  return value;
}

export interface SendEmailBindingLike<TMessage = unknown> {
  send(message: TMessage): Promise<unknown>;
}

export interface PlainTextEmailOptions {
  readonly from: string;
  readonly fromName?: string | undefined;
  readonly to: string;
  readonly subject: string;
  readonly bodyText: string;
  readonly date?: Date | undefined;
  readonly messageId?: string | undefined;
}

/**
 * Collapses CR/LF and ASCII control characters into single spaces to prevent
 * MIME header injection.
 */
export function singleLine(text: string): string {
  return String(text ?? "")
    .replace(HEADER_CONTROL_RE, " ")
    .replace(/ {2,}/g, " ")
    .trim();
}

function toBase64(text: string): string {
  const bytes = encoder.encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

/**
 * Encodes UTF-8 header text into RFC 2047 Base64 encoded-words of at most 45
 * UTF-8 bytes per chunk (75 characters total), never splitting a code point.
 */
export function encodeRfc2047Words(text: string): string {
  const clean = singleLine(text);
  if (!clean) {
    return "";
  }
  const chunks: string[] = [""];
  let bytes = 0;
  for (const ch of clean) {
    const size = encoder.encode(ch).length;
    if (bytes + size > WORD_BYTES && chunks[chunks.length - 1]!.length > 0) {
      chunks.push("");
      bytes = 0;
    }
    chunks[chunks.length - 1] = `${chunks[chunks.length - 1]}${ch}`;
    bytes += size;
  }
  return chunks.map((chunk) => `=?utf-8?B?${toBase64(chunk)}?=`).join("\r\n ");
}

/**
 * Builds an RFC 5322 plain-text message with Base64 body transfer encoding
 * so body newlines can never inject headers and lines stay within 76 chars.
 */
export function buildRawPlainTextEmail(options: PlainTextEmailOptions): string {
  const from = validateAddrSpec(options.from, "from must be a valid email address");
  const to = validateAddrSpec(options.to, "to must be a valid email address");
  const domain = from.slice(from.indexOf("@") + 1);
  const dateHeader = (options.date ?? new Date()).toUTCString().replace(/GMT$/, "+0000");
  const messageId =
    options.messageId === undefined
      ? `${crypto.randomUUID()}@${domain}`
      : validateAddrSpec(options.messageId, "messageId must be a valid Message-ID");
  const encodedFromName = options.fromName !== undefined ? encodeRfc2047Words(options.fromName) : "";
  const fromHeader = encodedFromName ? `${encodedFromName} <${from}>` : `<${from}>`;
  const encodedBody = toBase64(String(options.bodyText ?? ""));
  const bodyLines = encodedBody.match(new RegExp(`.{1,${BASE64_LINE}}`, "g")) ?? [""];

  return [
    `Date: ${dateHeader}`,
    `From: ${fromHeader}`,
    `To: <${to}>`,
    `Message-ID: <${messageId}>`,
    `Subject: ${encodeRfc2047Words(options.subject)}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    ...bodyLines,
  ].join("\r\n");
}

export interface SendPlainTextEmailOptions<TMessage> extends PlainTextEmailOptions {
  readonly createMessage: (from: string, to: string, raw: string) => TMessage;
  readonly onError?: ((err: unknown) => void) | undefined;
}

/**
 * Best-effort wrapper around a Cloudflare `send_email` binding (or compatible
 * mock). Uses caller-supplied `createMessage` so this module stays free of
 * `cloudflare:email` imports and works in both `workerd` and Node unit tests.
 */
export async function sendPlainTextEmail<TMessage>(
  binding: SendEmailBindingLike<TMessage> | undefined,
  options: SendPlainTextEmailOptions<TMessage>,
): Promise<boolean> {
  if (!binding) {
    return false;
  }
  try {
    const raw = buildRawPlainTextEmail(options);
    await binding.send(options.createMessage(options.from.trim(), options.to.trim(), raw));
    return true;
  } catch (err) {
    options.onError?.(err);
    return false;
  }
}
