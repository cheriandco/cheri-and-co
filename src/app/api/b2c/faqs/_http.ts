import { AuthError, ConflictError, errorResponse } from "@/lib/auth/access";
import { NextResponse } from "next/server";
import { FaqNotSetUpError, type FaqResult } from "@/services/b2c-faq";
import type { Faq } from "@/types/enquiry";

const NO_STORE = { "Cache-Control": "no-store" } as const;
const STATUS = { not_live: 404, not_found: 404, not_allowed: 403 } as const;

export async function withFaqErrors(fn: () => Promise<NextResponse>): Promise<NextResponse> {
  try { return await fn(); } catch (e) {
    if (e instanceof FaqNotSetUpError) return NextResponse.json({ error: e.message }, { status: 503, headers: NO_STORE });
    if (e instanceof AuthError || e instanceof ConflictError) return errorResponse(e);
    console.error("[b2c-faq]", e instanceof Error ? `${e.name}: ${e.message}` : "unknown error");
    return NextResponse.json({ error: "The request could not be completed because of a server error. The server log has the details." }, { status: 500, headers: NO_STORE });
  }
}

export function faqResponse(res: FaqResult<{ faq: Faq }>, okStatus = 200): NextResponse {
  return res.ok ? NextResponse.json({ data: res.faq }, { status: okStatus, headers: NO_STORE }) : NextResponse.json({ error: res.error }, { status: STATUS[res.reason], headers: NO_STORE });
}
