// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppsCatalog } from "./apps-catalog";
import { BuilderAppsPicker } from "./builder/apps-picker";

const apps = [
  { slug: "github", name: "GitHub", description: "Create and update issues", actions: 30, status: "available" },
  { slug: "googledrive", name: "Google Drive", description: "Share documents", actions: 15, status: "connected" },
];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Apps catalog", () => {
  it("searches descriptions and sends the current conversation to sign-in", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ enabled: true, apps })));
    render(<AppsCatalog fromAccount={false} returnTo="/app?agent=one&thread=two" />);
    await screen.findByText("Google Drive");
    fireEvent.change(screen.getByRole("searchbox", { name: "Search apps" }), { target: { value: "issues" } });
    expect(screen.queryByText("Google Drive")).toBeNull();
    expect(screen.getByRole("link", { name: "Connect GitHub" }).getAttribute("href"))
      .toBe("/api/apps/github/authorize?return_to=%2Fapp%3Fagent%3Done%26thread%3Dtwo");
  });

  it("lets authors select a disconnected app for an agent", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ enabled: true, apps })));
    const toggle = vi.fn();
    render(<BuilderAppsPicker selected={[{ slug: "googledrive", name: "Google Drive" }]} toggle={toggle} />);
    const github = await screen.findByRole("checkbox", { name: "GitHub" });
    fireEvent.click(github);
    expect(toggle).toHaveBeenCalledWith("composio:github");
    expect((screen.getByRole("checkbox", { name: "Google Drive" }) as HTMLInputElement).checked).toBe(true);
  });
});
