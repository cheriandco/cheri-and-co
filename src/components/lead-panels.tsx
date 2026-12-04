"use client";

/** The working parts of a live B2B lead (B-5): stage changes, follow-up tasks, sales activity and the combined timeline, plus the stale-lead panel for the lead list.
 *  Everything here talks to the existing B-1..B-4 APIs; the server decides who may do what and re-validates every value, and nothing is shown as saved until the server
 *  says so. Nothing on these screens sends a message to anyone. */
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { ACTIVITY_LABELS, ACTIVITY_TYPES, MAX_DESCRIPTION, type ActivityType } from "@/lib/b2b-activities";
import { STAGE_ORDER, type TimelineKind, buildTimeline, taskTriggerLabel, timelineFilters } from "@/lib/b2b-lead-ui";
import { STAGE_LABELS } from "@/lib/agents";
import type { PipelineStage } from "@/types";
import { DashboardCard, EmptyState, LoadingSkeleton, SectionHeader, StatusBadge } from "./ui";
import { ErrorState } from "./states";
import { HandoffPanel } from "./handoff-panel";

/* ---------- API access ---------- */
interface ApiResult<T> { ok: boolean; status: number; data: T & { error?: string } }
export async function api<T = Record<string, unknown>>(url: string, method = "GET", body?: unknown): Promise<ApiResult<T>> {
  try {
    const res = await fetch(url, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store" });
    return { ok: res.ok, status: res.status, data: (await res.json().catch(() => ({}))) as ApiResult<T>["data"] };
  } catch {
    return { ok: false, status: 0, data: { error: "Could not reach the server. Please try again." } as ApiResult<T>["data"] };
  }
}
/** The sentence to show for a failed call: the server's own explanation when it gave one (for example why a stage move is not allowed). */
export function failureText(r: { status: number; data: { error?: string } }): string {
  if (r.status === 403) return "You do not have permission to do this.";
  if (r.status === 401) return "Please sign in again.";
  if (r.status === 404) return "That record was not found.";
  return r.data.error ?? "Something went wrong. Please try again.";
}

export interface TaskView { id: string; title: string; description: string | null; status: "open" | "done" | "postponed"; priority: "high" | "medium" | "low"; due: string; dueAt: string | null; trigger: string | null; source: string; createdAt: string }
export interface HistoryView {
  kind: "activity" | "stage_change"; id: string; occurredAt: string; type?: ActivityType; label?: string; description?: string; fromStage?: string | null; toStage?: string; lostReason?: string | null;
}
type Load<T> = { state: "loading" } | { state: "ok"; items: T[] } | { state: "unavailable"; message: string } | { state: "error"; message: string };

const when = (iso: string) => new Date(iso).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
const Notice = ({ n }: { n: { kind: "ok" | "error"; text: string } | null }) => (
  <div aria-live="polite">{n && <p role={n.kind === "error" ? "alert" : "status"} style={{ margin: "8px 0 0", fontSize: 13, color: n.kind === "error" ? "var(--danger)" : "var(--sage)" }}>{n.text}</p>}</div>
);

/** Loads a list endpoint and reloads when `version` changes. 503 means the database migration for that feature has not been applied yet: said plainly, not hidden. */
function useList<T>(url: string, pick: (d: Record<string, unknown>) => T[], version: number): [Load<T>, () => void] {
  const [s, setS] = useState<Load<T>>({ state: "loading" });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    api<Record<string, unknown>>(url).then((r) => {
      if (!live) return;
      if (r.ok) setS({ state: "ok", items: pick(r.data) });
      else if (r.status === 503) setS({ state: "unavailable", message: r.data.error ?? "This feature is not set up yet." });
      else setS({ state: "error", message: failureText(r) });
    });
    return () => { live = false; };
  }, [url, version, tick, pick]); // `pick` is a module-level function at every call site, so it never changes
  return [s, () => { setS({ state: "loading" }); setTick((t) => t + 1); }];
}
const pickTasks = (d: Record<string, unknown>) => (d.tasks as TaskView[]) ?? [];
const pickHistory = (d: Record<string, unknown>) => (d.activities as HistoryView[]) ?? [];

/* ---------- the workspace ---------- */
export function LeadWorkspace({ leadId, initialStage, canWrite, canCorrectHandoff = false, owner = "Unassigned", members = [] }: { leadId: string; initialStage: PipelineStage; canWrite: boolean; canCorrectHandoff?: boolean; owner?: string; members?: { id: string; name: string; isSelf: boolean }[] }) {
  const [version, setVersion] = useState(0);
  const bump = useCallback(() => setVersion((v) => v + 1), []);
  const [stage, setStage] = useState<PipelineStage>(initialStage);
  const [tasks] = useList<TaskView>(`/api/b2b/leads/${leadId}/tasks`, pickTasks, version);
  const [history] = useList<HistoryView>(`/api/b2b/leads/${leadId}/activities?includeStages=true&limit=500`, pickHistory, version);
  return (
    <>
      <StagePanel leadId={leadId} stage={stage} canWrite={canWrite} onMoved={(s) => { setStage(s); bump(); }} />
      <OwnerPanel leadId={leadId} owner={owner} members={canWrite ? members : []} onChanged={bump} />
      {stage === "won" && <HandoffPanel leadId={leadId} canWrite={canWrite} canCorrect={canCorrectHandoff} />}
      <TasksPanel leadId={leadId} load={tasks} canWrite={canWrite} onChange={bump} />
      <ActivityPanel leadId={leadId} canWrite={canWrite} onRecorded={bump} />
      <TimelinePanel history={history} tasks={tasks} />
    </>
  );
}

/* ---------- stage ---------- */
/** The person responsible for the lead. Who can be chosen is decided on the server: an owner or admin may pick any member, anyone else only themselves or nobody. */
function OwnerPanel({ leadId, owner, members, onChanged }: { leadId: string; owner: string; members: { id: string; name: string; isSelf: boolean }[]; onChanged: () => void }) {
  const router = useRouter();
  const [current, setCurrent] = useState(owner);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  async function change(id: string) {
    setBusy(true); setNotice(null);
    const r = await api<{ lead?: { owner: string } }>(`/api/b2b/leads/${leadId}/owner`, "PATCH", { ownerId: id || null });
    setBusy(false);
    if (!r.ok) { setNotice({ kind: "error", text: failureText(r) }); return; }
    setCurrent(r.data.lead?.owner ?? "Unassigned"); setNotice({ kind: "ok", text: id ? "Owner saved." : "Owner cleared." }); onChanged(); router.refresh();
  }
  return (
    <DashboardCard>
      <SectionHeader title="Lead owner" />
      <p style={{ margin: "0 0 8px" }}>Owner: <strong data-testid="lead-owner">{current}</strong></p>
      {members.length > 0 ? (
        <div className="field">
          <label htmlFor="lead-owner-pick">Assign to</label>
          <select id="lead-owner-pick" disabled={busy} value={members.find((m) => m.name === current)?.id ?? ""} onChange={(e) => change(e.target.value)}>
            <option value="">Unassigned</option>
            {members.map((m) => <option key={m.id} value={m.id}>{m.isSelf ? `${m.name} (you)` : m.name}</option>)}
          </select>
        </div>
      ) : <p className="muted" style={{ margin: 0, fontSize: 13 }}>Your role can view the owner but not change it.</p>}
      <Notice n={notice} />
    </DashboardCard>
  );
}

function StagePanel({ leadId, stage, canWrite, onMoved }: { leadId: string; stage: PipelineStage; canWrite: boolean; onMoved: (s: PipelineStage) => void }) {
  const router = useRouter();
  const options = STAGE_ORDER.filter((s) => s !== stage);
  const [next, setNext] = useState<PipelineStage>(options[0]);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const target = options.includes(next) ? next : options[0];

  async function move(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setNotice(null);
    const r = await api(`/api/pipeline/${leadId}`, "PATCH", { stage: target, ...(target === "lost" && reason.trim() ? { lostReason: reason.trim() } : {}) });
    setBusy(false);
    if (!r.ok) { setNotice({ kind: "error", text: r.status === 409 ? `That move is not allowed: ${r.data.error ?? "the pipeline rules refuse it."}` : failureText(r) }); return; }
    setNotice({ kind: "ok", text: `Moved to ${STAGE_LABELS[target]}.` });
    setReason(""); onMoved(target); router.refresh();
  }
  return (
    <DashboardCard>
      <SectionHeader title="Pipeline stage" />
      <p style={{ margin: "0 0 12px" }}>Current stage: <span className="badge plain" data-testid="current-stage">{STAGE_LABELS[stage]}</span></p>
      {canWrite ? (
        <form onSubmit={move}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "0 16px" }}>
            <div className="field">
              <label htmlFor="stage-next">Move to</label>
              <select id="stage-next" value={target} onChange={(e) => setNext(e.target.value as PipelineStage)}>{options.map((s) => <option key={s} value={s}>{STAGE_LABELS[s]}</option>)}</select>
            </div>
            {target === "lost" && (
              <div className="field">
                <label htmlFor="stage-reason">Reason (optional)</label>
                <input id="stage-reason" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} placeholder="e.g. went with another supplier" />
              </div>
            )}
          </div>
          <button type="submit" className="btn primary" disabled={busy}>{busy ? "Moving…" : "Move stage"}</button>
          <p className="muted" style={{ fontSize: 12, margin: "8px 0 0" }}>The pipeline rules decide which moves are allowed; if one is refused, the reason is shown here.</p>
          <Notice n={notice} />
        </form>
      ) : <p className="muted" style={{ margin: 0, fontSize: 13 }}>Your role can view the pipeline but not change it.</p>}
    </DashboardCard>
  );
}

/* ---------- follow-up tasks ---------- */
const DUE_HINT = "Today, Tomorrow, This week or YYYY-MM-DD";
const DUE_WORDS = ["today", "tomorrow", "this week"];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Same check the task form elsewhere uses: a date as YYYY-MM-DD or one of the words; blank is allowed. */
export function dueProblem(v: string): string | null {
  const t = v.trim();
  if (!t) return null;
  const valid = ISO_DATE.test(t) && !Number.isNaN(Date.parse(`${t}T00:00:00Z`)) && new Date(`${t}T00:00:00Z`).toISOString().startsWith(t);
  return valid || DUE_WORDS.includes(t.toLowerCase()) ? null : `Due must be ${DUE_HINT}.`;
}

function TasksPanel({ leadId, load, canWrite, onChange }: { leadId: string; load: Load<TaskView>; canWrite: boolean; onChange: () => void }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function patch(id: string, body: Record<string, unknown>, okText: string) {
    setBusy(id); setNotice(null);
    const r = await api(`/api/b2b/leads/${leadId}/tasks/${id}`, "PATCH", body);
    setBusy(null);
    if (!r.ok) { setNotice({ kind: "error", text: failureText(r) }); return false; }
    setNotice({ kind: "ok", text: okText }); setEditing(null); onChange(); return true;
  }

  return (
    <DashboardCard>
      <SectionHeader title="Follow-up tasks" />
      <p className="muted" style={{ fontSize: 12.5, margin: "0 0 12px" }}>To-dos for you. Nothing is sent or scheduled outside the app.</p>
      {load.state === "loading" && <LoadingSkeleton rows={2} height={44} />}
      {load.state === "error" && <ErrorState title="Could not load the tasks" hint={load.message} />}
      {load.state === "unavailable" && <EmptyState title="Follow-up tasks are not set up yet" hint={load.message} />}
      {load.state === "ok" && (load.items.length === 0 ? <EmptyState title="No follow-up tasks" hint="Tasks are created automatically when the stage changes or the lead goes stale, or you can add one below." /> : (
        <div className="list">
          {load.items.map((t) => editing === t.id ? (
            <TaskEditor key={t.id} task={t} busy={busy === t.id} onCancel={() => setEditing(null)} onSave={(b) => patch(t.id, b, "Task saved.")} />
          ) : (
            <div key={t.id} className="list-item" style={{ alignItems: "flex-start", opacity: t.status === "done" ? 0.6 : 1 }}>
              <div className="body">
                <div className="title" style={t.status === "done" ? { textDecoration: "line-through" } : undefined}>{t.title}</div>
                <div className="sub" style={{ whiteSpace: "normal" }}>{t.status === "done" ? "Completed" : `Due ${t.due}`} · {taskTriggerLabel(t.trigger)}</div>
                {t.description && <div className="sub" style={{ whiteSpace: "normal" }}>{t.description}</div>}
                {canWrite && (
                  <div className="row wrap" style={{ gap: 6, marginTop: 8 }}>
                    {t.status !== "done" ? <button className="btn sm" disabled={busy === t.id} onClick={() => patch(t.id, { status: "done" }, "Task completed.")}>Complete</button>
                      : <button className="btn sm" disabled={busy === t.id} onClick={() => patch(t.id, { status: "open" }, "Task reopened.")}>Reopen</button>}
                    <button className="btn sm ghost" onClick={() => { setEditing(t.id); setNotice(null); }}>Edit</button>
                  </div>
                )}
              </div>
              <div className="meta"><StatusBadge status={t.status} /><StatusBadge status={t.priority} /></div>
            </div>
          ))}
        </div>
      ))}
      <Notice n={notice} />
      {canWrite && load.state === "ok" && <NewTask leadId={leadId} onCreated={onChange} />}
    </DashboardCard>
  );
}

function TaskEditor({ task, busy, onSave, onCancel }: { task: TaskView; busy: boolean; onSave: (b: Record<string, unknown>) => void; onCancel: () => void }) {
  const [title, setTitle] = useState(task.title);
  const [due, setDue] = useState(task.dueAt ? task.dueAt.slice(0, 10) : "");
  const [priority, setPriority] = useState(task.priority);
  const [description, setDescription] = useState(task.description ?? "");
  const [problem, setProblem] = useState<string | null>(null);
  function submit(e: React.FormEvent) {
    e.preventDefault();
    const p = !title.trim() ? "A task title is required." : dueProblem(due);
    if (p) { setProblem(p); return; }
    setProblem(null);
    onSave({ title: title.trim(), due: due.trim() || null, priority, description: description.trim() || null });
  }
  return (
    <form onSubmit={submit} className="list-item" style={{ display: "block" }} noValidate aria-label={`Edit ${task.title}`}>
      <div className="field"><label htmlFor={`t-title-${task.id}`}>Task *</label><input id={`t-title-${task.id}`} value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} /></div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "0 16px" }}>
        <div className="field"><label htmlFor={`t-due-${task.id}`}>Due</label><input id={`t-due-${task.id}`} value={due} maxLength={60} placeholder={DUE_HINT} onChange={(e) => setDue(e.target.value)} /></div>
        <div className="field"><label htmlFor={`t-pri-${task.id}`}>Priority</label>
          <select id={`t-pri-${task.id}`} value={priority} onChange={(e) => setPriority(e.target.value as TaskView["priority"])}><option value="high">High</option><option value="medium">Medium</option><option value="low">Low</option></select></div>
      </div>
      <div className="field"><label htmlFor={`t-desc-${task.id}`}>Notes</label><textarea id={`t-desc-${task.id}`} value={description} maxLength={1000} onChange={(e) => setDescription(e.target.value)} /></div>
      <div className="row" style={{ gap: 8 }}><button type="submit" className="btn primary sm" disabled={busy}>{busy ? "Saving…" : "Save task"}</button><button type="button" className="btn ghost sm" onClick={onCancel}>Cancel</button></div>
      {problem && <p role="alert" style={{ margin: "8px 0 0", fontSize: 13, color: "var(--danger)" }}>{problem}</p>}
    </form>
  );
}

function NewTask({ leadId, onCreated }: { leadId: string; onCreated: () => void }) {
  const [title, setTitle] = useState(""); const [due, setDue] = useState(""); const [priority, setPriority] = useState("medium"); const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const p = !title.trim() ? "A task title is required." : dueProblem(due);
    if (p) { setNotice({ kind: "error", text: p }); return; }
    setBusy(true); setNotice(null);
    const r = await api(`/api/b2b/leads/${leadId}/tasks`, "POST", { title: title.trim(), priority, ...(due.trim() ? { due: due.trim() } : {}), ...(description.trim() ? { description: description.trim() } : {}) });
    setBusy(false);
    if (!r.ok) { setNotice({ kind: "error", text: r.status === 400 ? (r.data.error ?? "Check the task details.") : failureText(r) }); return; }
    setTitle(""); setDue(""); setDescription(""); setPriority("medium");
    setNotice({ kind: "ok", text: "Task added." }); onCreated();
  }
  return (
    <form onSubmit={submit} noValidate style={{ marginTop: 16, borderTop: "1px solid var(--line)", paddingTop: 16 }} aria-label="Add a follow-up task">
      <div className="eyebrow">Add a task</div>
      <div className="field"><label htmlFor="nt-title">Task *</label><input id="nt-title" value={title} maxLength={200} placeholder="e.g. Send the wholesale price list" onChange={(e) => { setTitle(e.target.value); setNotice(null); }} /></div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "0 16px" }}>
        <div className="field"><label htmlFor="nt-due">Due</label><input id="nt-due" value={due} maxLength={60} placeholder={DUE_HINT} onChange={(e) => setDue(e.target.value)} /></div>
        <div className="field"><label htmlFor="nt-pri">Priority</label><select id="nt-pri" value={priority} onChange={(e) => setPriority(e.target.value)}><option value="medium">Medium</option><option value="high">High</option><option value="low">Low</option></select></div>
      </div>
      <div className="field"><label htmlFor="nt-desc">Notes</label><textarea id="nt-desc" value={description} maxLength={1000} onChange={(e) => setDescription(e.target.value)} /></div>
      <button type="submit" className="btn primary" disabled={busy}>{busy ? "Adding…" : "Add task"}</button>
      <Notice n={notice} />
    </form>
  );
}

/* ---------- recording an activity ---------- */
const MANUAL_NOTE: Partial<Record<ActivityType, string>> = {
  whatsapp: "This only records a WhatsApp conversation that already happened. Nothing is sent.",
  email: "This only records an email conversation that already happened. Nothing is sent.",
};
const localNow = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };

function ActivityPanel({ leadId, canWrite, onRecorded }: { leadId: string; canWrite: boolean; onRecorded: () => void }) {
  const [type, setType] = useState<ActivityType>("call");
  const [description, setDescription] = useState("");
  const [occurredAt, setOccurredAt] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  if (!canWrite) return null;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const text = description.trim();
    if (!text) { setNotice({ kind: "error", text: "Describe what happened." }); return; }
    if (text.length > MAX_DESCRIPTION) { setNotice({ kind: "error", text: `Keep the description to ${MAX_DESCRIPTION} characters.` }); return; }
    let iso: string | undefined;
    if (occurredAt) {
      const t = new Date(occurredAt);
      if (Number.isNaN(t.getTime())) { setNotice({ kind: "error", text: "Enter a valid date and time." }); return; }
      if (t.getTime() > Date.now() + 5 * 60_000) { setNotice({ kind: "error", text: "An interaction cannot be dated in the future." }); return; }
      iso = t.toISOString();
    }
    setBusy(true); setNotice(null);
    const r = await api(`/api/b2b/leads/${leadId}/activities`, "POST", { type, description: text, ...(iso ? { occurredAt: iso } : {}) });
    setBusy(false);
    if (!r.ok) { setNotice({ kind: "error", text: r.status === 400 ? (r.data.error ?? "Check the details.") : failureText(r) }); return; }
    setDescription(""); setOccurredAt("");
    setNotice({ kind: "ok", text: `${ACTIVITY_LABELS[type]} recorded.` }); onRecorded();
  }
  return (
    <DashboardCard>
      <SectionHeader title="Record an interaction" />
      <form onSubmit={submit} noValidate aria-label="Record an interaction">
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "0 16px" }}>
          <div className="field"><label htmlFor="act-type">What kind *</label>
            <select id="act-type" value={type} onChange={(e) => { setType(e.target.value as ActivityType); setNotice(null); }}>{ACTIVITY_TYPES.map((t) => <option key={t} value={t}>{ACTIVITY_LABELS[t]}</option>)}</select></div>
          <div className="field"><label htmlFor="act-when">When it happened (blank = now)</label>
            <input id="act-when" type="datetime-local" value={occurredAt} max={localNow()} onChange={(e) => setOccurredAt(e.target.value)} /></div>
        </div>
        <div className="field"><label htmlFor="act-desc">What happened *</label>
          <textarea id="act-desc" value={description} maxLength={MAX_DESCRIPTION} placeholder="Write what was said or agreed, in your own words" onChange={(e) => { setDescription(e.target.value); setNotice(null); }} /></div>
        {MANUAL_NOTE[type] && <p className="muted" style={{ fontSize: 12.5, margin: "0 0 12px" }}>{MANUAL_NOTE[type]}</p>}
        <button type="submit" className="btn primary" disabled={busy}>{busy ? "Recording…" : "Record"}</button>
        <Notice n={notice} />
      </form>
    </DashboardCard>
  );
}

/* ---------- the combined timeline ---------- */
const KIND_BADGE: Record<TimelineKind, { label: string; cls: string }> = {
  interaction: { label: "Interaction", cls: "rose" }, stage: { label: "Stage change", cls: "info" }, task: { label: "Automatic task", cls: "champagne" },
};

function TimelinePanel({ history, tasks }: { history: Load<HistoryView>; tasks: Load<TaskView> }) {
  const [filter, setFilter] = useState<"all" | TimelineKind>("all");
  const loading = history.state === "loading" || tasks.state === "loading";
  const entries = buildTimeline(history.state === "ok" ? history.items : [], tasks.state === "ok" ? tasks.items : []);
  const shown = filter === "all" ? entries : entries.filter((e) => e.kind === filter);
  return (
    <DashboardCard>
      <SectionHeader title="Timeline" />
      <div className="filters" role="group" aria-label="Timeline filter">
        {timelineFilters.map((f) => <button key={f.id} type="button" className="chip" aria-current={filter === f.id} onClick={() => setFilter(f.id)}>{f.label}</button>)}
      </div>
      {loading && <LoadingSkeleton rows={3} height={40} />}
      {history.state === "error" && <ErrorState title="Could not load the history" hint={history.message} />}
      {history.state === "unavailable" && <p className="muted" role="status" style={{ fontSize: 13 }}>Interaction and stage history is not set up yet. {history.message}</p>}
      {!loading && history.state !== "error" && (shown.length === 0 ? <EmptyState title="Nothing here yet" hint="Interactions you record, stage changes and automatic follow-up tasks appear here." /> : (
        <ul className="timeline">
          {shown.map((e) => (
            <li key={`${e.kind}-${e.id}`}>
              <span className={`badge ${KIND_BADGE[e.kind].cls}`}>{KIND_BADGE[e.kind].label}</span>{" "}
              <b style={{ fontWeight: 500 }}>{e.title}</b>
              {e.detail && <div style={{ whiteSpace: "pre-wrap" }}>{e.detail}</div>}
              <small>{when(e.at)}</small>
            </li>
          ))}
        </ul>
      ))}
    </DashboardCard>
  );
}

/* ---------- stale leads (lead list) ---------- */
interface StaleLeadView { leadId: string; retailerId: string; business: string; stage: PipelineStage; daysIdle: number; basis: "human_activity" | "stage_change"; hasRecentTask: boolean; lastHumanActivityAt: string | null }
export function StaleLeadsPanel({ canWrite }: { canWrite: boolean }) {
  const router = useRouter();
  const [s, setS] = useState<{ state: "loading" } | { state: "ok"; leads: StaleLeadView[]; days: number } | { state: "unavailable"; message: string } | { state: "error"; message: string }>({ state: "loading" });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    api<{ leads?: StaleLeadView[]; staleDays?: number }>("/api/b2b/stale").then((r) => {
      if (!live) return;
      if (r.ok) setS({ state: "ok", leads: r.data.leads ?? [], days: r.data.staleDays ?? 14 });
      else if (r.status === 503) setS({ state: "unavailable", message: r.data.error ?? "Not set up yet." });
      else setS({ state: "error", message: failureText(r) });
    });
    return () => { live = false; };
  }, [tick]);

  async function create() {
    setBusy(true); setNotice(null);
    const r = await api<{ created?: number; alreadyHaveTask?: number; deferred?: number }>("/api/b2b/stale", "POST");
    setBusy(false);
    if (!r.ok) { setNotice({ kind: "error", text: failureText(r) }); return; }
    const { created = 0, alreadyHaveTask = 0, deferred = 0 } = r.data;
    setNotice({ kind: "ok", text: `${created} follow-up task${created === 1 ? "" : "s"} created, ${alreadyHaveTask} already had one${deferred ? `, ${deferred} more will be handled by the next run` : ""}.` });
    setTick((t) => t + 1); router.refresh();
  }

  return (
    <DashboardCard>
      <SectionHeader title="Stale leads" />
      {s.state === "loading" && <LoadingSkeleton rows={2} height={40} />}
      {s.state === "error" && <ErrorState title="Could not check for stale leads" hint={s.message} onRetry={() => { setS({ state: "loading" }); setTick((t) => t + 1); }} />}
      {s.state === "unavailable" && <EmptyState title="Not set up yet" hint={s.message} />}
      {s.state === "ok" && (
        <>
          <p className="muted" style={{ fontSize: 12.5, margin: "0 0 12px" }}>Open leads with no recorded activity (an interaction or a stage change) for {s.days} days or more.</p>
          {s.leads.length === 0 ? <EmptyState title="No stale leads" hint="Every open lead has had recent activity." /> : (
            <div className="list">
              {s.leads.map((l) => (
                <Link key={l.leadId} href={`/retailers/${l.retailerId}`} className="list-item">
                  <div className="body"><div className="title">{l.business}</div><div className="sub">{STAGE_LABELS[l.stage]} · {l.daysIdle} days since {l.basis === "human_activity" ? "the last interaction" : "the last stage change"}</div></div>
                  <div className="meta">{l.hasRecentTask ? <span className="badge sage">Task exists</span> : <span className="badge champagne">Needs a task</span>}</div>
                </Link>
              ))}
            </div>
          )}
          {canWrite && s.leads.some((l) => !l.hasRecentTask) && (
            <div style={{ marginTop: 12 }}>
              <button type="button" className="btn primary" disabled={busy} onClick={create}>{busy ? "Creating…" : "Create follow-up tasks"}</button>
              <p className="muted" style={{ fontSize: 12, margin: "8px 0 0" }}>Adds one to-do per stale lead. Nothing is sent to the retailers.</p>
            </div>
          )}
          <Notice n={notice} />
        </>
      )}
    </DashboardCard>
  );
}
