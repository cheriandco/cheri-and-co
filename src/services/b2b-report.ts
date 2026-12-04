/** B2B sales report (milestone B-6), live organisations only. One call to the read-only database function public.b2b_sales_report, which does all the counting
 *  inside the database (no lead, task or activity row is downloaded). The function is in a migration that is not applied until the owner applies it, and it also
 *  needs the B-1, B-3 and B-4 tables: until then this throws SalesReportNotSetUpError (the API answers 503). */
import { REPORT_STALE_DAYS, type ReportWindow, type SalesReport } from "@/lib/b2b-report";
import { ctx, fail } from "./live";

export class SalesReportNotSetUpError extends Error {
  constructor() { super("The sales report is not set up yet. Its database migration, or one of the earlier B2B migrations it reads, has not been applied."); this.name = "SalesReportNotSetUpError"; }
}
/** Function missing (PGRST202 / 42883) or a table or column it reads missing (42P01 / 42703 / PGRST205). */
const notSetUp = (e: { code?: string; message: string }) => ["PGRST202", "42883", "42P01", "42703", "PGRST205"].includes(e.code ?? "") || /b2b_sales_report|schema cache|lead_activities|lead_stage_history|trigger_key/i.test(e.message);

export async function liveSalesReport(w: Pick<ReportWindow, "from" | "to" | "bucket">): Promise<SalesReport> {
  const { supabase, orgId } = await ctx();
  const { data, error } = await supabase.rpc("b2b_sales_report", { p_org_id: orgId, p_from: w.from, p_to: w.to, p_stale_days: REPORT_STALE_DAYS, p_bucket: w.bucket });
  if (error) {
    if (notSetUp(error)) throw new SalesReportNotSetUpError();
    fail(error);
  }
  return data as SalesReport;
}
