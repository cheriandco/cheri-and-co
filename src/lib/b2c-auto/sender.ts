/** Instagram senders. Only a SIMULATED one exists. It never contacts Instagram, and everything it returns says so.
 *  Live sending needs authorised Meta credentials and an integration that has been validated against Meta's current messaging rules (the 24-hour window and
 *  the human-agent provisions). Neither exists here, so asking for live sending is refused, never quietly simulated as if it were live. */
export const SIMULATED_LABEL = "SIMULATED · not sent through Instagram";

export interface SendResult { channel: "instagram"; simulated: boolean; delivered: boolean; label: string; at: string }
export interface InstagramSender { send(handle: string, text: string, now: Date): Promise<SendResult> }

export class LiveSendingNotConnected extends Error {
  constructor() { super("Live Instagram sending is not connected. It needs authorised Meta credentials and a validated integration."); this.name = "LiveSendingNotConnected"; }
}

export class SimulatedInstagramSender implements InstagramSender {
  readonly sent: { handle: string; text: string }[] = [];
  async send(handle: string, text: string, now: Date): Promise<SendResult> {
    this.sent.push({ handle, text });
    return { channel: "instagram", simulated: true, delivered: false, label: SIMULATED_LABEL, at: now.toISOString() };
  }
}

/** The caller passes the environment. Anything that asks for live sending is refused. */
export function instagramSender(env: Record<string, string | undefined> = {}): InstagramSender {
  if (env.INSTAGRAM_LIVE_SENDING === "true") throw new LiveSendingNotConnected();
  return new SimulatedInstagramSender();
}
