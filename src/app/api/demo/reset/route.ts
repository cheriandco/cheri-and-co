import { NextResponse } from "next/server";
import { csrfProblem, deny, errorResponse } from "@/lib/auth/access";
import { resetDemo } from "@/services/store";

const NO_STORE = { "Cache-Control": "no-store" };

/** POST /api/demo/reset. Forgets the caller's own demo changes. It only ever clears the caller's two demo cookies, so it cannot affect anyone else,
 *  and it refuses for a live organisation (a live organisation has no demo state to reset). */
export async function POST(req: Request) {
  const denied = await deny("data:read", req);
  if (denied) return denied;
  const csrf = csrfProblem(req); // always checked here (the demo has no sign-in, so deny() alone would not)
  if (csrf) return NextResponse.json({ error: csrf }, { status: 403, headers: NO_STORE });
  try {
    const done = await resetDemo();
    return done ? NextResponse.json({ ok: true }, { headers: NO_STORE }) : NextResponse.json({ error: "Not available" }, { status: 404, headers: NO_STORE });
  } catch (e) {
    return errorResponse(e);
  }
}
