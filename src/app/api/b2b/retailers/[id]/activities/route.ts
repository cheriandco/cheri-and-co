import { deny } from "@/lib/auth/access";
import { liveRetailerActivities } from "@/services/b2b-activities";
import { handle, json, liveOnly, notFound } from "../../../_http";

/** Every sales activity recorded on a retailer's leads, newest first. */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = await deny("data:read", req);
  if (denied) return denied;
  const off = await liveOnly();
  if (off) return off;
  const { id } = await ctx.params;
  const limit = Number(new URL(req.url).searchParams.get("limit") ?? "");
  return handle(async () => {
    const items = await liveRetailerActivities(id, { limit: Number.isFinite(limit) && limit > 0 ? limit : undefined });
    return items ? json({ activities: items }) : notFound();
  });
}
