/** CSV import service (M2). Live organisations only: the demo's sample data is read-only for these records, exactly as
 *  the forms are. Preview and import both re-read the organisation's current records and re-check the file on the server,
 *  so a stale preview can never import something the server would now refuse. Rows are saved one at a time through the same
 *  service functions as the forms (so the same validation, organisation scoping and database policies apply).
 *
 *  Duplicate safety, honestly: the rows are checked against a snapshot, and the snapshot is re-read every FRESH_READ_EVERY rows while saving, so a record
 *  another person or import added a moment ago is noticed. That NARROWS the window in which two writers can both save the same record; it does NOT close it.
 *  Only the database can: for customers that is the identity trigger in migration 20261121 (an unapplied migration; a refusal from it is reported per row),
 *  and retailers, tasks and orders have no such guard yet. */
import { AuthError, ConflictError, isLiveOrg } from "@/lib/auth/access";
import {
  analyseImport, EMPTY_CONTEXT, existingKeys, findExistingDuplicate, summariseImport,
  type Analysis, type ImportContext, type ImportFailure, type ImportReport, type ImportResource, type ImportRowRef, type ImportSkip, type ImportSummary,
} from "@/lib/import";
import { createCustomer, createOrder, createRetailer, createTask, getCustomers, getOrders, getRetailers, getTasks, logImport } from "./index";

async function loadContext(resource: ImportResource): Promise<ImportContext> {
  const ctx: ImportContext = { ...EMPTY_CONTEXT };
  if (resource === "customers" || resource === "orders") ctx.customers = (await getCustomers()).map((c) => ({ id: c.id, name: c.name, email: c.email, phone: c.phone, instagram: c.instagram, city: c.city }));
  if (resource === "retailers" || resource === "orders") ctx.retailers = (await getRetailers()).map((r) => ({ id: r.id, business: r.business, location: r.location, email: r.email, phone: r.phone }));
  if (resource === "tasks") ctx.tasks = (await getTasks()).filter((t) => t.status !== "done").map((t) => ({ title: t.title }));
  if (resource === "orders") ctx.orders = (await getOrders()).map((o) => ({ customerId: o.customerId, retailerId: o.retailerId, channel: o.channel, total: o.total, orderedAt: o.orderedAt }));
  return ctx;
}

async function analyse(resource: ImportResource, csv: string): Promise<Analysis | null> {
  if (!(await isLiveOrg())) return null;
  return analyseImport(resource, csv, await loadContext(resource));
}

/** Checks a file without saving anything. null in demo mode. */
export async function previewImport(resource: ImportResource, csv: string): Promise<{ report: ImportReport } | null> {
  const a = await analyse(resource, csv);
  return a ? { report: a.report } : null;
}

/** Rows saved between two fresh reads of the organisation's records. Smaller closes more of the window but reads more; 5 keeps a full 200-row file to about 40 extra reads. */
export const FRESH_READ_EVERY = 5;
/** Stop starting new rows after this long, so the answer is sent before the route's 60 second limit ends the request and a summary is never lost. */
export const IMPORT_TIME_BUDGET_MS = 45_000;
/** This many generic failures in a row mean something is wrong beyond one row (the database is down, a migration is missing): stop instead of trying every row. */
export const STOP_AFTER_CONSECUTIVE_FAILURES = 3;

export interface ImportOutcome {
  report: ImportReport;
  created: number;
  /** Rows that were tried and could not be saved. */
  failed: ImportFailure[];
  /** Rows not saved because the record already exists (found again just before saving, or refused by the database as a conflict). Counted as duplicates. */
  skipped: ImportSkip[];
  /** Valid rows that were never tried because the import stopped early. */
  notAttempted: ImportRowRef[];
  summary: ImportSummary;
}

export interface ImportOptions { timeBudgetMs?: number; now?: () => number }

const reason = (e: unknown) => (e instanceof ConflictError || e instanceof AuthError ? e.message : "Could not save this row.");

async function saveRow(row: Analysis["valid"][number]) {
  const p = row.parsed;
  const quiet = { quiet: true };
  return p.resource === "customers" ? createCustomer(p.input, quiet)
    : p.resource === "retailers" ? createRetailer(p.input, { ...quiet, source: p.source })
    : p.resource === "tasks" ? createTask({ ...p.input, assignee: "Unassigned" }, undefined, quiet)
    : createOrder(p.input, quiet);
}

/** Saves every valid, non-duplicate row, one at a time. A row that fails is reported and does not stop the others, unless failures pile up or time runs out:
 *  then the remaining rows are reported as not tried, never silently dropped. The summary always accounts for every row. null in demo mode. */
export async function runImport(resource: ImportResource, csv: string, options: ImportOptions = {}): Promise<ImportOutcome | null> {
  const a = await analyse(resource, csv);
  if (!a) return null;
  const now = options.now ?? Date.now;
  const deadline = now() + (options.timeBudgetMs ?? IMPORT_TIME_BUDGET_MS);
  const failed: ImportFailure[] = [];
  const skipped: ImportSkip[] = [];
  const notAttempted: ImportRowRef[] = [];
  let created = 0, consecutive = 0, stoppedReason: string | null = null;
  let taken: Map<string, string> | null = null; // null until the first fresh read (the analysis above is the first read)

  const stopFrom = (i: number, why: string) => {
    stoppedReason = why;
    for (const r of a.valid.slice(i)) notAttempted.push({ line: r.line, label: r.label });
  };

  for (let i = 0; i < a.valid.length; i++) {
    const row = a.valid[i];
    if (now() >= deadline) { stopFrom(i, "The import ran out of time and stopped."); break; }
    if (i > 0 && i % FRESH_READ_EVERY === 0) {
      try { taken = existingKeys(resource, await loadContext(resource)); } catch (e) {
        stopFrom(i, `The import stopped because the current records could not be read (${reason(e)}).`);
        break;
      }
    }
    const dup = taken ? findExistingDuplicate(row.parsed, taken) : null;
    if (dup) { skipped.push({ line: row.line, label: row.label, reason: `Skipped: matches ${dup} that was added since the file was checked.` }); continue; }
    try {
      const saved = await saveRow(row);
      if (saved) { created++; consecutive = 0; } else { failed.push({ line: row.line, label: row.label, error: "Not saved." }); consecutive++; }
    } catch (e) {
      if (e instanceof ConflictError) { skipped.push({ line: row.line, label: row.label, reason: e.message }); consecutive = 0; continue; } // the record exists (or the link is gone): not a system problem
      failed.push({ line: row.line, label: row.label, error: reason(e) });
      consecutive++;
    }
    if (consecutive >= STOP_AFTER_CONSECUTIVE_FAILURES && i + 1 < a.valid.length) {
      stopFrom(i + 1, `The import stopped after ${STOP_AFTER_CONSECUTIVE_FAILURES} rows in a row could not be saved.`);
      break;
    }
  }

  try { await logImport(resource, created); } catch { /* the rows are saved; a missing activity line must not hide that */ }
  return { report: a.report, created, failed, skipped, notAttempted, summary: summariseImport(a.report, { created, failed, skipped, notAttempted, stoppedReason }) };
}
