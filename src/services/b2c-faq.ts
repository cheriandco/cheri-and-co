/** The owner's approved FAQs for the B2C agent (live organisations only). Everything runs through the signed-in user's own Supabase session (RLS plus an explicit
 *  org filter); the organisation always comes from the verified session, never from a request. Only an owner, admin or approver may approve an FAQ: the route checks
 *  the permission and the database trigger (migration 20261125) enforces it again. An FAQ the agent may use is status "approved"; nothing else is ever given to it. */
import { isLiveOrg } from "@/lib/auth/access";
import type { FaqInput, FaqPatch } from "@/lib/b2c-live/faq-validate";
import { isUuid } from "@/lib/b2c-live/validate";
import type { Faq } from "@/types/enquiry";
import { ctx, fail, liveLog } from "./live";

export class FaqNotSetUpError extends Error {
  constructor() { super("FAQs are not set up yet. The database migration for them has not been applied."); this.name = "FaqNotSetUpError"; }
}

interface Row { id: string; topic: string; keywords: string[] | null; answer: string; status: Faq["status"]; approved_at: string | null; created_at: string }
const COLS = "id, topic, keywords, answer, status, approved_at, created_at";
const toFaq = (r: Row): Faq => ({ id: r.id, topic: r.topic, keywords: r.keywords ?? [], answer: r.answer, status: r.status, approvedAt: r.approved_at, createdAt: r.created_at });

type DbError = { code?: string; message: string };
const missing = (e: DbError) => e.code === "42P01" || e.code === "PGRST205" || /relation .* does not exist|schema cache|Could not find the table/i.test(e.message);
const refused = (e: DbError | null) => !!e && e.code === "P0001";

export type FaqResult<T> = ({ ok: true } & T) | { ok: false; reason: "not_live" | "not_found" | "not_allowed"; error: string };
const NOT_LIVE = { ok: false as const, reason: "not_live" as const, error: "FAQs are available to signed-in live organisations only." };

/** Every FAQ of this organisation, newest first. Throws FaqNotSetUpError until the migration is applied. */
export async function listFaqs(): Promise<Faq[]> {
  const { supabase, orgId } = await ctx();
  const { data, error } = await supabase.from("enquiry_faqs").select(COLS).eq("org_id", orgId).order("created_at", { ascending: false }).order("id");
  if (error) { if (missing(error)) throw new FaqNotSetUpError(); fail(error); }
  return ((data ?? []) as Row[]).map(toFaq);
}

/** For the agent: approved FAQs only. A missing table (migration not applied) means "no approved FAQs", so drafting still works from the catalogue. */
export async function approvedFaqsForAgent(): Promise<Faq[]> {
  try { return (await listFaqs()).filter((f) => f.status === "approved"); } catch (e) { if (e instanceof FaqNotSetUpError) return []; throw e; }
}

export async function createFaq(input: FaqInput): Promise<FaqResult<{ faq: Faq }>> {
  if (!(await isLiveOrg())) return NOT_LIVE;
  const { supabase, orgId } = await ctx();
  // Always created as a draft: approval is a separate decision by someone allowed to make it.
  const { data, error } = await supabase.from("enquiry_faqs").insert({ org_id: orgId, topic: input.topic, keywords: input.keywords, answer: input.answer, status: "draft" }).select(COLS).single();
  if (error) { if (missing(error)) throw new FaqNotSetUpError(); fail(error); }
  await liveLog({ agent: "b2c", action: "Added an FAQ draft for the B2C agent" });
  return { ok: true, faq: toFaq(data as Row) };
}

/** Edit, approve, archive or restore. The caller (route) has already required approvals:decide for approving or changing an approved FAQ; the database trigger does too. */
export async function updateFaq(id: string, patch: FaqPatch): Promise<FaqResult<{ faq: Faq }>> {
  if (!(await isLiveOrg())) return NOT_LIVE;
  if (!isUuid(id)) return { ok: false, reason: "not_found", error: "FAQ not found." };
  const { supabase, orgId } = await ctx();
  const fields: Record<string, unknown> = {};
  if (patch.topic !== undefined) fields.topic = patch.topic;
  if (patch.keywords !== undefined) fields.keywords = patch.keywords;
  if (patch.answer !== undefined) fields.answer = patch.answer;
  if (patch.status !== undefined) fields.status = patch.status;
  const { data, error } = await supabase.from("enquiry_faqs").update(fields).eq("org_id", orgId).eq("id", id).select(COLS);
  if (refused(error)) return { ok: false, reason: "not_allowed", error: "Only an owner, admin or approver can approve an FAQ or change an approved one." };
  if (error) { if (missing(error)) throw new FaqNotSetUpError(); fail(error); }
  const row = ((data ?? []) as Row[])[0];
  if (!row) return { ok: false, reason: "not_found", error: "FAQ not found." };
  await liveLog({ agent: "b2c", action: patch.status === "approved" ? "Approved an FAQ for the B2C agent" : "Updated an FAQ for the B2C agent" });
  return { ok: true, faq: toFaq(row) };
}
