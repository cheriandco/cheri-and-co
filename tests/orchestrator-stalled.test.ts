/** Orchestrator: stalled opportunities. Pure rule over a live organisation's own retailers; evidence-based, explainable, nothing is created or sent. */
import { describe, expect, it } from "vitest";
import { buildSuggestions, stalledLeads, STALLED_AFTER_DAYS } from "@/lib/agent-logic";
import type { Retailer, Task } from "@/types";

const NOW = new Date("2026-12-03T12:00:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();
const r = (id: string, o: Partial<Retailer> = {}): Retailer => ({ id, business: `Shop ${id}`, location: "Indore", category: "Boutique", score: 60, temperature: "WARM", status: "x", lastActivity: "", contact: "", email: "", phone: "", instagram: "", website: "", mapsUrl: "", qualification: "", stage: "contacted", lastActivityAt: daysAgo(20), ...o });
const run = (retailers: Retailer[], tasks: Task[] = []) => buildSuggestions({ tasks, deals: [], retailers, approvals: [], amazon: [] }, NOW);

describe("stalled leads", () => {
  it("an open lead idle for 14 days or more is stalled, oldest first; 13 days is not", () => {
    const list = stalledLeads([r("a", { lastActivityAt: daysAgo(14) }), r("b", { lastActivityAt: daysAgo(13) }), r("c", { lastActivityAt: daysAgo(40) })], NOW);
    expect(list.map((x) => [x.retailer.id, x.days])).toEqual([["c", 40], ["a", STALLED_AFTER_DAYS]]);
  });
  it("won, lost, undated and unparseable leads are never stalled", () => {
    expect(stalledLeads([r("w", { stage: "won" }), r("l", { stage: "lost" }), r("u", { lastActivityAt: undefined }), r("x", { lastActivityAt: "garbage" })], NOW)).toEqual([]);
  });
  it("the recommendation states its evidence and links to the lead", () => {
    const s = run([r("a")]);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ key: "b2b-stalled-a", href: "/retailers/a", priority: "medium" });
    expect(s[0].evidence).toMatch(/20 days ago/);
  });
  it("an open task for the lead hides it, and a hot lead is not suggested twice", () => {
    const task = { id: "t", title: "Call", status: "open", href: "/retailers/a" } as unknown as Task;
    expect(run([r("a")], [task])).toEqual([]);
    const hot = run([r("h", { temperature: "HOT" })]);
    expect(hot.map((x) => x.key)).toEqual(["b2b-h"]);
  });
  it("at most three are suggested", () => {
    expect(run(["1", "2", "3", "4", "5"].map((i) => r(i))).filter((x) => x.key.startsWith("b2b-stalled")).length).toBe(3);
  });
});

import { duplicateLeadRecommendations, escalationRecommendations, missingInformationRecommendations } from "@/lib/orchestrator-recs";

const task = (title: string, o: Partial<Task> = {}): Task => ({ id: title, title, source: "B2C enquiry", due: "", priority: "high", assignee: "", status: "open", href: "/b2c?enquiry=e1", ...o });

describe("client-rule recommendations", () => {
  it("customer escalations and wholesale requests are counted separately, from open escalated follow-ups only", () => {
    const rs = escalationRecommendations([
      task("Follow up: Ayush: A refund request. Next: x"), task("Follow up: Ayush: A complaint. Next: y"), task("Follow up: Ayush: A wholesale enquiry. Next: z", { href: "/b2c?enquiry=e9" }),
      task("Follow up: Ayush: A refund request. Next: done", { status: "done" }), task("Call the boutique", { source: "Manual" }),
    ]);
    expect(rs.map((x) => x.key)).toEqual(["b2c-escalations", "b2c-wholesale"]);
    expect(rs[0].evidence).toMatch(/2 open follow-ups/);
    expect(rs[1]).toMatchObject({ href: "/b2c?enquiry=e9", priority: "medium" });
  });
  it("nothing escalated means nothing is recommended", () => { expect(escalationRecommendations([])).toEqual([]); });
  it("leads sharing a phone number (any format) or a website are flagged for the owner to check, never merged", () => {
    const a = r("a", { phone: "98765 43210" }), b = r("b", { phone: "+91 98765-43210" }), c = r("c", { phone: "90000 00001" });
    const out = duplicateLeadRecommendations([a, b, c]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ key: "crm-duplicate-leads", href: "/retailers/a" });
    expect(out[0].reason).toMatch(/owner's approval/);
    expect(duplicateLeadRecommendations([a, c])).toEqual([]);
    expect(duplicateLeadRecommendations([r("x", { website: "https://www.same.example/" }), r("y", { website: "same.example" })])).toHaveLength(1);
  });
  it("open leads with no score are listed as missing information; scored and closed ones are not", () => {
    const sc = (scored: boolean) => ({ scored } as Retailer["scoring"]);
    expect(missingInformationRecommendations([r("a", { scoring: sc(false) }), r("b", { scoring: sc(true) }), r("c", { scoring: sc(false), stage: "won" })])[0].evidence).toMatch(/1 open lead with no score/);
    expect(missingInformationRecommendations([r("a")])).toEqual([]);
  });
});
