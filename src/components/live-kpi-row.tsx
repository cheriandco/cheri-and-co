import Link from "next/link";
import type { LiveKpi } from "@/lib/live-overview";

/** The live dashboard's KPI row. Same card look as the sample row, but with no trend line, percentage change or comparison: those need history the app does not keep.
 *  A figure that could not be read shows "–" and says why; it is never shown as 0. */
export function LiveKpiRow({ kpis }: { kpis: LiveKpi[] }) {
  if (!kpis.length) return null;
  return (
    <section className="grid kpis" aria-label="Key metrics" data-testid="live-kpis">
      {kpis.map((k) => (
        <Link key={k.id} href={k.href} className="card kpi" aria-label={`${k.label}: ${k.value === null ? "unavailable" : k.value}`} data-testid={`kpi-${k.id}`}>
          <span className="label">{k.label}</span>
          <span className="value num" data-testid={`kpi-${k.id}-value`}>{k.value === null ? "–" : k.value.toLocaleString("en-IN")}</span>
          <span className="cmp">{k.note}</span>
        </Link>
      ))}
    </section>
  );
}
