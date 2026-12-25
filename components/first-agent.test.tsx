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
  [
    { canBrowseCatalog: true, canBuild: true, canConnect: true },
    ["/agents?add=1&preset=starter", "/app/catalog", "/agents?add=1&kind=custom"],
    "Start with a preset, then choose a model for your first chat.",
  ],
  [
    { ...unavailable, canBuild: true, canConnect: true },
    ["/agents?add=1&preset=starter", "/agents?add=1&kind=custom"],
    "Start with a preset, then choose a model for your first chat.",
  ],
  [
    { ...unavailable, canBrowseCatalog: true, canConnect: true },
    ["/app/catalog", "/agents?add=1&kind=custom"],
    "Choose an agent that’s available to install in this workspace.",
  ],
  [
    { ...unavailable, canConnect: true },
    ["/agents?add=1&kind=custom"],
    "Enter the URL of an AG-UI agent your workspace can reach.",
  ],
] as const)("orders available setup links for %o", async (options, hrefs, detail) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(options)));
  render(<FirstAgent />);
  const links = await screen.findAllByRole("link");
  expect(links.map((link) => link.getAttribute("href"))).toEqual(hrefs);
  expect(screen.getByText(detail)).toBeTruthy();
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
