/** Demo state across serverless instances: consecutive requests from one browser are served by instances that share no memory, and must still agree.
 *  An "instance" here is a fresh copy of every module (vi.resetModules), so the in-process cache is empty each time; only the browser's cookies carry over. */
import { inflateRawSync } from "node:zlib";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const jars = vi.hoisted(() => {
  const all = new Map<string, Map<string, string>>();
  const state = { who: "anon", sets: [] as { name: string; value: string; options: Record<string, unknown> }[] };
  const jar = (who: string) => all.get(who) ?? all.set(who, new Map()).get(who)!;
  return { all, state, jar };
});

vi.mock("next/headers", () => ({
  cookies: async () => {
    const j = jars.jar(jars.state.who);
    return {
      get: (n: string) => (j.has(n) ? { name: n, value: j.get(n)! } : undefined),
      set: (n: string, v: string, options: Record<string, unknown>) => {
        jars.state.sets.push({ name: n, value: v, options });
        if (options?.maxAge === 0 || v === "") j.delete(n); else j.set(n, v);
      },
    };
  },
}));

vi.stubEnv("NODE_ENV", "production");
vi.stubEnv("DEMO_COOKIE_SECRET", "test-secret-test-secret-0123456789");

type Svc = typeof import("@/services");
type Store = typeof import("@/services/store");
type Cookie = typeof import("@/lib/demo-cookie");

/** A new serverless instance: nothing in memory, same browser cookies. */
async function instance(): Promise<{ s: Svc; store: Store; cookie: Cookie }> {
  vi.resetModules();
  const g = globalThis as { __imiStore?: unknown; __demoVisitors?: unknown };
  delete g.__imiStore; delete g.__demoVisitors; // the in-process cache lives on globalThis; a real new instance starts without it
  return { s: await import("@/services"), store: await import("@/services/store"), cookie: await import("@/lib/demo-cookie") };
}
const visit = (who: string) => { jars.state.who = who; };
const OPS = "cheri_demo_ops";
const VISITOR = "cheri_demo_visitor";

beforeEach(() => { jars.all.clear(); jars.state.sets = []; visit("A"); vi.stubEnv("NODE_ENV", "production"); vi.stubEnv("DEMO_COOKIE_SECRET", "test-secret-test-secret-0123456789"); });
afterEach(() => { vi.useRealTimers(); });

describe("approvals are consistent and idempotent across instances", () => {
  it("an approval made on one instance is seen by every other instance", async () => {
    const first = await (await instance()).s.getApprovals();
    const id = first.find((a) => a.status === "pending" && a.generatedBy === "b2c")!.id;

    expect(await (await instance()).s.decideApproval(id, "approve", "x")).toMatchObject({ ok: true, approval: { status: "approved" } });

    for (let i = 0; i < 3; i++) expect((await (await instance()).s.getApprovals()).find((a) => a.id === id)!.status).toBe("approved");
  });

  it("repeating the same approval on other instances succeeds and records one audit entry", async () => {
    const id = (await (await instance()).s.getApprovals()).find((a) => a.status === "pending")!.id;
    for (let i = 0; i < 4; i++) expect(await (await instance()).s.decideApproval(id, "approve", "x")).toMatchObject({ ok: true, approval: { id, status: "approved" } });
    const s = (await instance()).s;
    expect((await s.getAuditLog()).filter((a) => a.approvalId === id)).toHaveLength(1);
    const ops = jars.jar("A").get(OPS)!;
    expect(ops.length).toBeLessThan(600); // one recorded action, not four
  });

  it("a conflicting decision after the first is refused on any instance, and writes nothing", async () => {
    const id = (await (await instance()).s.getApprovals()).find((a) => a.status === "pending")!.id;
    await (await instance()).s.decideApproval(id, "reject", "x", "no");
    const before = jars.jar("A").get(OPS);
    expect(await (await instance()).s.decideApproval(id, "approve", "x")).toMatchObject({ ok: false, reason: "not_pending" });
    expect(await (await instance()).s.decideApproval(id, "edit", "x", undefined, { title: "changed" })).toMatchObject({ ok: false, reason: "not_pending" });
    expect(jars.jar("A").get(OPS)).toBe(before);
    expect((await (await instance()).s.getApprovals()).find((a) => a.id === id)!.status).toBe("rejected");
  });

  it("the pending count on the dashboard follows the decision on any instance", async () => {
    const before = (await (await instance()).s.getApprovals()).filter((a) => a.status === "pending");
    await (await instance()).s.decideApproval(before[0].id, "approve", "x");
    const d = await (await instance()).s.getDashboardSummary();
    expect(d.kpis.find((k) => k.id === "appr")!.value).toBe(before.length - 1);
  });

  it("an unknown approval is not_found and writes nothing", async () => {
    expect(await (await instance()).s.decideApproval("nope", "approve", "x")).toMatchObject({ ok: false, reason: "not_found" });
    expect(jars.jar("A").get(OPS)).toBeUndefined();
  });
});

describe("tasks: create, read and update agree on every instance", () => {
  const input = { title: "Call Mira about the wholesale catalogue", due: "Friday", priority: "high" as const, assignee: "Anika" };

  it("a created task appears exactly once on other instances, with the same id", async () => {
    const created = await (await instance()).s.createTask(input);
    for (let i = 0; i < 3; i++) {
      const tasks = (await (await instance()).s.getTasks()).filter((t) => t.title === input.title);
      expect(tasks).toHaveLength(1);
      expect(tasks[0].id).toBe(created.id);
    }
  });

  it("creating the same pending task again (a retry or double click) returns it and adds nothing", async () => {
    const a = await (await instance()).s.createTask(input);
    const b = await (await instance()).s.createTask(input);
    expect(b.id).toBe(a.id);
    expect((await (await instance()).s.getTasks()).filter((t) => t.title === input.title)).toHaveLength(1);
  });

  it("an updated task keeps its update on other instances", async () => {
    const t = await (await instance()).s.createTask(input);
    await (await instance()).s.updateTask(t.id, { status: "done" });
    expect((await (await instance()).s.getTasks()).find((x) => x.id === t.id)!.status).toBe("done");
    await (await instance()).s.updateTask("t1", { status: "postponed", due: "Postponed +1 day" });
    const t1 = (await (await instance()).s.getTasks()).find((x) => x.id === "t1")!;
    expect(t1).toMatchObject({ status: "postponed", due: "Postponed +1 day" });
    expect(await (await instance()).s.updateTask("missing", { status: "done" })).toBeNull();
  });

  it("creating a task from an Orchestrator recommendation is idempotent and the recommendation then reads as done", async () => {
    const sugg = (await (await instance()).s.getSuggestions());
    const key = sugg[0].key;
    const a = await (await instance()).s.createTaskFromSuggestion(key);
    const b = await (await instance()).s.createTaskFromSuggestion(key);
    expect(a).not.toBeNull();
    expect(b).toBeNull(); // the recommendation is gone once it has a task, so a retry cannot create a second one
    expect((await (await instance()).s.getTasks()).filter((t) => t.title === a!.title)).toHaveLength(1);
    expect((await (await instance()).s.getSuggestions()).some((x) => x.key === key)).toBe(false);
  });

  it("an overdue sample task stays overdue after a refresh on another instance, and a postponed one does not", async () => {
    const { isOverdue } = await import("@/lib/overdue");
    const t4 = (await (await instance()).s.getTasks()).find((t) => t.id === "t4")!;
    expect(isOverdue(t4.dueAt)).toBe(true);
    await (await instance()).s.updateTask("t4", { status: "postponed", due: "Postponed +1 day" });
    const after = (await (await instance()).s.getTasks()).find((t) => t.id === "t4")!;
    expect(isOverdue(after.dueAt)).toBe(false);
  });
});

describe("pipeline, queued drafts and discovered leads", () => {
  it("a deal move is seen on other instances and repeating it records nothing more", async () => {
    const deal = (await (await instance()).s.getDeals())[0];
    const target = deal.stage === "won" ? "lost" : "won";
    await (await instance()).s.moveDeal(deal.id, target);
    const before = jars.jar("A").get(OPS);
    await (await instance()).s.moveDeal(deal.id, target);
    expect(jars.jar("A").get(OPS)).toBe(before);
    expect((await (await instance()).s.getDeals()).find((d) => d.id === deal.id)!.stage).toBe(target);
    expect((await (await instance()).s.getRetailer(deal.retailerId))!.stage).toBe(target);
  });

  it("a queued B2C draft appears once in Approvals on another instance; queueing it again is refused while pending", async () => {
    const r = await (await instance()).s.queueAgentAction("b2c", "e1");
    expect(r).toMatchObject({ ok: true, approval: { status: "pending", generatedBy: "b2c" } });
    expect(await (await instance()).s.queueAgentAction("b2c", "e1")).toMatchObject({ ok: false, reason: "already_queued" });
    const approvals = await (await instance()).s.getApprovals();
    expect(approvals.filter((a) => a.id === (r as { approval: { id: string } }).approval.id)).toHaveLength(1);
    const links = await (await instance()).s.getActionLinks();
    expect(links["b2c:e1"]).toMatchObject({ status: "pending" });
    // deciding it on yet another instance is reflected in the link status
    await (await instance()).s.decideApproval((r as { approval: { id: string } }).approval.id, "approve", "x");
    expect((await (await instance()).s.getActionLinks())["b2c:e1"]).toMatchObject({ status: "approved" });
  });

  it("a discovered retailer is added once and the CRM pipeline on another instance shows it", async () => {
    const cand = (await (await instance()).s.getDiscovery()).candidates.find((c) => !c.added)!;
    expect(await (await instance()).s.addDiscoveredRetailer(cand.id)).toMatchObject({ ok: true });
    expect(await (await instance()).s.addDiscoveredRetailer(cand.id)).toMatchObject({ ok: false, reason: "exists" });
    const s = (await instance()).s;
    expect((await s.getRetailers()).filter((r) => r.id === `r-${cand.id}`)).toHaveLength(1);
    expect((await s.getDeals()).filter((d) => d.retailerId === `r-${cand.id}`)).toHaveLength(1);
  });

  it("malformed record ids are refused as not found and write nothing", async () => {
    expect(await (await instance()).s.queueAgentAction("b2c", "../../x")).toMatchObject({ ok: false, reason: "not_found" });
    expect(await (await instance()).s.addDiscoveredRetailer("a b")).toMatchObject({ ok: false, reason: "not_found" });
    expect(jars.jar("A").get(OPS)).toBeUndefined();
  });
});

describe("visitors stay separate", () => {
  it("another browser never sees these actions, on any instance", async () => {
    const id = (await (await instance()).s.getApprovals()).find((a) => a.status === "pending")!.id;
    await (await instance()).s.decideApproval(id, "approve", "x");
    await (await instance()).s.createTask({ title: "A only", due: "d", priority: "low", assignee: "x" });
    visit("B");
    expect((await (await instance()).s.getApprovals()).find((a) => a.id === id)!.status).toBe("pending");
    expect((await (await instance()).s.getTasks()).some((t) => t.title === "A only")).toBe(false);
  });

  it("copying one visitor's action cookie to another visitor does nothing (it is bound to the visitor id)", async () => {
    const id = (await (await instance()).s.getApprovals()).find((a) => a.status === "pending")!.id;
    await (await instance()).s.decideApproval(id, "approve", "x");
    const stolen = jars.jar("A").get(OPS)!;
    visit("B");
    await (await instance()).s.createTask({ title: "B makes an id", due: "d", priority: "low", assignee: "x" }); // B gets its own visitor id
    jars.jar("B").set(OPS, stolen);
    expect((await (await instance()).s.getApprovals()).find((a) => a.id === id)!.status).toBe("pending");
  });
});

describe("the cookie is signed, bounded and short-lived", () => {
  it("attributes: HttpOnly, Secure, SameSite=Lax, path /, two-hour life", async () => {
    await (await instance()).s.createTask({ title: "x", due: "d", priority: "low", assignee: "x" });
    const set = jars.state.sets.find((c) => c.name === OPS)!;
    expect(set.options).toMatchObject({ httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 7200 });
    const visitor = jars.state.sets.find((c) => c.name === VISITOR)!;
    expect(visitor.options).toMatchObject({ httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 7200 });
  });

  it("contains no name, email or key, only the visitor's actions", async () => {
    await (await instance()).s.decideApproval((await (await instance()).s.getApprovals())[0].id, "approve", "someone@example.com");
    const value = jars.jar("A").get(OPS)!;
    const payload = inflateRawSync(Buffer.from(value.slice(0, value.lastIndexOf(".")), "base64url")).toString("utf8");
    expect(payload).not.toMatch(/someone@example\.com|@|secret|token|password|key/i);
    expect(JSON.parse(payload).o[0]).toMatchObject({ k: "ad", ac: "approve" });
    expect(value).not.toContain("test-secret");
  });

  it("a flipped character in the payload or the signature discards the state", async () => {
    const id = (await (await instance()).s.getApprovals()).find((a) => a.status === "pending")!.id;
    await (await instance()).s.decideApproval(id, "approve", "x");
    const good = jars.jar("A").get(OPS)!;
    const flip = (v: string, i: number) => v.slice(0, i) + (v[i] === "A" ? "B" : "A") + v.slice(i + 1);
    for (const bad of [flip(good, 3), flip(good, good.length - 2), good.slice(0, -4), good + "x", "garbage", ".", "a.b", ""]) {
      jars.jar("A").set(OPS, bad);
      expect((await (await instance()).s.getApprovals()).find((a) => a.id === id)!.status, bad.slice(0, 20)).toBe("pending");
    }
    jars.jar("A").set(OPS, good);
    expect((await (await instance()).s.getApprovals()).find((a) => a.id === id)!.status).toBe("approved");
  });

  it("a cookie signed with a different key is ignored (a redeploy with a new secret resets the demo)", async () => {
    const id = (await (await instance()).s.getApprovals()).find((a) => a.status === "pending")!.id;
    await (await instance()).s.decideApproval(id, "approve", "x");
    vi.stubEnv("DEMO_COOKIE_SECRET", "another-secret-another-secret-9999");
    expect((await (await instance()).s.getApprovals()).find((a) => a.id === id)!.status).toBe("pending");
  });

  it("a properly signed cookie holding an invalid action is rejected as a whole", async () => {
    const { cookie } = await instance();
    const vid = "11111111-1111-4111-8111-111111111111";
    jars.jar("A").set(VISITOR, vid);
    const bads: unknown[] = [
      { k: "ad", n: "aaaaaaaaaaaa", at: "2026-12-03T00:00:00.000Z", id: "a1", ac: "approve", extra: 1 },          // unknown key
      { k: "ad", n: "aaaaaaaaaaaa", at: "2026-12-03T00:00:00.000Z", id: "a1", ac: "delete" },                      // unknown action
      { k: "tc", n: "aaaaaaaaaaaa", at: "2026-12-03T00:00:00.000Z", ti: "x".repeat(201), du: "d", pr: "low", as: "x", so: "s", hr: "/tasks" },
      { k: "tc", n: "aaaaaaaaaaaa", at: "2026-12-03T00:00:00.000Z", ti: "x", du: "d", pr: "low", as: "x", so: "s", hr: "https://evil.example" },
      { k: "tc", n: "aaaaaaaaaaaa", at: "2026-12-03T00:00:00.000Z", ti: "x", du: "d", pr: "low", as: "x", so: "s", hr: "//evil.example" },
      { k: "tu", n: "aaaaaaaaaaaa", at: "2026-12-03T00:00:00.000Z", id: "t1" },                                      // nothing to change
      { k: "tu", n: "NOT-HEX", at: "2026-12-03T00:00:00.000Z", id: "t1", st: "done" },
      { k: "dm", n: "aaaaaaaaaaaa", at: "yesterday", id: "d1", st: "won" },
      { k: "dm", n: "aaaaaaaaaaaa", at: "2026-12-03T00:00:00.000Z", id: "d1", st: "archived" },
      { k: "qa", n: "aaaaaaaaaaaa", at: "2026-12-03T00:00:00.000Z", ag: "amazon", rf: "x" },                        // Amazon is not an action
      { k: "evil", n: "aaaaaaaaaaaa", at: "2026-12-03T00:00:00.000Z" },
      "string", null, 7, [],
    ];
    const { parseOps } = await import("@/lib/demo-ops");
    for (const bad of bads) {
      expect(parseOps([bad]), JSON.stringify(bad)).toBeNull();
      // and the same through the cookie path
      const { createHmac } = await import("node:crypto");
      const { deflateRawSync } = await import("node:zlib");
      const payload = deflateRawSync(Buffer.from(JSON.stringify({ v: 1, e: Date.now() + 1e6, o: [bad] }))).toString("base64url");
      const sig = createHmac("sha256", Buffer.from("test-secret-test-secret-0123456789")).update(`cheri-demo.v1|${vid}|${payload}`).digest("base64url"); // a correct signature
      expect(cookie.decodeOps(`${payload}.${sig}`, vid, Date.now())).toEqual([]);
    }
    const { createHmac: hm } = await import("node:crypto");
    const { deflateRawSync: df } = await import("node:zlib");
    const good = { k: "dm", n: "bbbbbbbbbbbb", at: "2026-12-03T00:00:00.000Z", id: "d1", st: "won" };
    const gp = df(Buffer.from(JSON.stringify({ v: 1, e: Date.now() + 1e6, o: [good] }))).toString("base64url");
    const gs = hm("sha256", Buffer.from("test-secret-test-secret-0123456789")).update(`cheri-demo.v1|${vid}|${gp}`).digest("base64url");
    expect(cookie.decodeOps(`${gp}.${gs}`, vid, Date.now())).toHaveLength(1); // the control: the same construction with a valid action is accepted
    const dup = { k: "dm", n: "aaaaaaaaaaaa", at: "2026-12-03T00:00:00.000Z", id: "d1", st: "won" };
    expect(parseOps([dup, dup])).toBeNull(); // repeated action id
    expect(parseOps([dup])).toHaveLength(1);
  });

  it("the cookie expires: after two hours the state is gone", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-03T10:00:00Z"));
    const id = (await (await instance()).s.getApprovals()).find((a) => a.status === "pending")!.id;
    await (await instance()).s.decideApproval(id, "approve", "x");
    vi.setSystemTime(new Date("2026-12-03T11:59:00Z"));
    expect((await (await instance()).s.getApprovals()).find((a) => a.id === id)!.status).toBe("approved");
    vi.setSystemTime(new Date("2026-12-03T12:01:00Z"));
    expect((await (await instance()).s.getApprovals()).find((a) => a.id === id)!.status).toBe("pending");
  });

  it("every write extends the life (sliding expiry)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-03T10:00:00Z"));
    await (await instance()).s.createTask({ title: "one", due: "d", priority: "low", assignee: "x" });
    vi.setSystemTime(new Date("2026-12-03T11:30:00Z"));
    await (await instance()).s.createTask({ title: "two", due: "d", priority: "low", assignee: "x" });
    vi.setSystemTime(new Date("2026-12-03T13:00:00Z")); // 3h after the first write, 1.5h after the second
    const titles = (await (await instance()).s.getTasks()).map((t) => t.title);
    expect(titles).toEqual(expect.arrayContaining(["one", "two"]));
  });

  it("the size limit: when the cookie is full a write is refused with a clear message and nothing changes", async () => {
    const { MAX_VALUE, MAX_OPS } = (await instance()).cookie;
    let refused: unknown = null;
    for (let i = 0; i < MAX_OPS + 5 && !refused; i++) {
      try { await (await instance()).s.createTask({ title: `Task number ${i} ${"y".repeat(150)} ${Math.random()}`, due: "d", priority: "low", assignee: "x" }); }
      catch (e) { refused = e; }
    }
    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).message).toMatch(/Reset demo/);
    const value = jars.jar("A").get(OPS)!;
    expect(value.length).toBeLessThanOrEqual(MAX_VALUE);
    const count = (await (await instance()).s.getTasks()).length;
    // the refused write left no partial state: a further read on a new instance sees the same list
    expect((await (await instance()).s.getTasks()).length).toBe(count);
  });
});

describe("Reset demo", () => {
  it("clears this visitor's changes on every instance and leaves other visitors alone", async () => {
    const id = (await (await instance()).s.getApprovals()).find((a) => a.status === "pending")!.id;
    await (await instance()).s.decideApproval(id, "approve", "x");
    visit("B");
    await (await instance()).s.decideApproval(id, "reject", "x");
    visit("A");
    const { store } = await instance();
    expect(await store.resetDemo()).toBe(true);
    expect(jars.jar("A").get(OPS)).toBeUndefined();
    expect((await (await instance()).s.getApprovals()).find((a) => a.id === id)!.status).toBe("pending");
    visit("B");
    expect((await (await instance()).s.getApprovals()).find((a) => a.id === id)!.status).toBe("rejected");
  });

  it("the route clears the cookies, refuses cross-site posts, and works again after a reset", async () => {
    await (await instance()).s.createTask({ title: "to be reset", due: "d", priority: "low", assignee: "x" });
    vi.resetModules();
    const { POST } = await import("@/app/api/demo/reset/route");
    const cross = await POST(new Request("https://demo.example/api/demo/reset", { method: "POST", headers: { origin: "https://evil.example", host: "demo.example", "content-type": "application/json" }, body: "{}" }));
    expect(cross.status).toBe(403);
    expect((await (await instance()).s.getTasks()).some((t) => t.title === "to be reset")).toBe(true);
    vi.resetModules();
    const { POST: post2 } = await import("@/app/api/demo/reset/route");
    const ok = await post2(new Request("https://demo.example/api/demo/reset", { method: "POST", headers: { origin: "https://demo.example", host: "demo.example", "content-type": "application/json" }, body: "{}" }));
    expect(ok.status).toBe(200);
    expect((await (await instance()).s.getTasks()).some((t) => t.title === "to be reset")).toBe(false);
    await (await instance()).s.createTask({ title: "after reset", due: "d", priority: "low", assignee: "x" });
    expect((await (await instance()).s.getTasks()).some((t) => t.title === "after reset")).toBe(true);
  });
});

describe("the signing secret is mandatory in production", () => {
  const prod = (secret: string) => { vi.stubEnv("NODE_ENV", "production"); vi.stubEnv("DEMO_COOKIE_SECRET", secret); };

  it("production: a 32-character or longer secret is used; local development and tests use a local-only key", async () => {
    prod("x".repeat(32));
    expect((await instance()).cookie.signingStrength()).toBe("configured");
    vi.stubEnv("NODE_ENV", "development"); vi.stubEnv("DEMO_COOKIE_SECRET", "");
    expect((await instance()).cookie.signingStrength()).toBe("local-only");
    vi.stubEnv("NODE_ENV", "test");
    expect((await instance()).cookie.signingStrength()).toBe("local-only");
  });

  it("local development works across instances with no secret set", async () => {
    vi.stubEnv("NODE_ENV", "development"); vi.stubEnv("DEMO_COOKIE_SECRET", "");
    const id = (await (await instance()).s.getApprovals()).find((a) => a.status === "pending")!.id;
    await (await instance()).s.decideApproval(id, "approve", "x");
    expect((await (await instance()).s.getApprovals()).find((a) => a.id === id)!.status).toBe("approved");
  });

  for (const [label, secret] of [["missing", ""], ["too short (31 characters)", "y".repeat(31)], ["a placeholder-length value", "secret"]] as const) {
    it(`production with the secret ${label}: no key, demo actions refused with a 503, nothing stored, the app still reads`, async () => {
      prod(secret);
      const { cookie, s } = await instance();
      expect(cookie.signingAvailable()).toBe(false);
      expect(cookie.signingStrength()).toBeNull();
      const pending = (await s.getApprovals()).filter((a) => a.status === "pending");
      expect(pending.length).toBeGreaterThan(0); // reads still work and show the untouched sample
      jars.state.sets = [];
      await expect((await instance()).s.decideApproval(pending[0].id, "approve", "x")).rejects.toMatchObject({ name: "ServiceUnavailableError" });
      await expect((await instance()).s.createTask({ title: "t", due: "d", priority: "low", assignee: "x" })).rejects.toMatchObject({ name: "ServiceUnavailableError" });
      await expect((await instance()).s.moveDeal("d1", "won")).rejects.toMatchObject({ name: "ServiceUnavailableError" });
      await expect((await instance()).s.queueAgentAction("b2c", "e1")).rejects.toMatchObject({ name: "ServiceUnavailableError" });
      expect(jars.state.sets.filter((c) => c.name === OPS)).toEqual([]); // nothing signed, nothing stored
      expect(jars.jar("A").get(OPS)).toBeUndefined();
      expect((await (await instance()).s.getApprovals()).filter((a) => a.status === "pending")).toHaveLength(pending.length);
    });
  }

  it("production without the secret: the API answers 503 with a plain message and sets no demo cookie", async () => {
    prod("");
    vi.resetModules();
    const { POST } = await import("@/app/api/approvals/[id]/[action]/route");
    const res = await POST(new Request("https://demo.example/api/approvals/a1/approve", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), { params: Promise.resolve({ id: "a1", action: "approve" }) });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toMatch(/not configured/);
    expect(res.headers.get("set-cookie") ?? "").not.toContain(OPS);
    expect(jars.jar("A").get(OPS)).toBeUndefined();
  });

  it("a cookie signed while a secret was set is not trusted once the secret is gone", async () => {
    prod("z".repeat(40));
    const id = (await (await instance()).s.getApprovals()).find((a) => a.status === "pending")!.id;
    await (await instance()).s.decideApproval(id, "approve", "x");
    expect(jars.jar("A").get(OPS)).toBeDefined();
    prod("");
    expect((await (await instance()).s.getApprovals()).find((a) => a.id === id)!.status).toBe("pending");
  });

  it("Reset demo still works without the secret (clearing cookies needs no key)", async () => {
    prod("");
    jars.jar("A").set(OPS, "leftover");
    expect(await (await instance()).store.resetDemo()).toBe(true);
    expect(jars.jar("A").get(OPS)).toBeUndefined();
  });

  it("the source has no weaker fallback: no deployment id, no built-in key, no service-role key", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("src/lib/demo-cookie.ts", "utf8");
    expect(src).not.toMatch(/VERCEL_|SERVICE_ROLE|built-in|deployment-id/);
    expect(src).toMatch(/NODE_ENV !== "production"/);
  });
});
