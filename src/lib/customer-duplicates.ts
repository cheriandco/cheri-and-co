/** Finds an existing customer who already has the email address, phone number or Instagram handle of a customer being added or edited by hand.
 *  It uses the same keys as the CSV import (`customerKeys` in `src/lib/import.ts`), so a person is judged the same way however they arrive.
 *  A name alone never counts: two people can share a name. Pure functions, no I/O. */
import { customerKeys } from "@/lib/import";

export interface ContactFields { email: string | null; phone: string | null; instagram: string | null }
export interface KnownCustomer extends ContactFields { id: string; name: string }
export type ClashField = "email" | "phone" | "instagram";
export interface CustomerClash { id: string; name: string; field: ClashField }

const LABEL: Record<ClashField, string> = { email: "email address", phone: "phone number", instagram: "Instagram handle" };

/** The contact keys of one record, for example `email:a@b.co`. Empty when there is no usable contact detail. */
const contactKeys = (c: ContactFields): string[] =>
  customerKeys({ name: "", city: "", email: c.email ?? "", phone: c.phone ?? "", instagram: c.instagram ?? "" }).filter((k) => !k.startsWith("name:"));

/** The first other customer who shares a contact detail with `candidate`, or null.
 *  When editing, pass the record being edited: it is skipped, and only details the edit ADDS are checked, so a customer who already
 *  shares a detail with someone (recorded before this check existed) can still have their other fields changed. */
export function findDuplicateCustomer(existing: KnownCustomer[], candidate: ContactFields, edit?: { id: string; current: ContactFields }): CustomerClash | null {
  const already = new Set(edit ? contactKeys(edit.current) : []);
  const wanted = contactKeys(candidate).filter((k) => !already.has(k));
  if (!wanted.length) return null;
  for (const other of existing) {
    if (other.id === edit?.id) continue;
    const has = new Set(contactKeys(other));
    const hit = wanted.find((k) => has.has(k));
    if (hit) return { id: other.id, name: other.name, field: hit.slice(0, hit.indexOf(":")) as ClashField };
  }
  return null;
}

/** What the person sees. Written so it reads the same when adding and when editing. */
export const duplicateMessage = (clash: CustomerClash): string =>
  `${clash.name} already has this ${LABEL[clash.field]}. Open that customer instead of saving a duplicate.`;
