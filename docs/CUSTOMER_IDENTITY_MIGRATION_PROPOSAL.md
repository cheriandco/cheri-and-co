# Customer identity and duplicate prevention (C-1, C-2, C-3)

**Status: implemented locally and tested locally; NOT applied to any database.** The migration is `supabase/migrations/20261121000000_customer_identity.sql`, its rollback is `supabase/rollbacks/20261121000000_customer_identity.down.sql` (outside `migrations/` so it is never applied by accident). The existing Supabase project is unclassified and must not be used; see `docs/B2C_DEV_DATABASE_PLAN.md`.

Source findings: `docs/CROSS_AGENT_AUDIT.md` C-1 (duplicates under concurrency), C-2 (three matching rules), C-3 (stored format differs).

## Approved decisions

1. **Phone matching is country-aware.**
   - Both numbers have an explicit country code (`+` or `00` prefix): match only when the full digit strings are equal.
   - Neither has an explicit country code: match on the last 10 digits, and only when both have at least 10 valid digits. Shorter numbers (7 to 9 digits) match only when all digits are equal.
   - One has a country code and the other does not: **never an automatic match**. It is reported as a *possible* match for a person to review.
   - Invalid, junk and implausible values have no phone key and never match: fewer than 7 or more than 15 digits, one repeated digit or only two distinct digits, an ascending run such as `1234567890`, and "Not recorded".
2. **One database trigger** (`private.guard_customer_identity`, `BEFORE INSERT OR UPDATE` on `customers`) is the common enforcement point for every path: B2C intake, the B2B handoff, CRM manual create and edit, and the CSV import (and a direct API write).
3. **Name plus city** stays where it is (the B2B handoff duplicate check and the CSV preview). The database never conflicts on a name.
4. **Contact storage:** the trimmed value the person typed is stored; normalised values are used only for matching. No existing row is rewritten. Email and Instagram are no longer lower-cased or stripped of `@` when B2C creates a new customer.

Never merged automatically: existing duplicates are only reported (`public.customer_duplicate_groups`).

## Review of the paths before the change

| Path | Lock | Match rule | On a match |
|---|---|---|---|
| B2C `create_b2c_enquiry` | per contact detail (`b2c-cust\|…`) | own inline rules (email lower-cased; Instagram strips one `@`; country-aware phone) | links the existing customer, fills blanks only |
| B2B `complete_lead_handoff` | per organisation (`handoff-customer\|org`) | `private.norm_*` (last 10 digits) | refuses and lists the matches; a person links one |
| CRM create/edit | none (check then insert in TypeScript) | `customerKeys` (last 10 digits) | 409 |
| CSV import | none (preview dedupes in memory, then inserts row by row) | `customerKeys` | row skipped in the preview |

No lock was shared, and the generic API and CSV insert straight into the table, so a function-only lock would have left them unprotected. Hence the trigger.

## Design

**Normalisers** (`private`, immutable, `search_path = ''`): `norm_email` (trim, lower-case, empty and "not recorded" become null, must look like `x@y`), `norm_handle` (trim, strip all leading `@`, lower-case), and the phone family `phone_digits`, `phone_explicit`, `phone_tail`, `norm_phone`. `norm_phone` returns the *strong key*: `x<digits>` for an explicit country code, otherwise `n<last 10 digits>` (or `n<all digits>` under 10). **Equal strong keys are a match.** A *possible* match is `phone_possible(a, b)`: exactly one side explicit and equal last-10 tails. The TypeScript mirror is `src/lib/customer-identity.ts`.

**Lock helper** `private.lock_customer_identity(org, email, phone, handle)` takes transaction-level advisory locks on `cust|org|kind|normalised key`, in the fixed order email, Instagram, phone. A transaction that only ever takes keys in ascending kind order cannot deadlock with another that does the same. The handoff additionally keeps its organisation lock, always taken first.

**Trigger:** normalise the new row's keys; on `UPDATE` re-check only keys the edit adds or changes (a customer who already shares a detail can still have other fields edited, and existing duplicates never block the migration); take the locks; look for another customer in the same organisation with an equal key; if found, raise `23505` with message "Another customer already has this email address…" and `DETAIL customers_identity field=<email|instagram|phone> id=<uuid>`. Because the lock is taken before the check, two simultaneous inserts of one person queue, and the second sees the first.

**Indexes:** non-unique expression indexes on `(org_id, norm_email(email))`, `(org_id, norm_handle(instagram))` and `(org_id, norm_phone(phone))` for lookup speed. They are built over existing duplicates without error. Unique indexes are deliberately not used: matching is on any one of three keys and "ambiguous" is a legitimate state.

**Functions replaced:** `create_b2c_enquiry` (same arguments and return shape plus `customer_possible_matches`): uses the helper and the shared equality, stores typed values, fills blanks only when the value does not belong to someone else. A phone that is only a *possible* match creates a new customer and returns the possible ids. `complete_lead_handoff`: verbatim except one added line (the identity locks after the organisation lock).

**Existing duplicates:** `public.customer_duplicate_groups(p_org_id)` (SECURITY INVOKER, so RLS limits it to the caller's organisation) returns groups of customers sharing a strong key and the possible phone pairs. It reads only.

## Conflict handling in the application

One mapping, `customerIdentityConflict(error)` in `src/services/customer-conflict.ts`: a `23505` whose detail contains `customers_identity` becomes a `ConflictError` ("Another customer already has this email address. Open that customer instead of saving a duplicate."). Used by CRM create and edit (409), the CSV import (the row is reported as failed with that text), the B2B handoff (instead of its generic "changed by someone else" text) and B2C intake (a refusal rather than a crash; the database should never raise it there because the lookup runs under the same lock).

## Rollback

`supabase/rollbacks/20261121000000_customer_identity.down.sql`: drops the trigger, the indexes and the new functions, then restores the previous `norm_*`, `create_b2c_enquiry` and `complete_lead_handoff` bodies (extracted verbatim from `20261119…` and `20261120…`). The indexes are dropped **before** `norm_phone` is restored, because an expression index must never outlive a change in its function's output. No data is rewritten by the migration, so no data rollback exists or is needed. A test applies the migration, runs the rollback and compares the restored function bodies with the originals.

## Limits (stated, not hidden)

- Two numbers **without** country codes can still collide across countries (a US and an Indian number with the same last ten digits). The rule is a single-country heuristic; an explicit `+` is always honoured.
- Phone matching cannot know a typed local number's country. A person resolves possible matches.
- Locally tested only: PGlite (single connection) and a disposable real PostgreSQL on 127.0.0.1. Not verified on a hosted database, not verified in a browser, and Row Level Security is exercised only as far as the local stub of Supabase's roles goes.
- No automatic merge exists, and none is proposed: a merge re-points orders, enquiries and handoffs and needs its own approved design.
