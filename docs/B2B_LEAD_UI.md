# B2B Lead Agent: lead management screens (milestone B-5)

Status: built and tested locally. No migration, no new API: it connects the B-1 to B-4 backend to the existing pages, components and styles. Live organisations only; the public sample demo is unchanged. Not committed.

## Screens

- **B2B Leads** (`/b2b`, live): lead table with business, category and location, stage, score, temperature, last activity and a pending-follow-up indication; filters for temperature (including "Not scored"), stage (any, open, or one stage) and sort (newest activity, highest score, name, stage), kept in the URL; an "Add a lead" form (the persisted retailer fields plus the write-once source, entered-by-hand first); a stale-leads panel with a "Create follow-up tasks" action. CSV import stays on the Retailers page (linked).
- **Lead detail** (`/retailers/:id`, live): business and contact details, score with its explanation ("Why this score", from the B-2 factors; engagement shown as not available), temperature, source, then the working panels: pipeline stage, follow-up tasks, record an interaction, and a combined timeline.
- **Pipeline board** (`/crm`): a refused move now shows the server's reason; an unscored lead shows "Not scored" instead of 0.
- **Retailers** (`/retailers`): the add form now offers the source; unscored leads show "Not scored".

## Rules the screens follow

- **Missing is not zero.** A lead whose score was never saved shows "Not scored" and no temperature. A saved 0 shows 0 and COLD. Unscored leads sort after every scored one.
- **Nothing invented, nothing sent.** No sample data in live views. WhatsApp and email entries are manual records and say so. No external reminders or messages. No assignment UI.
- **The server decides.** Stage moves go to the existing pipeline API; the B-1 matrix is not mirrored or bypassed, and a refusal is shown as "That move is not allowed: <reason>". Success messages appear only after the server answers. Writers (owner, admin, approver, staff) see the forms; a viewer sees the data and no controls. The organisation always comes from the session.
- **Three kinds of history, kept apart** in the timeline and labelled: *Interaction* (a person recorded it), *Stage change* (from the B-1 history), *Automatic task* (a follow-up task the system created, from its trigger). Tasks a person typed in are in the task list, not events.
- **Local refresh.** The panels reload themselves after each action; the page itself is refreshed only when a server-rendered part changes (stage, score).
- **Honest unavailability.** If a migration has not been applied (503), the panel says the feature is not set up yet; the pending-follow-up indicator and source simply show nothing/"Not available yet".

## Limitations

- The lead detail page is the retailer page, and it works on the retailer's latest lead; a retailer with several leads shows only that one.
- No editing or removing of activities (by design), no bulk actions, no assignee, no calendar view.
- Pending follow-up counts are read for the whole organisation (capped at 5,000 tasks) and shown only in the list.
- The client panels were exercised in a browser against an in-memory stand-in for the APIs (no hosted data); automated tests cover the logic and server-rendered markup because the test setup has no browser DOM.
