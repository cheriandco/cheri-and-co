/** The live-only panels cannot be opened in the browser without signing in to a real organisation, so their first render is checked here. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));
vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: unknown }) => createElement("a", { href }, children as never) }));
import { InstagramSimulator } from "@/components/instagram-simulator";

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
