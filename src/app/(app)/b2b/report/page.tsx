import type { Metadata } from "next";
import Link from "next/link";
import { isLiveOrg } from "@/lib/auth/access";
import { ACTIVITY_LABELS, ACTIVITY_TYPES } from "@/lib/b2b-activities";
import { sourceLabel, STAGE_ORDER } from "@/lib/b2b-lead-ui";
import {
  FUNNEL, MIN_CLOSED_FOR_RATE, PRESETS, describeWindow, funnelSteps, hasAnyData, rate, rateText, readWindow, sourceConversion, sparse, winRate,
  type DimensionGroup, type Rate, type SalesReport,
} from "@/lib/b2b-report";
import { liveSalesReport, SalesReportNotSetUpError } from "@/services/b2b-report";
import { liveHandoffSummary } from "@/services/b2b-handoff";
import { awaitingText } from "@/lib/b2b-handoff";
import { BarChart } from "@/components/charts";
import { DashboardCard, DataTable, EmptyState, PageHeader, SectionHeader } from "@/components/ui";

export const metadata: Metadata = { title: "B2B Sales Report" };
export const dynamic = "force-dynamic";

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const TEMPS: { id: keyof SalesReport["pipeline"]["by_temperature"]; label: string }[] = [
  { id: "HOT", label: "Hot" }, { id: "WARM", label: "Warm" }, { id: "COLD", label: "Cold" }, { id: "unscored", label: "Not scored" }, { id: "other", label: "Other" },
];
const num = (n: number) => n.toLocaleString("en-IN");
/** A rate in a table cell: the percentage with its working, or an honest "not available". */
const RateCell = ({ r }: { r: Rate }) => (r.value === null ? <span className="muted">Not available</span> : <span className="num">{r.value}% <span className="muted">({r.numerator} of {r.denominator})</span></span>);
const Metric = ({ label, value, hint }: { label: string; value: string; hint?: string }) => (
  <DashboardCard tint><div className="muted">{label}</div><div className="serif" style={{ fontSize: 38 }}>{value}</div>{hint && <div className="muted" style={{ fontSize: 12.5 }}>{hint}</div>}</DashboardCard>
);
/** One horizontal bar per row, scaled to the largest value; a missing denominator never draws a bar. */
function Bars({ rows }: { rows: { label: string; value: number }[] }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <div className="stack-sm" role="list">
      {rows.map((r) => (
        <div key={r.label} role="listitem" style={{ display: "grid", gridTemplateColumns: "120px 1fr 44px", gap: 10, alignItems: "center" }}>
          <span>{r.label}</span>
          <span style={{ background: "var(--line)", borderRadius: 6, height: 10, overflow: "hidden" }}><span style={{ display: "block", height: "100%", width: `${(r.value / max) * 100}%`, background: "var(--rose)" }} /></span>
          <span className="num" style={{ textAlign: "right" }}>{num(r.value)}</span>
        </div>
      ))}
    </div>
  );
}

function DimensionTable({ title, groups, distinct, none }: { title: string; groups: DimensionGroup[]; distinct: number; none: string }) {
  return (
    <DashboardCard flush>
      <div style={{ padding: "22px 22px 0" }}><SectionHeader title={title} /></div>
      <DataTable rows={groups.map((g, i) => ({ id: String(g.key ?? `none-${i}`), ...g }))} empty={{ title: "No leads yet", hint: "Add or import leads to see them here." }} columns={[
        { header: title.replace("Leads by ", ""), primary: true, cell: (g) => g.label ?? <span className="muted">{none}</span> },
        { header: "Leads", cell: (g) => <span className="num">{g.count}</span> },
        { header: "Open", cell: (g) => <span className="num">{g.count - g.by_stage.won - g.by_stage.lost}</span> },
        { header: "Won / lost", cell: (g) => <span className="num">{g.by_stage.won} / {g.by_stage.lost}</span> },
        { header: "Hot / warm / cold", cell: (g) => <span className="num">{g.by_temperature.HOT} / {g.by_temperature.WARM} / {g.by_temperature.COLD}</span> },
        { header: "Not scored", cell: (g) => <span className="num">{g.by_temperature.unscored}</span> },
      ]} />
      {distinct > groups.length && <p className="muted" style={{ margin: "0 22px 18px", fontSize: 12.5 }}>Showing the {groups.length} largest of {distinct} groups.</p>}
    </DashboardCard>
  );
}

export default async function B2BReportPage({ searchParams }: { searchParams: Promise<{ range?: string; from?: string; to?: string; bucket?: string }> }) {
  const q = await searchParams;
  const live = await isLiveOrg();
  const header = <PageHeader eyebrow="B2B Lead Agent" title="B2B Sales Report" subtitle="Pipeline health, lead sources, conversion, ageing and logged sales activity, from your live data." actions={<Link className="btn ghost" href="/b2b">Back to leads</Link>} />;
  if (!live) return <div className="stack">{header}<EmptyState title="Reports use live organisation data" hint="The public sample has no real leads, so there is nothing to report on. Sign in to a live organisation." /></div>;

  const w = readWindow(q);
  let report: SalesReport | null = null, notSetUp = false;
  try { report = await liveSalesReport(w); } catch (e) { if (e instanceof SalesReportNotSetUpError) notSetUp = true; else throw e; }
  if (notSetUp || !report) return <div className="stack">{header}<EmptyState title="The sales report is not set up yet" hint="Its database migration (and the earlier lead, follow-up and activity migrations it reads) has not been applied. Nothing is wrong with your data." /></div>;
  if (!hasAnyData(report)) return <div className="stack">{header}<EmptyState title="No leads, activity or follow-ups yet" hint="Once leads are added and interactions are recorded, this report fills in. Nothing is shown for data that does not exist." action={<Link className="btn" href="/b2b">Add a lead</Link>} /></div>;

  const handoff = await liveHandoffSummary(); // separate from the report: null when that migration is not applied
  const p = report.pipeline, c = report.conversion, a = report.ageing, act = report.activity;
  const overall = winRate(c.won, c.lost);
  const keepBucket: Record<string, string> = q.bucket ? { bucket: q.bucket } : {};
  const customOpen = w.preset === "custom";

  return (
    <div className="stack">
      {header}
      <DashboardCard>
        <SectionHeader title="Date range" />
        {w.invalid && <p role="alert" style={{ margin: "0 0 10px", color: "var(--danger)" }}>{w.invalid} Showing the last 90 days instead.</p>}
        <div className="filters" role="group" aria-label="Date range">
          {PRESETS.map((r) => <Link key={r.id} className="chip" href={`/b2b/report?${new URLSearchParams({ range: r.id, ...keepBucket })}`} aria-current={w.preset === r.id}>{r.label}</Link>)}
        </div>
        <form method="get" action="/b2b/report" className="filters" style={{ marginTop: 10, alignItems: "end" }}>
          <input type="hidden" name="range" value="custom" />
          <label>From <input type="date" name="from" defaultValue={customOpen ? w.from?.slice(0, 10) ?? "" : ""} /></label>
          <label>To (last day included) <input type="date" name="to" defaultValue={customOpen && w.to ? new Date(new Date(w.to).getTime() - 86400000).toISOString().slice(0, 10) : ""} /></label>
          <button className="btn" type="submit">Apply</button>
        </form>
        <p className="muted" style={{ margin: "10px 0 0", fontSize: 12.5 }}>
          Showing: <strong>{describeWindow(w)}</strong>. The range applies to <em>leads created</em> (sources, conversion), <em>stage changes</em> (outcomes) and <em>interactions recorded</em> (activity).
          The pipeline overview, ageing, follow-up workload, category and location sections are a snapshot of right now and do not change with the range.
          Dates are UTC. Generated {report.generated_at.slice(0, 16).replace("T", " ")} UTC.
        </p>
      </DashboardCard>

      <section className="stack" aria-label="Pipeline overview">
        <SectionHeader title="Pipeline overview" />
        <div className="grid three">
          <Metric label="Total leads" value={num(p.total)} hint="Every lead, as of now" />
          <Metric label="Open" value={num(p.open)} hint="Not yet won or lost" />
          <Metric label="Closed" value={num(p.closed)} hint={`${p.by_stage.won} won, ${p.by_stage.lost} lost`} />
        </div>
        <div className="grid two">
          <DashboardCard><SectionHeader title="By stage" /><Bars rows={STAGE_ORDER.map((s) => ({ label: cap(s), value: p.by_stage[s] }))} /></DashboardCard>
          <DashboardCard>
            <SectionHeader title="By temperature (open leads)" />
            <Bars rows={TEMPS.filter((t) => t.id !== "other" || p.by_temperature.other > 0).map((t) => ({ label: t.label, value: p.by_temperature[t.id] }))} />
            <p className="muted" style={{ margin: "10px 0 0", fontSize: 12.5 }}>
              {p.by_temperature.unscored} lead{p.by_temperature.unscored === 1 ? " has" : "s have"} no saved score. They are shown separately as “Not scored” and are never counted as cold. Only open leads are counted here: won and lost leads are left out.
            </p>
          </DashboardCard>
        </div>
      </section>

      {handoff && (
        <section className="stack" aria-label="Won lead handoff">
          <SectionHeader title="Won leads and customer handoff" />
          <div className="grid three">
            <Metric label="Won leads" value={num(handoff.won_leads)} hint="Currently won, as of now" />
            <Metric label="Handed off" value={num(handoff.completed)} hint="Linked to a customer, with an order or a recorded “no order”" />
            <Metric label="Awaiting or pending" value={num(handoff.awaiting + handoff.pending)} hint={`${handoff.awaiting} not started, ${handoff.pending} pending`} />
          </div>
          <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>{awaitingText(handoff)} A won lead is not a paid order, and these counts do not change the win rate above.{handoff.handed_off_not_won > 0 && ` ${handoff.handed_off_not_won} handed-off lead${handoff.handed_off_not_won === 1 ? " has" : "s have"} since been moved out of Won; handoff status and Won status are tracked separately.`}{handoff.corrected > 0 && ` ${handoff.corrected} earlier handoff${handoff.corrected === 1 ? " was" : "s were"} corrected (kept as history).`}</p>
        </section>
      )}

      <section className="stack" aria-label="Lead sources">
        <SectionHeader title="Lead source analysis" />
        <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>Leads created in the range, grouped by where they came from. “Not recorded” means the source was never set; it is not assumed to be manual.</p>
        <DashboardCard flush>
          <DataTable rows={report.sources.map((s) => ({ id: s.source ?? "unknown", ...s }))} empty={{ title: "No leads were created in this range", hint: "Try a wider date range." }} columns={[
            { header: "Source", primary: true, cell: (s) => (s.source === null ? <span title="No source was recorded for these leads">Unknown</span> : sourceLabel(s.source)) },
            { header: "Leads", cell: (s) => <span className="num">{s.count}</span> },
            ...(["new", "qualified", "contacted", "interested", "negotiation"] as const).map((st) => ({ header: cap(st), cell: (s: SalesReport["sources"][number]) => <span className="num">{s.by_stage[st]}</span> })),
            { header: "Won", cell: (s) => <span className="num">{s.by_stage.won}</span> },
            { header: "Lost", cell: (s) => <span className="num">{s.by_stage.lost}</span> },
            { header: "Win rate", cell: (s) => { const x = sourceConversion(s); return <><RateCell r={x.winRate} />{x.winRate.value !== null && sparse(x.won, x.lost) && <div className="muted" style={{ fontSize: 11.5 }}>Fewer than {MIN_CLOSED_FOR_RATE} closed leads: a small sample</div>}</>; } },
          ]} />
        </DashboardCard>
      </section>

      <section className="stack" aria-label="Conversion">
        <SectionHeader title="Conversion" />
        <div className="grid three">
          <Metric label="Won" value={num(c.won)} hint="Leads created in the range, now won" />
          <Metric label="Lost" value={num(c.lost)} hint="Leads created in the range, now lost" />
          <Metric label="Win rate" value={overall.value === null ? "—" : `${overall.value}%`} hint={overall.value === null ? "Not available: no lead in this range has closed yet" : `${overall.numerator} won of ${overall.denominator} closed. Open leads are not counted.`} />
        </div>
        <div className="grid two">
          <DashboardCard>
            <SectionHeader title="Stage-to-stage conversion" />
            {c.leads_with_history === 0 ? <EmptyState title="No stage history for this range" hint="Stage conversion is calculated only from recorded stage changes. Nothing is estimated." /> : (
              <>
                <DataTable rows={funnelSteps(c.reached).map((s) => ({ id: s.from, ...s }))} columns={[
                  { header: "Step", primary: true, cell: (s) => `${cap(s.from)} → ${cap(s.to)}` },
                  { header: "Reached the first stage", cell: (s) => <span className="num">{c.reached[s.from]}</span> },
                  { header: "Went on to the next", cell: (s) => <span className="num">{c.reached[s.to]}</span> },
                  { header: "Rate", cell: (s) => <RateCell r={s.rate} /> },
                ]} />
                <p className="muted" style={{ margin: "10px 0 0", fontSize: 12.5 }}>
                  “Reached” means the lead is at that stage or has been at a later one, from its recorded stage changes. {FUNNEL.length - 1} steps; leads that skipped a stage count as having passed it.
                  {c.leads_without_history > 0 && ` ${c.leads_without_history} lead${c.leads_without_history === 1 ? " has" : "s have"} no stage history and ${c.leads_without_history === 1 ? "is" : "are"} left out of this table.`}
                </p>
              </>
            )}
          </DashboardCard>
          <DashboardCard>
            <SectionHeader title="Outcomes recorded in the range" />
            <p style={{ margin: 0 }}>Won: <strong className="num">{c.outcomes_in_window.won}</strong> · Lost: <strong className="num">{c.outcomes_in_window.lost}</strong></p>
            <p className="muted" style={{ margin: "8px 0 0", fontSize: 12.5 }}>
              Counted by <em>when the lead was closed</em>, whichever month it was created in. The win rate above is by <em>when the lead was created</em>, so the two can differ.
              Cohort size: {c.open} open, {c.won + c.lost} closed ({rateText(rate(c.won + c.lost, c.cohort_total))} of {c.cohort_total} created in the range).
            </p>
          </DashboardCard>
        </div>
      </section>

      <section className="stack" aria-label="Pipeline ageing">
        <SectionHeader title="Pipeline ageing and follow-up workload" />
        <div className="grid three">
          <Metric label="Open leads" value={num(a.open_leads)} hint="As of now" />
          <Metric label="Stale" value={num(a.stale)} hint={`No stage change or interaction for ${a.stale_days}+ days, the same rule as the stale-lead list`} />
          <Metric label="No interaction logged" value={num(a.without_logged_interaction)} hint="Open leads with no recorded call, message or note" />
        </div>
        <div className="grid two">
          <DashboardCard>
            <SectionHeader title="Time in current stage" />
            <Bars rows={[{ label: "0–7 days", value: a.time_in_stage.d0_7 }, { label: "8–14 days", value: a.time_in_stage.d8_14 }, { label: "15–30 days", value: a.time_in_stage.d15_30 }, { label: "31+ days", value: a.time_in_stage.d31_plus }, { label: "Unknown", value: a.time_in_stage.unknown }]} />
            <p className="muted" style={{ margin: "10px 0 0", fontSize: 12.5 }}>From the latest recorded entry into the current stage. “Unknown” leads have no stage history, so no time is guessed.</p>
            <DataTable rows={(["new", "qualified", "contacted", "interested", "negotiation"] as const).map((s) => ({ id: s, stage: s, days: a.avg_days_in_stage[s] }))} columns={[
              { header: "Stage", primary: true, cell: (r) => cap(r.stage) },
              { header: "Average days in stage", cell: (r) => (r.days === null ? <span className="muted">No open leads</span> : <span className="num">{r.days}</span>) },
            ]} />
          </DashboardCard>
          <DashboardCard>
            <SectionHeader title="Days since last activity" />
            <Bars rows={[{ label: "0–7 days", value: a.idle.d0_7 }, { label: "8–14 days", value: a.idle.d8_14 }, { label: "15–30 days", value: a.idle.d15_30 }, { label: "31+ days", value: a.idle.d31_plus }]} />
            <SectionHeader title="Pending follow-up tasks" />
            {a.tasks.pending === 0 ? <p className="muted" style={{ margin: 0 }}>No pending lead follow-up tasks.</p> : (
              <p style={{ margin: 0 }}>
                <strong className="num">{a.tasks.pending}</strong> pending · <strong className="num">{a.tasks.overdue}</strong> overdue{a.tasks.oldest_overdue_days !== null && ` (oldest ${a.tasks.oldest_overdue_days} day${a.tasks.oldest_overdue_days === 1 ? "" : "s"})`} · <strong className="num">{a.tasks.due_next_7_days}</strong> due in the next 7 days · <strong className="num">{a.tasks.no_due_date}</strong> with no due date
                <br /><span className="muted" style={{ fontSize: 12.5 }}>By kind: {a.tasks.by_kind.stage} stage follow-up, {a.tasks.by_kind.stale} stale-lead, {a.tasks.by_kind.manual} added by hand. Open and postponed tasks linked to a lead.</span>
              </p>
            )}
          </DashboardCard>
        </div>
      </section>

      <section className="stack" aria-label="Sales activity">
        <SectionHeader title="Sales activity" />
        <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>Interactions people recorded by hand, by the date they happened. They are records, not proof that Cheri &amp; Co. sent anything: no message is sent from here.</p>
        {act.total === 0 ? <EmptyState title="No interactions recorded in this range" hint="Record calls, WhatsApp, email, meetings and notes on a lead to see activity here." /> : (
          <div className="grid two">
            <DashboardCard>
              <SectionHeader title={`${num(act.total)} interactions across ${num(act.leads_touched)} lead${act.leads_touched === 1 ? "" : "s"}`} />
              <Bars rows={ACTIVITY_TYPES.map((t) => ({ label: ACTIVITY_LABELS[t], value: act.by_type[t] }))} />
            </DashboardCard>
            <DashboardCard>
              <SectionHeader title={`Trend by ${w.bucket}`} />
              {act.trend.length > 0 && <BarChart data={act.trend.map((b) => ({ label: b.bucket.slice(5), value: b.total }))} title={`Interactions by ${w.bucket}`} />}
              <div className="filters" role="group" aria-label="Trend grouping">
                {(["day", "week", "month"] as const).map((b) => <Link key={b} className="chip" href={`/b2b/report?${new URLSearchParams({ ...(q.range ? { range: q.range } : {}), ...(q.from ? { from: q.from } : {}), ...(q.to ? { to: q.to } : {}), bucket: b })}`} aria-current={w.bucket === b}>{cap(b)}</Link>)}
              </div>
              <p className="muted" style={{ margin: "8px 0 0", fontSize: 12.5 }}>Each bar is labelled with the first day of the {w.bucket} (UTC; weeks start Monday). Periods with no interactions have no bar.</p>
            </DashboardCard>
          </div>
        )}
      </section>

      <section className="stack" aria-label="Category and location">
        <SectionHeader title="Category and location" />
        <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>Every lead, as of now. Capital letters and spacing do not split a group; leads with no category or location are grouped together rather than dropped.</p>
        <DimensionTable title="Leads by category" groups={report.categories.groups} distinct={report.categories.distinct} none="No category" />
        <DimensionTable title="Leads by location" groups={report.locations.groups} distinct={report.locations.distinct} none="No location" />
      </section>

      <details className="card" style={{ padding: 18 }}>
        <summary><strong>How these numbers are calculated</strong></summary>
        <ul style={{ margin: "10px 0 0", paddingLeft: 18, lineHeight: 1.6, fontSize: 13.5 }}>
          <li><strong>Win rate</strong> = won ÷ (won + lost), over leads created in the range. Open leads are not in the denominator. With no closed leads it is “Not available”, never 0%.</li>
          <li><strong>Stage-to-stage</strong> = leads that reached the next stage ÷ leads that reached this one, from recorded stage changes only. Nothing is inferred for leads without history.</li>
          <li><strong>Stale</strong> = open leads whose last activity (the later of the last stage change and the last recorded interaction) is older than {a.stale_days} days.</li>
          <li><strong>Temperature</strong>: score 75+ Hot, 55–74 Warm, below 55 Cold. A lead with no saved score is “Not scored”.</li>
          <li><strong>Source</strong> is shown as recorded; a missing source is “Unknown”.</li>
          <li><strong>Counts</strong> are exact. Only your organisation’s data is read, and every role that can view data can view this report.</li>
        </ul>
      </details>
    </div>
  );
}
