import { deny } from "@/lib/auth/access";
import { readJson, str } from "@/lib/validate";
import { reviewCandidate } from "@/services/discovery";
import { handle, json, liveOnly } from "../../_http";

/** POST /api/b2b/discover/review. A person rejects a candidate (a reason is required) or sets it aside. Recorded with who and when; the history is never overwritten. */
export async function POST(req: Request) {
  const denied = await deny("pipeline:write", req);
  if (denied) return denied;
  const off = await liveOnly();
  if (off) return off;
  const b = await readJson(req);
  const placeId = str(b?.placeId, 60);
  const decision = b?.decision;
  const note = b?.note === undefined || b?.note === null || b?.note === "" ? null : str(b.note, 300);
  const reason = b?.reason === undefined || b?.reason === null ? null : str(b.reason, 40);
  if (!placeId || (decision !== "rejected" && decision !== "deferred") || (b?.note && !note)) return json({ error: "Invalid request." }, 400);
  return handle(async () => {
    const r = await reviewCandidate({ placeId, decision, reason, note });
    if (!r) return json({ error: "Not found" }, 404);
    return r.ok ? json({ data: { recorded: true } }, 201) : json({ error: r.error }, r.status);
  });
}
