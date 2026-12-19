// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { PublicAgent } from "@/lib/agents/agents.config";
import type { PublicMission } from "@/lib/missions/public";
import { MissionList } from "./mission-list";

function mission(overrides: Partial<PublicMission> = {}): PublicMission {
  return {
    id: "m1",
    agentId: "a1",
    threadId: "t1",
    title: "Mission: five drafts",
    goal: "Create five drafts.",
    successCriteria: null,
    constraints: null,
    status: "queued",
    pausedReason: null,
    approvalMode: "auto",
    maxCycles: 100,
    cyclesUsed: 3,
    consecutiveFailures: 0,
    stallCount: 0,
    nextWakeAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    wakeReason: "wake",
    quietHours: null,
    minWakeMinutes: 5,
    cycleTimeoutMinutes: 60,
    emailNotifications: false,
    needsAttention: false,
    currentActivity: null,
    currentActivityAt: null,
    lastActivityAt: new Date().toISOString(),
    lastReportAt: null,
    plan: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

const agent: PublicAgent = {
  id: "a1",
  name: "Etsy Builder",
  description: "",
  orgId: "o1",
  authMode: "none",
  hasJwtSecret: false,
  jwtSecretStatus: "none",
  origin: "builder",
};

function renderList(
  overrides: Partial<Parameters<typeof MissionList>[0]> = {},
) {
  return render(
    <MissionList
      missions={[mission()]}
      agents={[agent]}
      activeMissionId={null}
      onSelectMission={() => {}}
      onNewMission={() => {}}
      {...overrides}
    />,
  );
}

afterEach(cleanup);

describe("MissionList", () => {
  it("renders needs-attention missions first with agent, subtitle, and budget", () => {
    renderList({
      missions: [
        mission({ id: "running", title: "Mission: running", status: "running" }),
        mission({
          id: "attention",
          title: "Mission: blocked",
          status: "blocked",
          needsAttention: true,
          cyclesUsed: 7,
        }),
        mission({ id: "paused", title: "Mission: paused", status: "paused" }),
      ],
    });

    const rows = screen.getAllByRole("button", { name: /Mission:/ });
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("Mission: blocked"),
      expect.stringContaining("Mission: running"),
      expect.stringContaining("Mission: paused"),
    ]);
    const blocked = rows[0]!;
    expect(blocked.textContent).toContain("Etsy Builder");
    expect(blocked.textContent).toContain("Needs you");
    expect(blocked.textContent).toContain("7/100");
  });

  it("keeps the needs-you indicator on an open blocked mission after seen clears attention", () => {
    renderList({
      missions: [
        mission({
          id: "blocked-open",
          title: "Mission: blocked and open",
          status: "blocked",
          needsAttention: false,
        }),
      ],
      activeMissionId: "blocked-open",
    });

    expect(
      screen.getByLabelText("1 mission needs attention"),
    ).toBeTruthy();
    const row = screen.getByRole("button", {
      name: /Mission: blocked and open/,
    });
    expect(row.className).toContain("amber");
    expect(row.textContent).toContain("Needs you");
  });

  it("calls onSelectMission and onNewMission", () => {
    const onSelectMission = vi.fn();
    const onNewMission = vi.fn();
    renderList({ onSelectMission, onNewMission });

    fireEvent.click(screen.getByRole("button", { name: /Mission: five drafts/ }));
    expect(onSelectMission).toHaveBeenCalledWith("m1");

    fireEvent.click(screen.getByRole("button", { name: "New mission" }));
    expect(onNewMission).toHaveBeenCalledTimes(1);
  });

  it("shows the empty state with a start link", () => {
    const onNewMission = vi.fn();
    renderList({ missions: [], onNewMission });
    expect(screen.getByText(/No missions yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Start one" }));
    expect(onNewMission).toHaveBeenCalled();
  });

  it("caps finished missions behind a show-older toggle while keeping active rows", () => {
    const past = Array.from({ length: 7 }, (_, index) =>
      mission({
        id: `done-${index}`,
        title: `Mission: finished ${index}`,
        status: "completed",
        updatedAt: new Date(Date.now() - index * 60_000).toISOString(),
      }),
    );
    renderList({
      missions: [
        ...past,
        mission({ id: "live", title: "Mission: live", status: "running" }),
        mission({
          id: "attention",
          title: "Mission: review me",
          status: "completed",
          needsAttention: true,
        }),
      ],
    });

    expect(screen.getByText("Mission: live")).toBeTruthy();
    expect(screen.getByText("Mission: review me")).toBeTruthy();
    expect(screen.getByText("Mission: finished 0")).toBeTruthy();
    expect(screen.getByText("Mission: finished 4")).toBeTruthy();
    expect(screen.queryByText("Mission: finished 5")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Show 2 older missions" }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Show 2 older missions" }));
    expect(screen.getByText("Mission: finished 6")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(screen.queryByText("Mission: finished 6")).toBeNull();
  });

  it("keeps the selected past mission visible even when capped", () => {
    const past = Array.from({ length: 7 }, (_, index) =>
      mission({
        id: `done-${index}`,
        title: `Mission: finished ${index}`,
        status: "completed",
        updatedAt: new Date(Date.now() - index * 60_000).toISOString(),
      }),
    );
    renderList({ missions: past, activeMissionId: "done-6" });
    expect(screen.getByText("Mission: finished 6")).toBeTruthy();
    expect(screen.queryByText("Mission: finished 5")).toBeNull();
  });

  it("renders the collapsed rail as mission tiles with a new-mission button", () => {
    const onSelectMission = vi.fn();
    renderList({ collapsed: true, onSelectMission, missions: [mission()] });

    const tile = screen.getByRole("button", {
      name: /Open mission Mission: five drafts/,
    });
    expect(tile.textContent).toContain("F");
    fireEvent.click(tile);
    expect(onSelectMission).toHaveBeenCalledWith("m1");
    expect(
      screen.getByRole("button", { name: "New mission" }),
    ).toBeTruthy();
    expect(screen.getByRole("img", { name: "Queued" })).toBeTruthy();
  });
});
