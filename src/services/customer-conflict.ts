/** One place that turns the customers identity trigger's refusal (SQLSTATE 23505, constraint customers_identity) into the answer every caller gives:
 *  CRM create and edit (409), the CSV import (the row is reported as failed with this text), the B2B handoff and B2C intake.
 *  Pure apart from building a ConflictError. Never throws. */
import { ConflictError } from "@/lib/auth/access";

type DbError = { code?: string; message?: string; details?: string | null } | null | undefined;

const LABEL: Record<string, string> = { email: "email address", instagram: "Instagram handle", phone: "phone number" };

/** The shared customer-identity conflict in this database error, or null when it is something else. */
export function customerIdentityConflict(error: DbError): ConflictError | null {
  if (!error || error.code !== "23505") return null;
  const where = `${error.details ?? ""} ${error.message ?? ""}`;
  if (!/customers_identity/.test(where)) return null;
  const field = /field=(email|instagram|phone)/.exec(where)?.[1];
  return new ConflictError(`Another customer already has this ${field ? LABEL[field] : "contact detail"}. Open that customer instead of saving a duplicate.`);
}
