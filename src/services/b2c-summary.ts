/** B2C enquiry counts for the live dashboard and the Orchestrator (live organisations only).
 *  Runs as the signed-in user's own Supabase session (RLS applies; the organisation comes from the verified session, never from a request). It reads through the
 *  existing `listEnquiries` (no new query for enquiries) plus one small read of the open B2C follow-up tasks. It never writes, never calls an AI provider or any outside
 *  service, and never throws to its caller: a broken read becomes a state the page can show, so it cannot take the dashboard down. */
import { cache } from "react";
import { isLiveOrg } from "@/lib/auth/access";
import { ENQUIRY_SUMMARY_LIMIT, summarizeEnquiries, type B2cEnquirySummary } from "@/lib/b2c-summary";
import type { Enquiry } from "@/types/enquiry";
import { NotSetUpError, listEnquiries } from "./b2c-live";
import { ctx } from "./live";

const PAGE = 100; // the API's own page maximum

async function readEnquiries(): Promise<Enquiry[]> {
  const all: Enquiry[] = [];
  for (let offset = 0; all.length < ENQUIRY_SUMMARY_LIMIT; offset += PAGE) {
    const { items, page } = await listEnquiries({ limit: PAGE, offset });
    all.push(...items);
    if (!page.hasMore) break;
  }
  return all.slice(0, ENQUIRY_SUMMARY_LIMIT);
}

/** The open follow-up tasks of B2C enquiries, or null when they cannot be read (the enquiry counts are then shown without follow-up figures). */
async function readOpenFollowUps(): Promise<{ dueAt: string | null }[] | null> {
  try {
    const { supabase, orgId } = await ctx();
    const { data, error } = await supabase.from("tasks").select("due_at").eq("org_id", orgId).eq("source", "B2C enquiry").eq("status", "open").limit(ENQUIRY_SUMMARY_LIMIT);
    if (error) return null;
    return ((data ?? []) as { due_at: string | null }[]).map((r) => ({ dueAt: r.due_at }));
  } catch {
    return null;
  }
}

/** null for a demo organisation: it keeps its sample conversations and never reads the enquiry tables. */
async function summaryOnce(): Promise<B2cEnquirySummary | null> {
  if (!(await isLiveOrg())) return null;
  try {
    const rows = await readEnquiries();
    return summarizeEnquiries(rows, rows.length ? await readOpenFollowUps() : [], new Date());
  } catch (e) {
    return { state: e instanceof NotSetUpError ? "not_set_up" : "unavailable" };
  }
}
/** The dashboard page asks twice (summary and Orchestrator); `cache` makes that one read per request. */
export const getB2cEnquirySummary: () => Promise<B2cEnquirySummary | null> = cache(summaryOnce);
