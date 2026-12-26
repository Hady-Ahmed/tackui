// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { refreshBilling } from "@/lib/billing/use-billing";
import { refreshOrgs, type OrgMembership, type OrgsState } from "@/lib/billing/use-orgs";
import { UpgradedBanner } from "./upgraded-banner";

vi.mock("@/lib/billing/use-orgs", () => ({ refreshOrgs: vi.fn() }));
vi.mock("@/lib/billing/use-billing", () => ({ refreshBilling: vi.fn() }));

const TEAM_LINE = "You're on Team — invites are open.";

function setUrl(search: string) {
  window.history.replaceState({}, "", `/app${search}`);
}

function workspace(id: string, plan: OrgMembership["plan"]): OrgMembership {
  return { id, name: id, slug: id, role: "owner", plan, seats: plan === "team" ? 2 : null, memberCount: 1 };
}

function workspaces(...orgs: OrgMembership[]): OrgsState {
  return { orgs, activeOrgId: "Personal", canCreateOrg: true, seats: null, memberCount: 1 };
}

describe("UpgradedBanner", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(refreshOrgs).mockReset().mockResolvedValue(workspaces(workspace("Personal", "free")));
    vi.mocked(refreshBilling).mockReset();
  });

  afterEach(() => {
    cleanup();
    setUrl("");
    vi.useRealTimers();
  });

  it("waits for the workspace's effective plan and refreshes active billing once confirmed", async () => {
    setUrl("?upgraded=team&workspace=Personal");
    vi.mocked(refreshOrgs)
      .mockResolvedValueOnce(workspaces(workspace("Personal", "free")))
      .mockResolvedValueOnce(workspaces(workspace("Personal", "team")));
    render(<UpgradedBanner />);
    expect(screen.getByRole("status").textContent).toBe("Activating Team…");
    expect(screen.queryByText(TEAM_LINE)).toBeNull();

    await act(() => vi.advanceTimersByTimeAsync(2_000));

    expect(screen.getByRole("status").textContent).toBe(TEAM_LINE);
    expect(refreshBilling).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(refreshOrgs).toHaveBeenCalledTimes(2);
  });

  it("waits for the checkout workspace even when a different active workspace has Team", async () => {
    setUrl("?upgraded=team&workspace=Shared");
    vi.mocked(refreshOrgs)
      .mockResolvedValueOnce(workspaces(workspace("Personal", "team"), workspace("Shared", "free")))
      .mockResolvedValueOnce(workspaces(workspace("Personal", "team"), workspace("Shared", "team")));
    render(<UpgradedBanner />);
    expect(screen.getByText("Activating Team…")).toBeTruthy();

    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.getByText("Team is active for Shared.")).toBeTruthy();
    expect(refreshBilling).not.toHaveBeenCalled();
  });

  it("accepts a legacy Pro return with no workspace parameter", async () => {
    setUrl("?upgraded=pro");
    vi.mocked(refreshOrgs).mockResolvedValue(workspaces(workspace("Personal", "pro")));
    render(<UpgradedBanner />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText("You're on Pro.")).toBeTruthy();
  });

  it("stops polling when activation takes too long and lets the user check again", async () => {
    setUrl("?upgraded=team");
    render(<UpgradedBanner />);

    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(screen.getByText("Still waiting for Team to activate")).toBeTruthy();
    const checkCount = vi.mocked(refreshOrgs).mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(refreshOrgs).toHaveBeenCalledTimes(checkCount);

    vi.mocked(refreshOrgs).mockResolvedValue(workspaces(workspace("Personal", "team")));
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText(TEAM_LINE)).toBeTruthy();
  });

  it.each(["", "?upgraded=", "?upgraded=enterprise"])("renders nothing for %s", (search) => {
    setUrl(search);
    render(<UpgradedBanner />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(refreshOrgs).not.toHaveBeenCalled();
  });

  it("dismisses and stops checking without removing other URL state", async () => {
    setUrl("?upgraded=team&workspace=Personal&agent=one#chat");
    render(<UpgradedBanner />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));

    expect(screen.queryByRole("status")).toBeNull();
    expect(window.location.search).toBe("?agent=one");
    expect(window.location.hash).toBe("#chat");
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(refreshOrgs).toHaveBeenCalledTimes(1);
  });
});
