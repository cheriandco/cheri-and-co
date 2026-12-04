# Integration costs, usage and billing (what is known, what is not)

Nothing here is purchased or enabled. Figures that depend on a vendor's price list are marked **confirm** rather than guessed.

| Service | Used for | Today | Expected usage | Cost basis |
|---|---|---|---|---|
| Supabase | Database, sign-in | Existing project | Small team, a few thousand rows | Plan already in use; **confirm** plan limits |
| Vercel | Hosting | Existing | Low traffic | Plan already in use; **confirm** |
| Google Places API (New) | B2B discovery | **Not connected**; local test data only | A full default search is 2 cities × 6 categories × up to 3 result pages ≈ 36 text-search requests; details only when a person opens a candidate. Weekly runs ≈ 150 searches a month | Billed per request by SKU and field mask; a billing account is required. **Confirm** current price list and free allowance |
| Meta (Instagram messaging) | B2C replies | **Not connected**; simulated | One request per message | No known per-message fee for Instagram replies inside the window; Meta app review needed. **Confirm** |
| WhatsApp | B2B outreach | Click-to-chat link; the person sends | Manual | No cost for opening a chat. The WhatsApp Business API is not used |
| AI model (Anthropic) | Optional reply wording | Off by default; template replies | Only if switched on | Per token; **confirm** model price and set a monthly cap before enabling |
| Tally Prime | Source of truth for products, stock, orders, finance | Not integrated | None yet | Existing licence; any connector is a separate decision |

Billing implications: enabling Google Places needs a billing account and a budget alert; the Places client already has a per-run budget guard (`places/budget.ts`).
