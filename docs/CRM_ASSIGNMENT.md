# CRM assignment: what works now and what needs a decision

**Works now (no schema change):** an owner or admin can assign a task or a lead to any member of the organisation; any writer can assign to themselves or clear the assignee. The server checks membership, because the database accepts any existing user id (proved in `tests/crm-assignment-db.test.ts`). Every assignment is written to the history.

**Why staff cannot hand work to a colleague:** the member list is readable only by owners and admins (RLS on `memberships`), so the server cannot verify a colleague's membership for them.

**Proposal (needs approval, not applied anywhere):** a `security definer` function that returns the member ids and display names of the caller's own organisation to any member. With it, every writer could pick a colleague. It would be a new migration and is not part of this work.

**Not built, awaiting a business decision:** deleting customers, retailers and tasks (only products can be deleted). Deletion rules (soft or hard, who may, what happens to linked orders, leads and tasks) are the client's to set.

## Phase 5 notes
- **Deletion:** only products can be deleted. It needs an owner or admin and an explicit confirmation naming the product (`ProductRowActions`). Customers, retailers, leads, orders and tasks have no delete: that restriction is kept until the client sets deletion rules.
- **Duplicates:** warnings only. Discovery flags a candidate that matches an existing lead; the Orchestrator flags leads that share a phone number or website; the database already refuses a second customer with the same contact identity. **Merging** needs the owner's explicit approval and a merge design (which record survives, what happens to linked orders, tasks and history). It is not built.
- **Administration:** Ayush is the only administrator. No further permission model was added.
