// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCurrentUser } from "@/lib/auth/context";
import { appsEnabled, listApps } from "@/lib/integrations/composio/client";
import PublicAppsPage from "./page";

const config = vi.hoisted(() => ({ saas: true }));

vi.mock("@/lib/config/saas", () => ({ get SAAS_MODE() { return config.saas; } }));
vi.mock("@/lib/auth/context", () => ({ getCurrentUser: vi.fn() }));
vi.mock("@/lib/integrations/composio/client", () => ({ appsEnabled: vi.fn(), listApps: vi.fn() }));
vi.mock("@/components/marketing-layout", () => ({
  MarketingLayout: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
vi.mock("next/navigation", () => ({
  redirect: (href: string) => { throw new Error(href); },
}));

beforeEach(() => {
  vi.resetAllMocks();
  config.saas = true;
  vi.mocked(getCurrentUser).mockResolvedValue(null);
  vi.mocked(appsEnabled).mockReturnValue(true);
  vi.mocked(listApps).mockResolvedValue([{ slug: "notion", name: "Notion", description: "Manage documents", actions: 20 }]);
});

afterEach(cleanup);

describe("Public Apps page", () => {
  it("renders catalog metadata and the selected app’s signup link for visitors", async () => {
    render(await PublicAppsPage());

    expect(screen.getByRole("searchbox", { name: "Search apps" })).toBeTruthy();
    expect(screen.getByText("Manage documents")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Connect Notion" }).getAttribute("href"))
      .toBe("/signup?redirect=%2Fapp%2Fapps%3Fapp%3Dnotion");
  });

  it("takes signed-in users to the workspace’s connection manager", async () => {
    vi.mocked(getCurrentUser).mockResolvedValue({ id: "u1", orgId: "o1", role: "user", name: "Ada", email: null });
    await expect(PublicAppsPage()).rejects.toThrow("/app/apps");
    expect(listApps).not.toHaveBeenCalled();
  });

  it("uses the in-app catalog on self-hosted deployments", async () => {
    config.saas = false;
    await expect(PublicAppsPage()).rejects.toThrow("/app/apps");
    expect(getCurrentUser).not.toHaveBeenCalled();
    expect(listApps).not.toHaveBeenCalled();
  });

  it("explains when the catalog is disabled", async () => {
    vi.mocked(appsEnabled).mockReturnValue(false);
    render(await PublicAppsPage());

    expect(screen.getByText("The Apps catalog is currently unavailable.")).toBeTruthy();
    expect(screen.queryByRole("searchbox", { name: "Search apps" })).toBeNull();
    expect(listApps).not.toHaveBeenCalled();
  });

  it("offers a reload when the catalog request fails", async () => {
    vi.mocked(listApps).mockRejectedValue(new Error("private upstream error"));
    render(await PublicAppsPage());

    expect(screen.getByRole("alert").textContent).toContain("Couldn’t load apps.");
    expect(screen.getByRole("link", { name: "Try again" }).getAttribute("href")).toBe("/apps");
    expect(screen.queryByText("private upstream error")).toBeNull();
  });
});
