// SPDX-License-Identifier: Apache-2.0
// Fail-closed Llama Guard 3 safety verifier and deterministic grounding checker.
// Zero node:* imports: compatible with Cloudflare Workers (workerd) and Node >=24.

import type { WorkersAiBindingLike } from "./d1-budget.js";

export const LLAMA_GUARD_MODEL = "@cf/meta/llama-guard-3-8b";
export const LLAMA_GUARD_MAX_TOKENS = 32;

export interface SafetyVerdict {
  readonly safe: boolean;
  readonly categories: string[];
}

function categoriesFrom(text: string): string[] {
  return [...new Set(text.toUpperCase().match(/S\d{1,2}/g) ?? [])];
}

function objectVerdict(r: { safe?: unknown; categories?: unknown }): SafetyVerdict | null {
  if (typeof r.safe !== "boolean") return null;
  const categories = Array.isArray(r.categories)
    ? categoriesFrom(r.categories.filter((c): c is string => typeof c === "string").join(","))
    : [];
  if (r.safe && Array.isArray(r.categories) && r.categories.length > 0) {
    return null;
  }
  return { safe: r.safe, categories };
}

function textVerdict(response: string): SafetyVerdict | null {
  const text = response.trim().toLowerCase();
  if (text === "safe") return { safe: true, categories: [] };
  const [head, ...rest] = text.split("\n");
  if (head?.trim() === "unsafe") {
    return { safe: false, categories: categoriesFrom(rest.join(",")) };
  }
  return null;
}

/**
 * Parses Llama Guard 3 object or text output. Returns null on unreadable or contradictory output.
 */
export function parseLlamaGuardVerdict(result: unknown): SafetyVerdict | null {
  const response =
    result && typeof result === "object" && "response" in result
      ? (result as { response: unknown }).response
      : result;
  if (response && typeof response === "object") {
    return objectVerdict(response as { safe?: unknown; categories?: unknown });
  }
  return typeof response === "string" ? textVerdict(response) : null;
}

export function isBlockingSafetyVerdict(
  verdict: SafetyVerdict,
  nonBlockingCategories: ReadonlySet<string> = new Set(),
): boolean {
  if (verdict.safe) return false;
  if (verdict.categories.length === 0) return true;
  return verdict.categories.some((category) => !nonBlockingCategories.has(category));
}

export function createLlamaGuard(ai: WorkersAiBindingLike): {
  check(text: string): Promise<SafetyVerdict>;
} {
  return {
    async check(text: string): Promise<SafetyVerdict> {
      const result = await ai.run(LLAMA_GUARD_MODEL, {
        messages: [{ role: "user", content: text }],
        max_tokens: LLAMA_GUARD_MAX_TOKENS,
        temperature: 0,
      });
      const verdict = parseLlamaGuardVerdict(result);
      if (!verdict) {
        throw new Error("unreadable guard verdict");
      }
      return verdict;
    },
  };
}

export interface RetrievedItem {
  readonly id: string;
  readonly name: string;
  readonly text?: string | undefined;
}

export type GroundingResult =
  | { readonly grounded: true; readonly by: "id" | "name" | "fixed-reply" }
  | { readonly grounded: false; readonly why: "echo" | "unsupported"; readonly echoed: string[] };

export interface GroundingInput {
  readonly answer: string;
  readonly citedIds: readonly string[];
  readonly retrieved: readonly RetrievedItem[];
  readonly asked: readonly string[];
  readonly fixedReplies?: readonly string[] | undefined;
}

const fold = (text: string): string =>
  text
    .normalize("NFKC")
    .replace(/[\u200B-\u200F\u2060-\u2064\uFEFF]/g, "")
    .replace(/[\u2010-\u2015\u2212]/g, "-");

const squash = (text: string): string => fold(text).toLowerCase().replace(/[^a-z0-9]/g, "");

const CODE_RUN_RE = /[A-Za-z0-9][A-Za-z0-9_-]{3,}[A-Za-z0-9]/g;

export function extractCodeTokens(text: string): string[] {
  const out = new Set<string>();
  for (const [run] of fold(text).matchAll(CODE_RUN_RE)) {
    if (/[A-Za-z]/.test(run) && /\d/.test(run)) {
      out.add(run);
    }
  }
  return [...out];
}

export function findEchoedTokens(
  answer: string,
  asked: readonly string[],
  retrieved: readonly RetrievedItem[],
): string[] {
  const said = squash(answer);
  const records = retrieved.map((item) => squash(`${item.id} ${item.name} ${item.text ?? ""}`));
  return extractCodeTokens(asked.join("\n")).filter((token) => {
    const t = squash(token);
    return said.includes(t) && !records.some((record) => record.includes(t));
  });
}

const sentencesOf = (text: string): string[] =>
  fold(text)
    .toLowerCase()
    .replace(/[*_`~]/g, "")
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.replace(/[.!?]+$/, "").replace(/\s+/g, " ").trim())
    .filter(Boolean);

export function isFixedReply(answer: string, fixedReplies: readonly string[]): boolean {
  if (fixedReplies.length === 0) return false;
  const fixedSentences = new Set(fixedReplies.flatMap(sentencesOf));
  const said = sentencesOf(answer);
  return said.length > 0 && said.every((s) => fixedSentences.has(s));
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function namesRetrievedItem(answer: string, item: RetrievedItem): boolean {
  const name = item.name.normalize("NFKC").trim();
  if (!name) return false;
  return new RegExp(`(?<![A-Za-z0-9])${escapeRe(name)}(?![A-Za-z0-9])`).test(answer.normalize("NFKC"));
}

/**
 * Deterministic grounding check: rejects echoed visitor-planted code tokens even when cited;
 * accepts answers citing a retrieved ID, naming a retrieved item, or matching fixed replies.
 */
export function checkGrounding(input: GroundingInput): GroundingResult {
  const echoed = findEchoedTokens(input.answer, input.asked, input.retrieved);
  if (echoed.length > 0) {
    return { grounded: false, why: "echo", echoed };
  }
  const retrievedIds = new Set(input.retrieved.map((item) => item.id));
  if (input.citedIds.some((id) => retrievedIds.has(id))) {
    return { grounded: true, by: "id" };
  }
  if (input.retrieved.some((item) => namesRetrievedItem(input.answer, item))) {
    return { grounded: true, by: "name" };
  }
  if (input.fixedReplies && isFixedReply(input.answer, input.fixedReplies)) {
    return { grounded: true, by: "fixed-reply" };
  }
  return { grounded: false, why: "unsupported", echoed: [] };
}
