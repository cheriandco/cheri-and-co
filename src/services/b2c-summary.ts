/** B2C enquiry counts for the live dashboard and the Orchestrator (live organisations only).
 *  Runs as the signed-in user's own Supabase session (RLS applies; the organisation comes from the verified session, never from a request). It reads through the
 *  existing `listEnquiries` (no new query for enquiries) plus one small read of the open B2C follow-up tasks. It never writes, never calls an AI provider or any outside
 *  service, and never throws to its caller: a broken read becomes a state the page can show, so it cannot take the dashboard down. */
import { cache } from "react";
import { isLiveOrg } from "@/lib/auth/access";
import { PENDING_TASK_STATUSES } from "@/lib/task-rules";
import { ENQUIRY_SUMMARY_LIMIT, NEEDS_A_PERSON, summarizeEnquiries, type B2cEnquirySummary } from "@/lib/b2c-summary";
import type { Enquiry } from "@/types/enquiry";
import { NotSetUpError, listEnquiries } from "./b2c-live";
import { readyToBuy } from "./b2c-view";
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
    const { data, error } = await supabase.from("tasks").select("due_at").eq("org_id", orgId).eq("source", "B2C enquiry").in("status", [...PENDING_TASK_STATUSES]).limit(ENQUIRY_SUMMARY_LIMIT);
    if (error) return null;
    return ((data ?? []) as { due_at: string | null }[]).map((r) => ({ dueAt: r.due_at }));
  } catch {
    return null;
  }
}

/** Of the enquiries that need a person (oldest first, at most 100), the ids whose customer wording says ready to buy. null when the messages could not be read:
 *  readyToBuy() itself swallows a failed read and returns an empty set, which would be indistinguishable from "none", so this checks the table is readable first. */
async function readReadyIds(rows: Enquiry[]): Promise<Set<string> | null> {
  const ids = rows.filter((r) => NEEDS_A_PERSON.includes(r.status)).sort((a, b) => a.lastMessageAt.localeCompare(b.lastMessageAt) || a.id.localeCompare(b.id)).slice(0, 100).map((r) => r.id);
  if (!ids.length) return new Set();
  try {
    const { supabase, orgId } = await ctx();
    const probe = await supabase.from("enquiry_messages").select("id").eq("org_id", orgId).limit(1);
    if (probe.error) return null;
    return await readyToBuy(ids);
  } catch {
    return null;
  }
}

/** null for a demo organisation: it keeps its sample conversations and never reads the enquiry tables. */
async function summaryOnce(): Promise<B2cEnquirySummary | null> {
  if (!(await isLiveOrg())) return null;
  try {
    const rows = await readEnquiries();
    return summarizeEnquiries(rows, rows.length ? await readOpenFollowUps() : [], new Date(), ENQUIRY_SUMMARY_LIMIT, rows.length ? await readReadyIds(rows) : null);
  } catch (e) {
    return { state: e instanceof NotSetUpError ? "not_set_up" : "unavailable" };
  }
}
/** The dashboard page asks twice (summary and Orchestrator); `cache` makes that one read per request. */
export const getB2cEnquirySummary: () => Promise<B2cEnquirySummary | null> = cache(summaryOnce);
