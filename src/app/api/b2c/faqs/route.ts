import { deny, isLiveOrg } from "@/lib/auth/access";
import { NextResponse } from "next/server";
import { parseFaqInput } from "@/lib/b2c-live/faq-validate";
import { readJson } from "@/lib/validate";
import { createFaq, listFaqs } from "@/services/b2c-faq";
import { faqResponse, withFaqErrors } from "./_http";

/** GET /api/b2c/faqs. This organisation's FAQs (draft, approved and archived). Live organisations only. */
export async function GET() {
  const denied = await deny("data:read");
  if (denied) return denied;
  return withFaqErrors(async () => {
    if (!(await isLiveOrg())) return NextResponse.json({ error: "FAQs are available to signed-in live organisations only." }, { status: 404 });
    return NextResponse.json({ data: await listFaqs() }, { headers: { "Cache-Control": "no-store" } });
  });
}

/** POST /api/b2c/faqs { topic, answer, keywords? }. Adds an FAQ as a DRAFT. A draft is never used by the agent: approving it is a separate step (PATCH). */
export async function POST(req: Request) {
  const denied = await deny("enquiries:write", req);
  if (denied) return denied;
  const parsed = parseFaqInput(await readJson(req));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error, ...(parsed.issues ? { issues: parsed.issues } : {}) }, { status: parsed.issues ? 422 : 400 });
  return withFaqErrors(async () => faqResponse(await createFaq(parsed.value), 201));
}

