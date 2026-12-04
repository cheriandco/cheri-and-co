# Customers screen: search and paging

Status: built and tested locally (`tests/customer-list.test.ts`, 8 tests). Added after the first B2C screens commit, within the CRM scope. **No new route, API, permission or migration, and no change to what is read or who may read it.**

- `/customers?q=<text>&page=<n>`: a search box and 25-per-page paging over the customers the signed-in organisation already loads (the same read as before; sample customers for the demo).
- Search is case-insensitive over name, email, Instagram handle (with or without `@`), city and interests, and over the **digits** of a phone number (3 or more digits). The query is limited to 100 characters.
- A missing, malformed or out-of-range page falls back to the nearest valid page. The count line says "N of M customers match" and "page X of Y".
- Pure rules in `src/lib/customer-list.ts`; the page is `src/app/(app)/customers/page.tsx`.

Limits: the whole customer list is still loaded on the server and filtered in memory, which is fine for a small business and should be revisited if customers grow into the thousands. Not viewed in a browser.
