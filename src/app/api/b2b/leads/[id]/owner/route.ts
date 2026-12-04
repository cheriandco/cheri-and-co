import { deny } from "@/lib/auth/access";
import { readJson } from "@/lib/validate";
import { setLeadOwner } from "@/services";
import { handle, json, liveOnly, notFound } from "../../../_http";

/** Sets or clears the owner of a lead: { ownerId: "<user id>" | null }. An owner or admin may name any member of the organisation; any other writer may name only themselves
 *  or clear the owner (see src/services/assignment.ts). The person is always checked on the server. */
export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = await deny("pipeline:write", req);
  if (denied) return denied;
  const off = await liveOnly();
  if (off) return off;
  const body = await readJson(req);
  if (!body || !("ownerId" in body) || (body.ownerId !== null && typeof body.ownerId !== "string")) return json({ error: "Send { ownerId } as a person's id, or null to clear" }, 400);
  const { id } = await ctx.params;
  return handle(async () => {
    const lead = await setLeadOwner(id, body.ownerId as string | null);
    return lead ? json({ lead }) : notFound();
  });
}
