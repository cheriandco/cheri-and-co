import { deny } from "@/lib/auth/access";
import { searchDiscovery } from "@/services/discovery";
import { handle, json, liveOnly } from "../../_http";

/** GET /api/b2b/discover/search?city=&preset=&pin=&includeRejected=1 . LOCAL TEST candidates, scored and checked for duplicates. Nothing is saved. */
export async function GET(req: Request) {
  const denied = await deny("data:read");
  if (denied) return denied;
  const off = await liveOnly();
  if (off) return off;
  const q = new URL(req.url).searchParams;
  return handle(async () => {
    try {
      const res = await searchDiscovery({ city: q.get("city") ?? undefined, preset: q.get("preset") ?? undefined, pin: q.get("pin") ?? undefined }, { includeRejected: q.get("includeRejected") === "1" });
      return res ? json({ data: res }) : json({ error: "Not found" }, 404);
    } catch (e) {
      if (e instanceof RangeError) return json({ error: e.message }, 400);
      throw e;
    }
  });
}
