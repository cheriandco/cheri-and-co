/** Read-only report of customers who already share an email, Instagram handle or phone (and of possible phone matches), for live organisations.
 *  It calls public.customer_duplicate_groups, which only reads, and it never merges or changes a record. Returns null when it cannot be read
 *  (not set up, not signed in to a live organisation, or a database error): a caller must not read null as "no duplicates". */
import { ctx } from "./live";

export interface DuplicateGroup { field: "email" | "instagram" | "phone"; key: string; customerIds: string[] }
export interface DuplicateReport { groups: DuplicateGroup[]; possiblePhoneMatches: string[][] }

export async function liveDuplicateReport(): Promise<DuplicateReport | null> {
  try {
    const { supabase, orgId } = await ctx();
    const { data, error } = await supabase.rpc("customer_duplicate_groups", { p_org_id: orgId });
    if (error || !data) return null;
    const d = data as { groups?: { field: DuplicateGroup["field"]; key: string; customer_ids: string[] }[]; possible?: { customer_ids: string[] }[] };
    return {
      groups: (d.groups ?? []).map((g) => ({ field: g.field, key: g.key, customerIds: g.customer_ids })),
      possiblePhoneMatches: (d.possible ?? []).map((p) => p.customer_ids),
    };
  } catch { return null; }
}
