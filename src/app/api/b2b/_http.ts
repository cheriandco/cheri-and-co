import { AuthError, ConflictError, errorResponse, isLiveOrg } from "@/lib/auth/access";
import { NextResponse } from "next/server";
import { ActivitiesNotSetUpError } from "@/services/b2b-activities";
import { FollowUpsNotSetUpError } from "@/services/b2b-followups";
import { HandoffDuplicateCustomerError, HandoffNotSetUpError } from "@/services/b2b-handoff";
import { SalesReportNotSetUpError } from "@/services/b2b-report";

const NO_STORE = { "Cache-Control": "no-store" } as const;
export const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });
export const notFound = () => json({ error: "Not found" }, 404);

/** Lead follow-ups and activity exist only in a live organisation (the sample demo has no leads table). */
export async function liveOnly(): Promise<NextResponse | null> { return (await isLiveOrg()) ? null : notFound(); }

/** Runs a handler: a missing migration becomes 503, permission and conflict errors keep their status, anything else is a logged 500. */
export async function handle(fn: () => Promise<NextResponse>): Promise<NextResponse> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof FollowUpsNotSetUpError || e instanceof ActivitiesNotSetUpError || e instanceof SalesReportNotSetUpError || e instanceof HandoffNotSetUpError) return json({ error: e.message }, 503);
    if (e instanceof HandoffDuplicateCustomerError) return json({ error: e.message, matches: e.matches }, 409);
    if (e instanceof AuthError || e instanceof ConflictError) return errorResponse(e);
    console.error("[b2b]", e instanceof Error ? e.name : "unknown error");
    return json({ error: "The request could not be completed because of a server error. The server log has the details." }, 500);
  }
}
