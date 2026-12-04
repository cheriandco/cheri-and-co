/** The live-only panels cannot be opened in the browser without signing in to a real organisation, so their first render is checked here. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));
vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: unknown }) => createElement("a", { href }, children as never) }));
import { LiveDiscoveryPanel } from "@/components/live-discovery";
import { InstagramSimulator } from "@/components/instagram-simulator";

describe("Discovery panel (first render)", () => {
  const html = renderToStaticMarkup(createElement(LiveDiscoveryPanel, { canWrite: true }));
  it("says plainly that the data is local test data and not live Google", () => {
    expect(html).toMatch(/Local test data · not live Google/);
    expect(html).toMatch(/Live Google Places search is not connected/);
  });
  it("offers the agreed cities, categories and a PIN filter, and a Search button", () => {
    for (const t of ["Bhopal", "Indore", "Jewellery stores", "Imitation jewellery stores", "Cosmetics and beauty supply stores", "Gift shops", "Novelty stores", "Ladies&#x27; accessories stores", "PIN code", "Search"]) expect(html).toContain(t);
  });
  it("starts with a prompt, not an empty or fake result list", () => {
    expect(html).toMatch(/press Search/);
    expect(html).not.toMatch(/TEST ·/);
  });
});

describe("Instagram simulator (first render)", () => {
  const html = renderToStaticMarkup(createElement(InstagramSimulator));
  it("is labelled as a simulation that sends nothing", () => {
    expect(html).toMatch(/Simulation · not connected to Instagram/);
    expect(html).toMatch(/nothing is sent/);
    expect(html).toMatch(/Live sending needs authorised Meta credentials/);
  });
  it("has a labelled handle, message box and a disabled Run button until there is text", () => {
    expect(html).toMatch(/aria-label="Instagram handle"/);
    expect(html).toMatch(/aria-label="Customer message"/);
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Run simulation/);
  });
});
