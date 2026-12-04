import { deny } from "@/lib/auth/access";
import { NextResponse } from "next/server";
import { readJson, str } from "@/lib/validate";
import { simulateInstagramMessage } from "@/services/b2c-auto";
import { handle } from "../_http";

/** POST /api/b2c/instagram-simulation { handle, name?, text }. Runs one SIMULATED Instagram message through the routine-reply policy. Nothing is sent to Instagram. */
export async function POST(req: Request) {
  const denied = await deny("enquiries:write", req);
  if (denied) return denied;
  const b = await readJson(req);
  const handleStr = str(b?.handle, 60), text = typeof b?.text === "string" ? b.text : null;
  if (!handleStr || text === null || text.length > 2000 || (b?.name !== undefined && typeof b.name !== "string")) return NextResponse.json({ error: "Send { handle, text, name? }." }, { status: 400 });
  return handle(async () => {
    const r = await simulateInstagramMessage({ handle: handleStr, name: b?.name as string | undefined, text });
    if (r === null) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if ("error" in r) return NextResponse.json({ error: r.error }, { status: r.status });
    return NextResponse.json({ data: { handled: r.outcome.handled, steps: r.outcome.steps, decision: r.outcome.decision, simulated: true, send: r.outcome.handled === "auto_replied" ? r.outcome.send : null, enquiryId: r.enquiryId, recorded: r.recorded } }, { headers: { "Cache-Control": "no-store" } });
  });
}
