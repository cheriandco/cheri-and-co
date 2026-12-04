/** Everything an AI-assisted agent needs, passed in so tests can inject a fake transport and an in-memory ledger. */
import type { AiConfig } from "./config";
import type { AiLedger, CallRateLimiter } from "./limits";
import type { OpenAiTransport } from "./transport";

export interface AiDeps {
  config: AiConfig;
  /** Null when no API key is configured. */
  transport: OpenAiTransport | null;
  ledger: AiLedger;
  limiter: CallRateLimiter;
  userKey: string;
  now?: () => Date;
}
