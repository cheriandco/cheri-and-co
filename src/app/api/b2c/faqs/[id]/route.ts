import { deny } from "@/lib/auth/access";
import { can } from "@/lib/auth/roles";
import { getAuthUser } from "@/lib/auth/session";
import { NextResponse } from "next/server";
import { parseFaqPatch } from "@/lib/b2c-live/faq-validate";
import { readJson } from "@/lib/validate";
import { updateFaq } from "@/services/b2c-faq";
import { faqResponse, withFaqErrors } from "../_http";

/** PATCH /api/b2c/faqs/:id { topic?, answer?, keywords?, status? }. Edit, archive or restore an FAQ. Approving one, or changing an approved one, needs the
 *  approval permission (owner, admin or approver); the database enforces the same rule. The agent only ever uses approved FAQs. */
export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = await deny("enquiries:write", req);
  if (denied) return denied;
  const parsed = parseFaqPatch(await readJson(req));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error, ...(parsed.issues ? { issues: parsed.issues } : {}) }, { status: parsed.issues ? 422 : 400 });
  // Approving is a decision, not an edit: it needs the approval permission (the database trigger enforces the same rule).
  if (parsed.value.status === "approved" && !can((await getAuthUser())?.role, "approvals:decide")) return NextResponse.json({ error: "You do not have permission to approve an FAQ." }, { status: 403 });
  const { id } = await ctx.params;
  return withFaqErrors(async () => faqResponse(await updateFaq(id, parsed.value)));
}
