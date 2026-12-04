# B2C automatic routine replies: policy, status and gaps

**Status: simulated end to end, not live.** Nothing is sent to Instagram. The only sender is `SimulatedInstagramSender`; every result says "SIMULATED · not sent through Instagram" and `delivered` is always false. Asking for live sending (`INSTAGRAM_LIVE_SENDING=true`) is refused with an error, never quietly simulated.

## The pipeline (`src/lib/b2c-auto/`)
1. Receive the message. 2. `decide()` checks, in order: empty; the hard escalation rules; an approved FAQ; unapproved claim wording; the intent (uncertain, purchase, price or stock); the 24-hour messaging window. 3. Reply text comes from an **approved FAQ** or from **verified, active catalogue records** (existing template + claim guard). 4. The text is checked again by the claim guard. 5. Simulated send. 6. Recorded. Anything else escalates to Ayush with a reason, a priority and a next action.

## Always a person (even if an FAQ would match)
Angry or abusive; legal, invoice, GST; refund or replacement; damaged or wrong item; complaint; payment or order status; allergy or material safety; discount or negotiation; custom order; wholesale. Also escalated: unapproved durability claims (anti-tarnish, waterproof, "genuine"), price and stock questions (Tally is the source of truth), a customer ready to buy (a message is not an order until it is in Tally), no matching product, an empty message, and a last customer message more than 24 hours old.

## What is recorded
- **Escalated:** a normal enquiry (customer found or created by Instagram handle) plus a follow-up task whose text starts "Ayush:" with the reason and next action. The Orchestrator counts these as escalations (wholesale separately).
- **Answered automatically (simulated):** a normal enquiry whose first reply is stored as `auto_replied` (see "Storage" below), plus an activity line marked SIMULATED. No approval is created, so these never appear as "approval pending". WITHOUT migration 20261123 applied, only the activity line is written and the screen says the reply could not be stored.

## Gaps that need a decision or a migration (not done)
1. **Conversation row for an automatic reply:** solved locally by migration 20261123 (not applied to hosted Supabase).
2. **Approved FAQs.** None exist. `ApprovedFaq` is ready; the client must write and approve the answers (shipping, returns, packaging, care, sizes, pack contents). Until then FAQ topics escalate.
3. **Verified dimensions, pack contents, approved material and finish.** The catalogue has no such fields; only a free-text description. Until the client adds verified fields or FAQs, these questions are not answered automatically.
4. **Hinglish.** English by default. Hinglish is used when two Roman-script Hindi words appear; only a few fixed phrases are localised. Product names are never translated.
5. **Follow-up timing.** Left to the client's schedule and Meta's rules; nothing is scheduled automatically.

## Meta messaging rules
The policy honours the standard 24-hour window and refuses to send outside it. It does **not** use human-agent or any other extension. Before live sending, the exact current rules, app review and permissions must be confirmed against Meta's documentation.

## Needed before anything goes live
A Meta Business account and Instagram professional account linked to a Page, an approved Meta app with the Instagram messaging permission, a webhook endpoint, and a validated sender replacing the simulator.


## Storage of automatic replies (migration 20261123000000_b2c_auto_replies.sql) — local only, NOT applied to hosted Supabase

- `enquiry_messages.status` gains `auto_replied`; three nullable columns `auto_basis` (faq|catalogue), `delivery` (simulated|delivered), `auto_policy_version`.
- Created only through `public.record_auto_reply()` (SECURITY INVOKER, RLS applies). It refuses: delivery other than `simulated`, non-Instagram enquiries, closed enquiries, an enquiry that already has any outbound message (so a person's draft/approval is never pre-empted).
- No approval record is created and a CHECK forbids one. The enquiry status becomes `replied` (existing vocabulary), so CRM and Orchestrator counts are unchanged.
- Escalation is unchanged: sensitive or uncertain enquiries become an enquiry plus a follow-up for Ayush.
- The simulator stores the reply when the migration is applied; if it is not, the result says "could not be stored" and nothing is claimed.
- Rollback steps are in the migration header.

### Server-only recording (final stabilisation, 2026-12-04)
- `record_auto_reply()` is executable by the **service role only** (authenticated, anon and public are revoked). The application calls it from the server (`recordAutoReply` in `src/services/b2c-live.ts`) after the policy decided, after the route's `enquiries:write` check, and after proving with the signed-in client that the enquiry belongs to the session's organisation. The function still refuses another organisation's enquiry, non-Instagram, closed or already-answered enquiries and any delivery but `simulated`.
- Defence in depth: the guard trigger honours the transaction flag only when `auth.uid()` is null, so even a signed-in user with direct SQL who sets the flag themselves cannot insert an `auto_replied` row.
- Needs `SUPABASE_SERVICE_ROLE_KEY` on the server (name only; never in the browser). Without it the simulator says the reply could not be stored.
- Tests: `tests/b2c-auto-replies-db.test.ts` (grants, direct-call refusals, flag attempt) and `tests/b2c-record-auto-reply-service.test.ts`.

### Instagram simulator safeguards
- Refused in production (`NODE_ENV=production`); the panel is hidden there too.
- Only obviously fake handles are accepted (a whole "test" part, e.g. `@asha.test`), so a real customer's handle is never matched.
- Everything it writes is marked: customer name `TEST · …`, enquiry message and subject `[SIMULATED] …`. Remember to delete these test records from any development project before real use.
