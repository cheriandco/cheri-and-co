import { deny } from "@/lib/auth/access";
import { parseLeadTaskPatch } from "@/lib/b2b-followups";
import { readJson } from "@/lib/validate";
import { liveUpdateLeadTask } from "@/services/b2b-followups";
import { parseDue } from "@/services/live-map";
import { handle, json, liveOnly, notFound } from "../../../../_http";

type Ctx = { params: Promise<{ id: string; taskId: string }> };

/** Edits or completes a lead's task: any of { title, due, priority, description, status }. The lead and the trigger cannot be changed. */
export async function PATCH(req: Request, ctx: Ctx) {
  const denied = await deny("tasks:write", req);
  if (denied) return denied;
  const off = await liveOnly();
  if (off) return off;
  const patch = parseLeadTaskPatch(await readJson(req));
  if (!patch) return json({ error: "Invalid change: give a valid title, due, priority, description or status." }, 400);
  if (typeof patch.due === "string" && !parseDue(patch.due)) return json({ error: "Invalid due date" }, 400);
  const { id, taskId } = await ctx.params;
  return handle(async () => {
    const task = await liveUpdateLeadTask(id, taskId, patch);
    return task ? json({ task }) : notFound();
  });
}
