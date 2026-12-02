import { deny } from "@/lib/auth/access";
import { parseActivityInput } from "@/lib/b2b-activities";
import { readJson } from "@/lib/validate";
import { liveLeadActivities, liveRecordActivity } from "@/services/b2b-activities";
import { handle, json, liveOnly, notFound } from "../../../_http";

type Ctx = { params: Promise<{ id: string }> };

/** A lead's sales activity history, newest first. `?includeStages=true` merges its stage changes (each marked kind "stage_change"); `?limit=` up to 500. */
export async function GET(req: Request, ctx: Ctx) {
  const denied = await deny("data:read", req);
  if (denied) return denied;
  const off = await liveOnly();
  if (off) return off;
  const { id } = await ctx.params;
  const url = new URL(req.url);
  const limit = Number(url.searchParams.get("limit") ?? "");
  return handle(async () => {
    const items = await liveLeadActivities(id, { includeStages: url.searchParams.get("includeStages") === "true", limit: Number.isFinite(limit) && limit > 0 ? limit : undefined });
    return items ? json({ activities: items }) : notFound();
  });
}

/** Records something a person did or heard: { type, description, occurredAt? }. Nothing is sent; this is a record. The creator and last_activity_at are set by the database. */
export async function POST(req: Request, ctx: Ctx) {
  const denied = await deny("pipeline:write", req);
  if (denied) return denied;
  const off = await liveOnly();
  if (off) return off;
  const parsed = parseActivityInput(await readJson(req));
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  const { id } = await ctx.params;
  return handle(async () => {
    const made = await liveRecordActivity(id, parsed.value);
    return made ? json(made, 201) : notFound();
  });
}
