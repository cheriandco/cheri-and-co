import { deny } from "@/lib/auth/access";
import { liveCreateStaleFollowUps, liveStaleLeads } from "@/services/b2b-followups";
import { handle, json, liveOnly } from "../_http";

/** Open leads with no stage change for the stale window, and whether each already has a recent stale-lead task. Read only. */
export async function GET(req: Request) {
  const denied = await deny("data:read", req);
  if (denied) return denied;
  const off = await liveOnly();
  if (off) return off;
  return handle(async () => json(await liveStaleLeads()));
}

/** Creates one follow-up task for each stale lead that has none from the stale window (at most 50 a run). A person triggers it; nothing schedules it. */
export async function POST(req: Request) {
  const denied = await deny("tasks:write", req);
  if (denied) return denied;
  const off = await liveOnly();
  if (off) return off;
  return handle(async () => json(await liveCreateStaleFollowUps()));
}
