# Cheri & Co. — AI Commerce & Business Operations

Next.js 16 (App Router) + TypeScript, Supabase (Postgres, Auth, RLS). Handover scope and status: **`docs/HANDOVER.md`**.

```bash
npm install
npm run dev        # http://localhost:3000, AUTH_MODE=demo shows sample data only
npm run typecheck && npm run lint && npm test && npm run build
```

## Architecture
Five business agents, coordinated by the **AI Business Orchestrator** (a coordination layer, not a sixth agent),
all working on the central CRM/database. The dashboard is the human-approval interface on top.

| Agent | Status in this handover |
|---|---|
| B2C Sales Agent | Active: enquiries, approved-catalogue replies, escalation |
| B2B Lead Agent | Active: retailer leads, qualification, outreach drafts, click-to-WhatsApp |
| CRM & Sales Operations Agent | Active: customers, retailers, tasks, activity history |
| Amazon Intelligence Agent | Parked: identity kept, not built, not connected |
| Content & Marketing Agent | Parked: identity kept, not built, not connected |

Tally Prime stays the source of truth for inventory, orders and accounting. Nothing is ever sent to a customer
automatically: WhatsApp messages are opened for a person to review and send.

## Where things are
- `src/services` — the service boundary (sample data in demo, Supabase for a live organisation)
- `src/app/api` — permission-checked route handlers
- `src/lib/auth` — roles, permissions and organisation checks
- `supabase/migrations` — the schema, RLS and security hardening (not applied to any hosted project by this repo)
- `docs/` — setup, database, security and per-feature notes. Business facts: `docs/BUSINESS_CONTEXT.md`
