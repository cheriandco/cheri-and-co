/** What the agent may rely on: approved products and approved FAQs of ONE organisation (the caller passes only that organisation's rows). Pure.
 *  Approved product = an active or low-stock catalogue record. A draft or archived product is never given to the agent.
 *  Approved FAQ = status "approved". A draft or archived FAQ is never given to the agent. An FAQ whose answer trips the claim guard is left out.
 *  Prices and stock figures are NOT passed: Tally is the source of truth for them, so the agent cannot state them. */
import { recommendProducts } from "@/lib/b2c-live/recommend";
import { replyViolations } from "@/lib/b2c-live/reply";
import type { Product } from "@/types";
import type { Faq } from "@/types/enquiry";

export interface KnowledgeProduct { id: string; name: string; category: string | null; description: string | null }
export interface KnowledgeFaq { id: string; topic: string; answer: string }
export interface Knowledge { products: KnowledgeProduct[]; faqs: KnowledgeFaq[]; skippedFaqs: number }

export const MAX_PRODUCTS = 4;
export const MAX_FAQS = 12;

const words = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);

/** How many of the FAQ's keywords (all of whose words appear) occur in the enquiry. */
export function faqHits(text: string, f: Pick<Faq, "keywords" | "topic">): number {
  const w = new Set(words(text));
  const kws = f.keywords.length ? f.keywords : [f.topic];
  return kws.filter((k) => { const ks = words(k); return ks.length > 0 && ks.every((x) => w.has(x)); }).length;
}

export function selectKnowledge(text: string, products: readonly Product[], faqs: readonly Faq[], pinnedProductId?: string | null): Knowledge {
  const usable = products.filter((p) => p.status === "active" || p.status === "low_stock");
  const recs = recommendProducts(text, [...usable], { pinnedProductId: pinnedProductId ?? null, limit: MAX_PRODUCTS });
  const prods = recs.map((r) => ({ id: r.productId, name: r.name, category: r.category || null, description: r.description?.trim() || null }));

  const approved = faqs.filter((f) => f.status === "approved");
  const clean = approved.filter((f) => replyViolations(f.answer).length === 0);
  const ranked = clean.map((f) => ({ f, hits: faqHits(text, f) })).sort((a, b) => b.hits - a.hits || a.f.topic.localeCompare(b.f.topic) || a.f.id.localeCompare(b.f.id));
  return {
    products: prods,
    faqs: ranked.slice(0, MAX_FAQS).map(({ f }) => ({ id: f.id, topic: f.topic, answer: f.answer })),
    skippedFaqs: approved.length - clean.length,
  };
}

/** True when an approved FAQ's keywords match the enquiry (used to let a material or durability question through to the FAQ). */
export const hasMatchingFaq = (text: string, faqs: readonly Faq[]): boolean => faqs.some((f) => f.status === "approved" && faqHits(text, f) > 0);
