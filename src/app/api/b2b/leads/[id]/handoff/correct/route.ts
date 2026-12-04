import { deny } from "@/lib/auth/access";
import { parseCorrectionInput } from "@/lib/b2b-handoff";
import { readJson } from "@/lib/validate";
import { liveCorrectHandoff } from "@/services/b2b-handoff";
import { handle, json, liveOnly, notFound } from "../../../../_http";

/** Corrects a wrong handoff: { reason }. Owner and admin only, and the reason is required. Nothing is deleted or edited: the handoff record is kept and marked corrected
 *  (who, when, why) and written to the activity log; the linked customer and order stay as they are and the lead's stage is untouched. The lead can then be handed off again. */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = await deny("handoff:correct", req);
  if (denied) return denied;
  const off = await liveOnly();
  if (off) return off;
  const parsed = parseCorrectionInput(await readJson(req));
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  const { id } = await ctx.params;
  return handle(async () => {
    const handoff = await liveCorrectHandoff(id, parsed.reason);
    return handoff ? json({ handoff }) : notFound();
  });
}
