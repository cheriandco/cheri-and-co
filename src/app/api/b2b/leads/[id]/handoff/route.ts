import { deny, denyAll } from "@/lib/auth/access";
import { can } from "@/lib/auth/roles";
import { getAuthUser } from "@/lib/auth/session";
import { parseHandoffInput } from "@/lib/b2b-handoff";
import { readJson } from "@/lib/validate";
import { liveCompleteHandoff, liveHandoffView } from "@/services/b2b-handoff";
import { handle, json, liveOnly, notFound } from "../../../_http";

type Ctx = { params: Promise<{ id: string }> };

/** What the handoff screen needs for a lead: the retailer, the recorded handoff (if any), matching customers and linkable orders. Read only. */
export async function GET(req: Request, ctx: Ctx) {
  const denied = await deny("data:read", req);
  if (denied) return denied;
  const off = await liveOnly();
  if (off) return off;
  const { id } = await ctx.params;
  return handle(async () => {
    const view = await liveHandoffView(id);
    return view ? json(view) : notFound();
  });
}

/** Hands a WON lead over to the existing customer and order records: { customer?: {mode:"link",id}|{mode:"create",name,...}, order?: {mode:"none"}|{mode:"link",id}|{mode:"create",total?,lineItems?} }.
 *  Atomic and repeatable: a repeat returns the recorded handoff. A customer that matches an existing one is refused (409 with the matching ids) instead of duplicated. Nothing
 *  is sent to anyone, and the amount, products and payment state are never invented: without a total the handoff stays pending. The caller needs both the pipeline and the order permission. */
export async function POST(req: Request, ctx: Ctx) {
  // A handoff moves a won lead AND can create a customer and an order, so the caller needs the permission of each (the database function checks again).
  const denied = await denyAll(["pipeline:write", "orders:write"], req);
  if (denied) return denied;
  if (!can((await getAuthUser())?.role, "orders:write")) return json({ error: "You do not have permission to do this" }, 403); // creating or linking an order needs the order permission too
  const off = await liveOnly();
  if (off) return off;
  const parsed = parseHandoffInput(await readJson(req));
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  const { id } = await ctx.params;
  return handle(async () => {
    const done = await liveCompleteHandoff(id, parsed.value);
    return done ? json(done, done.outcome === "created" ? 201 : 200) : notFound();
  });
}
