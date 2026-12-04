import { deny } from "@/lib/auth/access";
import { readJson, str } from "@/lib/validate";
import { acceptCandidate } from "@/services/discovery";
import { handle, json, liveOnly } from "../../_http";

const opt = (v: unknown, max: number): string | undefined | null => (v === undefined || v === null || v === "" ? undefined : typeof v === "string" && v.length <= max ? v : null);

/** POST /api/b2b/discover/accept. A person accepts a candidate by typing contact details from an independent source and attesting to it. */
export async function POST(req: Request) {
  const denied = await deny("pipeline:write", req);
  if (denied) return denied;
  const off = await liveOnly();
  if (off) return off;
  const b = await readJson(req);
  const placeId = str(b?.placeId, 60), businessName = str(b?.businessName, 200), sourceType = str(b?.sourceType, 60), sourceReference = str(b?.sourceReference, 300);
  const f = [opt(b?.phone, 40), opt(b?.email, 254), opt(b?.website, 300), opt(b?.address, 300), opt(b?.category, 100)];
  if (!placeId || !businessName || !sourceType || !sourceReference || typeof b?.attested !== "boolean" || f.includes(null)) return json({ error: "Invalid request." }, 400);
  const [phone, email, website, address, category] = f as (string | undefined)[];
  return handle(async () => {
    const r = await acceptCandidate({ placeId, businessName, phone, email, website, address, category, sourceType, sourceReference, attested: b.attested as boolean });
    if (!r) return json({ error: "Not found" }, 404);
    return r.ok ? json({ data: r.retailer }, 201) : json({ error: r.error }, r.status);
  });
}
