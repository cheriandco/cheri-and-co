/** Decides whether AI may run for this request and builds its dependencies. The ONLY place that does: AI runs only for a signed-in user of a LIVE organisation
 *  (never the public demo), with AI_ENABLED=true and prices configured. A missing API key is reported by the agent as "not configured". The key is read
 *  by src/lib/ai/transport.ts alone. */
import { isLive } from "@/lib/auth/access";
import { getAuthUser } from "@/lib/auth/session";
import { readAiConfig } from "@/lib/ai/config";
import type { AiDeps } from "@/lib/ai/deps";
import { CallRateLimiter } from "@/lib/ai/limits";
import { getOpenAiTransport, type OpenAiTransport } from "@/lib/ai/transport";
import { liveAiLedger } from "./ai-ledger";

const g = globalThis as unknown as { __aiLimiter?: { limit: number; limiter: CallRateLimiter } };

function sharedLimiter(limit: number): CallRateLimiter {
  if (!g.__aiLimiter || g.__aiLimiter.limit !== limit) g.__aiLimiter = { limit, limiter: new CallRateLimiter(limit) };
  return g.__aiLimiter.limiter;
}

/** Test seam: lets a test supply a fake transport. Production never sets it. */
let transportOverride: OpenAiTransport | null | undefined;
export const __setAiTransportForTests = (t: OpenAiTransport | null | undefined) => { transportOverride = t; };

/** null when the caller is not a signed-in member of a live organisation. The agent itself reports "switched off" or "not configured". */
export async function aiRuntime(): Promise<AiDeps | null> {
  const user = await getAuthUser();
  if (!user || !isLive(user)) return null;
  const config = readAiConfig();
  const transport = transportOverride !== undefined ? transportOverride : getOpenAiTransport();
  return { config, transport, ledger: liveAiLedger, limiter: sharedLimiter(config.perUserPerMinute), userKey: user.id };
}
