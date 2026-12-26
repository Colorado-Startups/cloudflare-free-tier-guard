// SPDX-License-Identifier: Apache-2.0
// Self-contained URL/host egress guards and control-character checks for edge discovery cards.
// Matches the 23 blocked PRC domains without adding runtime dependencies.

export const PRC_BLOCKED_DOMAINS: readonly string[] = Object.freeze([
  "deepseek.com",
  "moonshot.ai",
  "moonshot.cn",
  "zhipuai.cn",
  "zhipuai.com",
  "bigmodel.cn",
  "baichuan-ai.com",
  "minimax.chat",
  "minimaxi.com",
  "01.ai",
  "aliyun.com",
  "alibabacloud.com",
  "aliyuncs.com",
  "volces.com",
  "bytedance.com",
  "baidu.com",
  "bcebos.com",
  "tencent.com",
  "qcloud.com",
  "huaweicloud.com",
  "sensetime.com",
  "lingyiwanwu.com",
  "gitee.com",
]);

const PRC_EXCLUDED_TOKEN_SET: ReadonlySet<string> = new Set([
  "deepseek",
  "qwen",
  "kimi",
  "moonshot",
  "zhipu",
  "zhipuai",
  "bigmodel",
  "glm",
  "minimax",
  "minimaxi",
  "ernie",
  "doubao",
  "trae",
  "baidu",
  "alibaba",
  "aliyun",
  "alibabacloud",
  "aliyuncs",
  "tencent",
  "bytedance",
  "volces",
  "baichuan",
  "sensetime",
  "lingyiwanwu",
]);

export const UNSAFE_URL_CHARS: ReadonlySet<string> = new Set([
  "`", "$", "\\", ";", "|", "<", ">", "{", "}", '"', "'", " ",
]);

function stripTrailingDots(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 46) {
    end -= 1;
  }
  return value.slice(0, end);
}

export function isBlockedPrcHost(hostname: string): boolean {
  const normalized = stripTrailingDots(String(hostname || "").trim().toLowerCase());
  if (!normalized) return false;
  if (normalized === "cn" || normalized.endsWith(".cn")) return true;
  if (PRC_BLOCKED_DOMAINS.some((domain) => normalized === domain || normalized.endsWith(`.${domain}`))) {
    return true;
  }
  return normalized.split(".").some((label) =>
    label.split("-").some((part) => PRC_EXCLUDED_TOKEN_SET.has(part)),
  );
}

export function hasControlOrLoneSurrogate(text: string): boolean {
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

export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

export function requireSafeText(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  const clean = value.trim();
  if (!clean || hasControlOrLoneSurrogate(clean)) {
    throw new TypeError(`${label} must be a non-empty string without control characters or unpaired surrogates`);
  }
  return clean;
}

export function assertSafeHttpsUrl(rawUrl: unknown, label: string): string {
  const clean = requireSafeText(rawUrl, label);
  if (clean.slice(0, 8).toLowerCase() !== "https://") {
    throw new TypeError(`${label} must use https://`);
  }
  for (let i = 0; i < clean.length; i += 1) {
    if (clean.charCodeAt(i) <= 32 || UNSAFE_URL_CHARS.has(clean[i]!)) {
      throw new TypeError(`${label} contains unsafe characters`);
    }
  }
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    throw new TypeError(`${label} is not a valid URL`);
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || !parsed.hostname) {
    throw new TypeError(`${label} must be a valid https:// URL without embedded credentials`);
  }
  if (isBlockedPrcHost(parsed.hostname)) {
    throw new TypeError(`${label} cannot target blocked PRC hosts: ${parsed.hostname}`);
  }
  return parsed.toString();
}
