import { deny } from "@/lib/auth/access";
import { parseLeadTaskInput } from "@/lib/b2b-followups";
import { readJson } from "@/lib/validate";
import { liveCreateLeadTask, liveLeadTasks } from "@/services/b2b-followups";
import { parseDue } from "@/services/live-map";
import { handle, json, liveOnly, notFound } from "../../../_http";

type Ctx = { params: Promise<{ id: string }> };

/** The follow-up tasks linked to one lead. */
export async function GET(req: Request, ctx: Ctx) {
  const denied = await deny("data:read", req);
  if (denied) return denied;
  const off = await liveOnly();
  if (off) return off;
  const { id } = await ctx.params;
  return handle(async () => {
    const tasks = await liveLeadTasks(id);
    return tasks ? json({ tasks }) : notFound();
  });
}

/** Creates a follow-up task for a lead: { title, due?, priority?, description? }. */
export async function POST(req: Request, ctx: Ctx) {
  const denied = await deny("tasks:write", req);
  if (denied) return denied;
  const off = await liveOnly();
  if (off) return off;
  const input = parseLeadTaskInput(await readJson(req));
  if (!input) return json({ error: "Invalid task: a title (1-200 characters) is required; priority must be high, medium or low." }, 400);
  const dueAt = input.due ? parseDue(input.due) : null;
  if (input.due && !dueAt) return json({ error: "Invalid due date" }, 400);
  const { id } = await ctx.params;
  return handle(async () => {
    const task = await liveCreateLeadTask(id, { title: input.title, dueAt, priority: input.priority, description: input.description });
    return task ? json({ task }, 201) : notFound();
  });
}
