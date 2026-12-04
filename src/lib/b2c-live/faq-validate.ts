/** Input validation for the FAQ API. Pure. An FAQ is the owner's own written answer; the claim guard refuses wording that needs client-approved claims. */
import { replyViolations } from "./reply";
import { cleanMessage, isUuid } from "./validate";

export const FAQ_STATUSES = ["draft", "approved", "archived"] as const;
export type FaqStatus = (typeof FAQ_STATUSES)[number];

export interface FaqInput { topic: string; keywords: string[]; answer: string }
export interface FaqPatch { topic?: string; keywords?: string[]; answer?: string; status?: FaqStatus }
type Parsed<T> = { ok: true; value: T } | { ok: false; error: string; issues?: string[] };

const line = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() && v.trim().length <= max && !/[\u0000-\u001f<>]/.test(v) ? v.trim().replace(/\s+/g, " ") : null);

export function parseKeywords(v: unknown): string[] | null {
  if (v === undefined || v === null) return [];
  const raw = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,\n]/) : null;
  if (!raw || raw.length > 20) return null;
  const out: string[] = [];
  for (const k of raw) { const t = line(k, 40)?.toLowerCase(); if (!t) { if (typeof k === "string" && !k.trim()) continue; return null; } if (!out.includes(t)) out.push(t); }
  return out;
}

const answerIssues = (a: string) => replyViolations(a).map((x) => `${x.label}: "${x.match}"`);

export function parseFaqInput(b: Record<string, unknown> | null): Parsed<FaqInput> {
  if (!b) return { ok: false, error: "Send { topic, answer, keywords? }." };
  const topic = line(b.topic, 120);
  if (!topic) return { ok: false, error: "Enter a topic of 1 to 120 characters, plain text." };
  const answer = cleanMessage(b.answer, 1000);
  if (!answer) return { ok: false, error: "Enter the approved answer (1 to 1000 characters, plain text)." };
  const keywords = parseKeywords(b.keywords);
  if (!keywords) return { ok: false, error: "Keywords: up to 20 words or phrases, each up to 40 characters." };
  const issues = answerIssues(answer);
  if (issues.length) return { ok: false, error: "The answer contains wording that needs client-approved claims (a price, offer, material or similar).", issues };
  return { ok: true, value: { topic, keywords, answer } };
}

export function parseFaqPatch(b: Record<string, unknown> | null): Parsed<FaqPatch> {
  if (!b) return { ok: false, error: "Send the fields to change." };
  const out: FaqPatch = {};
  if (b.topic !== undefined) { const t = line(b.topic, 120); if (!t) return { ok: false, error: "Enter a topic of 1 to 120 characters, plain text." }; out.topic = t; }
  if (b.answer !== undefined) {
    const a = cleanMessage(b.answer, 1000);
    if (!a) return { ok: false, error: "Enter the approved answer (1 to 1000 characters, plain text)." };
    const issues = answerIssues(a);
    if (issues.length) return { ok: false, error: "The answer contains wording that needs client-approved claims (a price, offer, material or similar).", issues };
    out.answer = a;
  }
  if (b.keywords !== undefined) { const k = parseKeywords(b.keywords); if (!k) return { ok: false, error: "Keywords: up to 20 words or phrases, each up to 40 characters." }; out.keywords = k; }
  if (b.status !== undefined) { if (typeof b.status !== "string" || !(FAQ_STATUSES as readonly string[]).includes(b.status)) return { ok: false, error: "Status must be draft, approved or archived." }; out.status = b.status as FaqStatus; }
  if (Object.keys(out).length === 0) return { ok: false, error: "Nothing to change." };
  return { ok: true, value: out };
}

export { isUuid };
