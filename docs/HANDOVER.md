# Cheri & Co. — MVP handover

## Scope delivered
1. **Foundation:** authentication, organisation isolation, RLS and role permissions, plus security hardening (`20261104`: approval claim guard, content-table guards).
2. **CRM:** customers, retailers, leads, tasks and activity history (CRM & Sales Operations Agent).
3. **B2C Sales Agent:** enquiries, deterministic replies from approved catalogue data only, sensitive/uncertain enquiries escalated to a person, simulated Instagram auto-reply (never sends).
4. **B2B Lead Agent:** retailer leads, rule-based qualification, outreach drafts, click-to-WhatsApp (a person reviews and sends).
5. **AI Business Orchestrator:** dashboard, priorities, overdue follow-ups and recommended actions across the three active agents.
6. **Human approval** where required, organisation-level security throughout.

**Parked (identity kept, not built, not connected):** Amazon Intelligence Agent, Content & Marketing Agent. Their pages and navigation entries are labelled Parked. Also excluded: OpenAI content pilot, Instagram live sending, automated WhatsApp sending, Google Places, prospecting/discovery, staff management, duplicate merge.

## Business rules
Ayush is the sole owner/admin initially. Initial markets: Bhopal and Indore. Tally Prime is the source of truth for inventory, orders and accounting (nothing is duplicated here). No prices, materials, availability or claims are invented: approved catalogue/FAQ data only. No live customer messaging without separate approval.

## How to demonstrate (AUTH_MODE=demo, sample data)
`/dashboard` (priorities, Orchestrator card with 3 active + 2 parked agents) · `/b2c` (draft a reply, escalate a sensitive enquiry) · `/b2b` and `/retailers/<id>` (qualification, outreach draft) · `/tasks` · `/approvals` · `/settings` (integration status). The WhatsApp link renders for real organisations only.

## Verification status
| Area | Status |
|---|---|
| Unit/integration tests (1518), TypeScript, ESLint, production build | Verified locally |
| RLS, permissions, organisation isolation, concurrency | Verified on a local test database (PGlite and a real local PostgreSQL), not hosted |
| Hosted Supabase: sign-in, RLS, isolation, migrations | **Not verified. No migration has been applied to any hosted project** |
| Instagram auto-reply | Simulated |
| Live integrations | None |

Real-PostgreSQL concurrency suites run only when `CHERI_PG_MODULES` points at an `embedded-postgres` install (they are skipped otherwise); the rest need nothing extra.

## Known limitations
- Not production-ready until hosted authentication, RLS and organisation isolation are verified (checklist below).
- Demo mode shows an email draft on a retailer; the WhatsApp draft appears for real organisations.
- Older per-feature notes in `docs/` describe design history; this file is the current statement of scope.

## Needed from the client
Staging Supabase project and Ayush's owner account; approved product catalogue and FAQ; hosting target and environment values (`.env.example` lists the names only). Instagram, WhatsApp automation and Tally access stay out until separately approved.

## Staging verification checklist (run on a staging project, not production)
1. Apply migrations in order (`supabase/migrations`, 20261101 → 20261125; 20261111 and 20261124 are intentionally absent; 20261125 adds approved FAQs and the AI analysis record). `docs/security_hardening_preapply_audit.sql` first, `docs/security_hardening_live_check.sql` after.
2. Set `AUTH_MODE=required`, `DEMO_COOKIE_SECRET` (32+ chars), Supabase URL and anon key. No service-role key, no AI/Amazon/Google values.
3. Sign in as the owner; create an organisation membership; confirm sign-out and that every page and API returns 401 when signed out.
4. Create a second test organisation and user: confirm neither can read or write the other's customers, retailers, enquiries, tasks, approvals.
5. Role checks: viewer cannot write; staff cannot decide approvals; only owner/admin/approver decide.
6. Run `docs/rls_readonly_audit.sql`; confirm RLS is enabled on every public table.
7. Walk the workflows: create customer and retailer; qualify a lead; create a task and follow-up; check activity history; B2C enquiry → template reply → submit → approve; sensitive enquiry escalates; B2B draft → Open in WhatsApp (nothing sent by the app); dashboard shows priorities and overdue follow-ups.
8. Approval guard: an approval containing a prohibited claim is refused on approve.
9. Confirm nothing sends to Instagram/WhatsApp/email from the app.
10. Record results; only then consider production.
