// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { FirstAgentOptions } from "@/lib/agents/agent-navigation";
import { FirstAgent } from "./first-agent";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const unavailable: FirstAgentOptions = { canBrowseCatalog: false, canBuild: false, canConnect: false };

it.each([
  [{ canBrowseCatalog: true, canBuild: true, canConnect: true }, ["/app/catalog", "/agents?add=1&preset=starter", "/agents?add=1&kind=custom"]],
  [{ ...unavailable, canBuild: true, canConnect: true }, ["/agents?add=1&preset=starter", "/agents?add=1&kind=custom"]],
  [{ ...unavailable, canConnect: true }, ["/agents?add=1&kind=custom"]],
] as const)("orders available setup links for %o", async (options, hrefs) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(options)));
  render(<FirstAgent />);
  const links = await screen.findAllByRole("link");
  expect(links.map((link) => link.getAttribute("href"))).toEqual(hrefs);
});

it("directs someone without setup options to a workspace admin", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(unavailable)));
  render(<FirstAgent />);
  expect(await screen.findByText("Ask a workspace admin to add an agent.")).toBeTruthy();
  expect(screen.queryAllByRole("link")).toHaveLength(0);
});

it("can retry an unsuccessful availability check", async () => {
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockResolvedValueOnce(Response.json({ ...unavailable, canBuild: true })));
  render(<FirstAgent />);
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  expect(await screen.findByRole("link", { name: "Create a starter agent" })).toBeTruthy();
});
