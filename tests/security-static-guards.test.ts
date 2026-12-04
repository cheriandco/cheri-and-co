/** Static guards over the whole source tree: every API route is permission-checked, nothing in the app can send a customer message by itself,
 *  secrets are not hard-coded, and the outreach draft never states a price or promise. */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { whatsappDraftFor, whatsappLink } from "@/lib/whatsapp-link";

const root = process.cwd();
const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => { const p = join(dir, n); return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(n) ? [p] : []; });
const src = walk(join(root, "src"));
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const rel = (f: string) => relative(root, f).split(sep).join("/");

const routes = src.filter((x) => rel(x).includes("/api/") && rel(x).endsWith("/route.ts"));

describe("API routes", () => {
  it("every route file checks permission (deny) or is explicitly public", () => {
    const PUBLIC = new Set<string>(); // none today: add a path here only with a written reason
    for (const f of routes) {
      if (PUBLIC.has(rel(f))) continue;
      expect(readFileSync(f, "utf8"), rel(f)).toMatch(/\bdeny(All)?\(/);
    }
  });
  it("every state-changing route passes the request to deny() so the same-origin check runs", () => {
    for (const f of routes) {
      const t = readFileSync(f, "utf8");
      if (!/export async function (POST|PATCH|PUT|DELETE)/.test(t)) continue;
      const bodies = [...t.matchAll(/export async function (POST|PATCH|PUT|DELETE)[\s\S]*?\n\}/g)].map((m) => m[0]);
      for (const b of bodies) expect(b, `${rel(f)} ${b.slice(0, 40)}`).toMatch(/deny(All)?\([^;]*\breq\b/);
    }
  });
});

describe("no automatic customer messaging", () => {
  it("the app contains no sender for WhatsApp, Instagram, SMS or email (only click-to-WhatsApp links and the simulated sender)", () => {
    for (const f of src) {
      const c = strip(readFileSync(f, "utf8"));
      expect(c, rel(f)).not.toMatch(/graph\.facebook\.com|api\.whatsapp|twilio|nodemailer|sendgrid|api\.resend|smtp\./i);
    }
  });
  it("the Instagram sender only simulates", () => {
    const c = readFileSync(join(root, "src/lib/b2c-auto/sender.ts"), "utf8");
    expect(c).toMatch(/simulated: true/);
    expect(strip(c)).not.toMatch(/\bfetch\s*\(/);
  });
});

describe("service-role client", () => {
  it("only the server-side auto-reply recorder imports it, and never a component or a route", () => {
    const users = src.filter((f) => /supabase\/admin"/.test(readFileSync(f, "utf8")) && !rel(f).endsWith("lib/supabase/admin.ts")).map(rel);
    expect(users).toEqual(["src/services/b2c-live.ts"]);
  });
});

describe("secrets", () => {
  it("no key-shaped literal is hard-coded in the source", () => {
    for (const f of src) expect(readFileSync(f, "utf8"), rel(f)).not.toMatch(/sk-ant-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{30,}\.[A-Za-z0-9_-]{20,}\.|service_role_key\s*[:=]\s*["'][^"']{20,}/);
  });
});

describe("outreach drafts", () => {
  const draft = whatsappDraftFor({ business: "Nira Imitation Jewellery", contact: "Meera Shah" });
  it("never states a price, discount, margin, stock promise or terms", () => {
    expect(draft).not.toMatch(/₹|rs\.?\s*\d|\binr\b|\d+\s*%|discount|offer|wholesale price|margin|free shipping|guarantee|in stock|minimum order|moq/i);
  });
  it("only becomes a link the person opens; there is no send", () => {
    const link = whatsappLink("9000000001", draft)!;
    expect(link.startsWith("https://wa.me/919000000001?text=")).toBe(true);
    expect(whatsappLink("not recorded", draft)).toBeNull();
  });
  it("a missing contact name falls back to a neutral greeting", () => {
    expect(whatsappDraftFor({ business: "X", contact: "Not recorded" })).toMatch(/^Hi there,/);
  });
});

describe("the empty allowedClaims exception stays non-authorising", () => {
  it("no live code path or database decision function reads meta.allowedClaims", () => {
    const live = strip(readFileSync(join(root, "src/services/live.ts"), "utf8"));
    expect(live).not.toMatch(/\.allowedClaims|\["allowedClaims"\]/);
    const sql = readFileSync(join(root, "supabase/migrations/20261104000000_security_hardening.sql"), "utf8");
    const decide = sql.slice(sql.indexOf("function public.decide_approval"), sql.indexOf("$$;", sql.indexOf("function public.decide_approval") + 10));
    expect(decide.length).toBeGreaterThan(200);
    expect(decide).not.toMatch(/allowedClaims/);
    // the app-level approval decision passes an empty approved-claims list
    expect(readFileSync(join(root, "src/services/live.ts"), "utf8")).toMatch(/findProhibitedClaims\([^)]*,\s*\[\]\)/);
  });
  it("the database guard refuses every non-empty allowedClaims value", () => {
    const sql = readFileSync(join(root, "supabase/migrations/20261104000000_security_hardening.sql"), "utf8");
    expect(sql).toMatch(/new\.meta -> 'allowedClaims' is distinct from '\[\]'::jsonb/);
  });
});
