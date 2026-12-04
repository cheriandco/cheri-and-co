/** B2B sales activity (milestone B-4): what a person did or heard on a lead. Pure: types, labels and request validation. Recording an activity never sends
 *  anything (a WhatsApp or email entry is a note that a conversation happened) and never changes a stage or score. */

export const ACTIVITY_TYPES = ["call", "whatsapp", "email", "meeting", "note", "follow_up_outcome"] as const;
export type ActivityType = (typeof ACTIVITY_TYPES)[number];
export const ACTIVITY_LABELS: Record<ActivityType, string> = {
  call: "Call", whatsapp: "WhatsApp interaction", email: "Email interaction", meeting: "Meeting", note: "Note", follow_up_outcome: "Follow-up outcome",
};
export const isActivityType = (v: unknown): v is ActivityType => typeof v === "string" && (ACTIVITY_TYPES as readonly string[]).includes(v);

export const MAX_DESCRIPTION = 2000;
/** Something recorded now may be dated slightly ahead (clock drift) but not in the future, and not more than two years back: the database enforces the same. */
export const FUTURE_SLACK_MS = 5 * 60_000;
export const MAX_BACKDATE_DAYS = 730;

export interface ActivityInput { type: ActivityType; description: string; occurredAt: string | null }
export type ActivityParse = { ok: true; value: ActivityInput } | { ok: false; error: string };

export function parseActivityInput(b: Record<string, unknown> | null, now = new Date()): ActivityParse {
  if (!b) return { ok: false, error: "Invalid JSON" };
  if (!isActivityType(b.type)) return { ok: false, error: `type must be one of: ${ACTIVITY_TYPES.join(", ")}` };
  const description = typeof b.description === "string" ? b.description.trim() : "";
  if (!description) return { ok: false, error: "A description of what happened is required" };
  if (description.length > MAX_DESCRIPTION) return { ok: false, error: `The description must be ${MAX_DESCRIPTION} characters or fewer` };
  let occurredAt: string | null = null;
  if (b.occurredAt !== undefined && b.occurredAt !== null && b.occurredAt !== "") {
    const t = typeof b.occurredAt === "string" ? new Date(b.occurredAt) : null;
    if (!t || Number.isNaN(t.getTime())) return { ok: false, error: "occurredAt must be a valid date and time" };
    if (t.getTime() > now.getTime() + FUTURE_SLACK_MS) return { ok: false, error: "An activity cannot be dated in the future" };
    if (t.getTime() < now.getTime() - MAX_BACKDATE_DAYS * 86_400_000) return { ok: false, error: "An activity cannot be dated more than 2 years back" };
    occurredAt = t.toISOString();
  }
  return { ok: true, value: { type: b.type, description, occurredAt } };
}
