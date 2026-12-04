import { deny } from "@/lib/auth/access";
import { readWindow } from "@/lib/b2b-report";
import { liveSalesReport } from "@/services/b2b-report";
import { handle, json, liveOnly } from "../_http";

/** The B2B sales report for the signed-in organisation. ?range=30d|90d|365d|all, or range=custom with from and to (YYYY-MM-DD, "to" is the last day included),
 *  and bucket=day|week|month for the activity trend. Read only; every role that can read data can read it. */
export async function GET(req: Request) {
  const denied = await deny("data:read", req);
  if (denied) return denied;
  const off = await liveOnly();
  if (off) return off;
  const q = new URL(req.url).searchParams;
  const window = readWindow({ range: q.get("range") ?? undefined, from: q.get("from") ?? undefined, to: q.get("to") ?? undefined, bucket: q.get("bucket") ?? undefined });
  if (window.invalid) return json({ error: window.invalid }, 400);
  return handle(async () => json({ window, report: await liveSalesReport(window) }));
}
