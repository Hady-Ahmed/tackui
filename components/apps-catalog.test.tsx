// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppsCatalog } from "./apps-catalog";

const apps = [
  { slug: "github", name: "GitHub", description: "Create and update issues", actions: 30, status: "available" },
  { slug: "notion", name: "Notion", description: "Manage shared pages", actions: 30, status: "reconnect" },
  { slug: "googledrive", name: "Google Drive", description: "Share documents", actions: 15, status: "connected",
    logoUrl: "https://logos.composio.dev/api/googledrive" },
];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Apps catalog", () => {
  it("lets guests search and takes Connect through signup with the selected app", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(<AppsCatalog publicCatalog={{ enabled: true, apps }} />);

    expect(screen.queryByRole("region", { name: "Your apps" })).toBeNull();
    expect(screen.queryByRole("button", { name: /manage/i })).toBeNull();
    expect(screen.getByRole("link", { name: "Connect Google Drive" }).getAttribute("href"))
      .toBe("/signup?redirect=%2Fapp%2Fapps%3Fapp%3Dgoogledrive");
    fireEvent.change(screen.getByRole("searchbox", { name: "Search apps" }), { target: { value: "issues" } });
    expect(screen.queryByRole("heading", { name: "Google Drive" })).toBeNull();
    expect(screen.getByRole("link", { name: "Connect GitHub" }).getAttribute("href"))
      .toBe("/signup?redirect=%2Fapp%2Fapps%3Fapp%3Dgithub");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("opens the precise app after auth and restores the catalog when the search is cleared", async () => {
    const related = { ...apps[0], slug: "github-mcp", name: "GitHub MCP" };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ enabled: true, apps: [related, ...apps] })));
    render(<AppsCatalog app="github" fromAccount={false} returnTo="/app/apps" />);

    expect((await screen.findByRole("link", { name: "Connect GitHub" })).getAttribute("href"))
      .toBe("/api/apps/github/authorize?return_to=%2Fapp%2Fapps");
    expect(screen.queryByRole("link", { name: "Connect GitHub MCP" })).toBeNull();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search apps" }), { target: { value: "" } });
    expect(screen.getByRole("link", { name: "Connect GitHub MCP" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Manage Google Drive" })).toBeTruthy();
  });

  it("puts active and expired connections before apps to explore and falls back when a logo fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ enabled: true, apps })));
    render(<AppsCatalog fromAccount={false} returnTo="/app/apps" />);
    const saved = await screen.findByRole("region", { name: "Your apps" });
    const explore = screen.getByRole("region", { name: "Explore apps" });
    expect(screen.getAllByRole("region")).toEqual([saved, explore]);
    expect(within(saved).getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent))
      .toEqual(["Google Drive", "Notion"]);
    expect(within(explore).getByRole("link", { name: "Connect GitHub" })).toBeTruthy();
    expect(within(saved).getByRole("link", { name: "Reconnect Notion" })).toBeTruthy();
    expect(within(saved).getByText("N")).toBeTruthy();
    const logo = saved.querySelector("img")!;
    expect(logo.getAttribute("src")).toBe(apps[2].logoUrl);
    expect(logo.getAttribute("alt")).toBe("");
    fireEvent.error(logo);
    expect(saved.querySelector("img")).toBeNull();
    expect(within(saved).getByText("G")).toBeTruthy();
  });

  it("disconnects through Manage and moves the app back to Explore", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ enabled: true, apps }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    render(<AppsCatalog fromAccount={false} returnTo="/app/apps" />);
    const manage = await screen.findByRole("button", { name: "Manage Google Drive" });
    expect(screen.queryByRole("menuitem", { name: "Disconnect Google Drive" })).toBeNull();
    fireEvent.click(manage);
    fireEvent.click(screen.getByRole("menuitem", { name: "Disconnect Google Drive" }));
    expect(await screen.findByRole("link", { name: "Connect Google Drive" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Google Drive disconnected.");
    expect(fetchMock).toHaveBeenLastCalledWith("/api/apps/googledrive", { method: "DELETE" });
    expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Search apps" }));
  });

  it("searches descriptions and sends the current conversation to sign-in", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ enabled: true, apps })));
    render(<AppsCatalog fromAccount={false} returnTo="/app?agent=one&thread=two" />);
    await screen.findByText("Google Drive");
    fireEvent.change(screen.getByRole("searchbox", { name: "Search apps" }), { target: { value: "issues" } });
    expect(screen.queryByText("Google Drive")).toBeNull();
    expect(screen.getByRole("link", { name: "Connect GitHub" }).getAttribute("href"))
      .toBe("/api/apps/github/authorize?return_to=%2Fapp%3Fagent%3Done%26thread%3Dtwo");
  });

});
