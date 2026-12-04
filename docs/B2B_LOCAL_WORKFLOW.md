# B2B Lead Agent: the local workflow and what is still external

**Verified locally** (`tests/b2b-workflow-local.test.ts`, invented data only): filter by category, city and PIN, then the real scoring and outcome rules, duplicates against existing retailers, acceptance only through `humanEnteredContact`, a draft with no invented price or term, then a human-initiated `wa.me` link, a CRM activity and a follow-up task.

**On the screen (live organisations, B2B Leads page):** a Discovery panel searches the local test provider by city (Bhopal, Indore), category (jewellery, imitation jewellery, cosmetics and beauty, gift, novelty, ladies' accessories) and 6-digit PIN. It shows name, category, address, phone, website and Google rating and review count only when present, the fit score with a reason per criterion, and warnings: kirana and general stores, permanently closed, outside the campaign locations, and possible duplicates of existing leads. Accepting needs a person to type the contact details from an independent source and tick the attestation; only that, the place id and the fit score reach the CRM (source "other"). The panel is labelled "Local test data · not live Google". Search results are never saved; rejected candidates are not remembered (that needs the prospecting tables).

**WhatsApp** opens a chat with a pre-filled draft; the person presses send. Nothing is automated. The link is on the retailer page for live organisations when a usable number exists.

**Needs the client or an external step:** a Google Places key, billing and `GOOGLE_PLACES_ENABLED`; legal review of Google terms (R1, R7); confirmation of the scoring rubric; approval of the prospecting tables (`docs/GOOGLE_MAPS_B2B_PHASE1_SCHEMA_PROPOSAL.md`) so rejected candidates and place ids can be kept.
