# Prospect review history (migration 20261124000000_prospect_reviews.sql)

Local only. NOT applied to hosted Supabase. Tested in PGlite (`tests/prospect-reviews-db.test.ts`).

- `prospect_reviews`: current decision per (organisation, provider, place reference): accepted | rejected | deferred ("not now"). A rejection requires a reason code (not_a_fit, wrong_category, wrong_location, closed_or_gone, already_known, other); optional note up to 300 chars; accepted may point at the retailer it became.
- `prospect_review_history`: append-only, written by a trigger on every decision; clients cannot insert, update or delete.
- `reviewed_by` / `reviewed_at` / `review_count` are set by the database. No delete on either table. RLS: read = member, write = can_write.
- Stores only the candidate reference and the decision, never provider content (name, address, phone, rating). Provider is restricted to `local_test`; storing Google place IDs needs a later migration and client sign-off.
- App: Discovery hides rejected candidates by default (with a count and a "Show candidates I already rejected" toggle), shows "Rejected before / Set aside before" badges, offers Reject (with reason) and Not now, and records `accepted` when a candidate becomes a lead (best effort). If the migration is not applied the search still works and says rejections are not remembered.
- Not built: staff membership management, duplicate merging.
