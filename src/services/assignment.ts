/** Who a task or a lead can be assigned to (CRM & Sales Operations). Live organisations only.
 *
 *  Rule, and why: the database stores the assignee as a user id that only has to exist, so the APPLICATION must make sure the person belongs to the organisation.
 *  The list of an organisation's members can be read only by an owner or admin (Row Level Security on memberships), so:
 *   - an owner or admin may assign to any member of their organisation, or leave the item unassigned;
 *   - any other writer may assign to THEMSELVES or leave it unassigned (their own id comes from the verified session, never from the request).
 *  Letting every writer pick a colleague needs a small database function that lists members; that is a schema change and is proposed separately
 *  (docs/CRM_ASSIGNMENT.md). Nothing here weakens a policy. */
import { AuthError, ConflictError } from "@/lib/auth/access";
import type { ctx } from "./live";

type Db = Awaited<ReturnType<typeof ctx>>["supabase"];
export interface OrgMember { id: string; name: string; isSelf: boolean }
export interface Actor { id: string; name: string; role: string | null }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isAdminRole = (role: string | null) => role === "owner" || role === "admin";

/** The people this actor may assign to: every member for an owner or admin, otherwise only themselves. */
export async function assignableMembers(supabase: Db, orgId: string, actor: Actor): Promise<OrgMember[]> {
  const self: OrgMember = { id: actor.id, name: actor.name, isSelf: true };
  if (!isAdminRole(actor.role)) return [self];
  const { data: m } = await supabase.from("memberships").select("user_id").eq("org_id", orgId);
  const ids = [...new Set(((m ?? []) as { user_id: string }[]).map((r) => r.user_id).filter((x) => x !== actor.id))];
  const names = new Map<string, string>();
  if (ids.length) {
    const { data: p } = await supabase.from("profiles").select("id, display_name").in("id", ids);
    for (const r of (p ?? []) as { id: string; display_name: string | null }[]) if (r.display_name) names.set(r.id, r.display_name);
  }
  return [self, ...ids.map((id) => ({ id, name: names.get(id) ?? "Team member", isSelf: false }))];
}

/** The user id to store (or null to unassign). Throws a 400-class ConflictError or a 403 for anyone the actor may not assign to. */
export async function resolveAssignee(supabase: Db, orgId: string, actor: Actor, assigneeId: string | null): Promise<string | null> {
  if (assigneeId === null) return null;
  if (typeof assigneeId !== "string" || !UUID.test(assigneeId)) throw new ConflictError("Choose a person from the list");
  if (assigneeId === actor.id) return assigneeId;
  if (!isAdminRole(actor.role)) throw new AuthError(403, "You can assign this to yourself or leave it unassigned");
  const members = await assignableMembers(supabase, orgId, actor);
  if (!members.some((x) => x.id === assigneeId)) throw new ConflictError("That person is not a member of this organisation");
  return assigneeId;
}
