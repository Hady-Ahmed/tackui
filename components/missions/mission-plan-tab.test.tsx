// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { PublicMissionDetail } from "@/lib/missions/public";
import type { MissionStatus } from "@/lib/missions/types";
import { MissionPlanTab } from "./mission-plan-tab";

function missionDetail(
  overrides: Partial<PublicMissionDetail> = {},
): PublicMissionDetail {
  return {
    id: "m1",
    model: { provider: "openai", id: "gpt-4o" }, tools: [], ownerAlerts: false,
    threadId: "t1",
    title: "Mission: five drafts",
    goal: "Create five drafts.",
    successCriteria: null,
    constraints: null,
    status: "completed",
    pausedReason: null,
    maxCycles: 100,
    cyclesUsed: 1,
    consecutiveFailures: 0,
    stallCount: 0,
    nextWakeAt: new Date().toISOString(),
    wakeReason: "wake",
    quietHours: null,
    minWakeMinutes: 5,
    cycleTimeoutMinutes: 60,
    emailNotifications: false,
    needsAttention: false,
    currentActivity: null,
    currentActivityAt: null,
    lastActivityAt: null,
    lastReportAt: null,
    plan: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    leaseHeartbeatAt: null,
    dossier: {
      state: {},
      decisions: [],
      artifacts: [],
      draftIds: [],
      recentMessages: [],
    },
    ...overrides,
  };
}

function renderStatus(status: MissionStatus) {
  render(<MissionPlanTab mission={missionDetail({ status })} />);
}

afterEach(() => {
  cleanup();
});

describe("MissionPlanTab empty states", () => {
  it("does not promise a future plan on a completed mission", () => {
    renderStatus("completed");
    expect(
      screen.getByText("This mission finished without recording a plan."),
    ).toBeTruthy();
    expect(screen.queryByText(/first cycle/)).toBeNull();
  });

  it("explains failed and stopped missions without promising a plan", () => {
    renderStatus("failed");
    expect(
      screen.getByText("This mission failed before recording a plan."),
    ).toBeTruthy();
    cleanup();
    renderStatus("cancelled");
    expect(
      screen.getByText("This mission was stopped before recording a plan."),
    ).toBeTruthy();
  });

  it("renders plan steps with human-readable status labels", () => {
    render(
      <MissionPlanTab
        mission={missionDetail({
          plan: [
            { step: "Research shop", status: "done" },
            { step: "Create drafts", status: "doing" },
            { step: "Upload photos", status: "blocked" },
            { step: "Publish", status: "todo" },
          ],
        })}
      />,
    );
    expect(screen.getByText("Done")).toBeTruthy();
    expect(screen.getByText("In progress")).toBeTruthy();
    expect(screen.getByText("Blocked")).toBeTruthy();
    expect(screen.getByText("To do")).toBeTruthy();
    expect(screen.getByText("1 of 4 done")).toBeTruthy();
    expect(
      screen.getByRole("progressbar", { name: "Plan progress" }).getAttribute(
        "aria-valuenow",
      ),
    ).toBe("25");
    expect(screen.queryByText("doing")).toBeNull();
  });

  it("tells an active mission when the plan appears", () => {
    renderStatus("running");
    expect(
      screen.getByText(
        "The agent hasn't written a plan yet. It appears here after its first cycle.",
      ),
    ).toBeTruthy();
  });
});

it("shows the ready prerequisite first, deadlines, rationale and progress excluding cancellations", () => {
  render(<MissionPlanTab mission={missionDetail({
    status: "waiting",
    plan: [
      { id: 1, step: "Publish", priority: "high", status: "todo", depends_on: [3], due_at: "2020-01-01T09:00:00Z" },
      { id: 2, step: "Read reviews", priority: "medium", status: "doing" },
      { id: 3, step: "Prepare images", priority: "low", status: "todo" },
      { id: 4, step: "Order stock", priority: "high", status: "cancelled", note: "Sold out" },
      { id: 5, step: "Research", priority: "medium", status: "done" },
    ],
  })} />);
  const first = screen.getAllByRole("listitem")[0].textContent;
  expect(first).toContain("Up next");
  expect(first).toContain("Prepare images");
  expect(first).toContain("Unlocks #1");
  expect(screen.getByText("Waiting on #3")).toBeTruthy();
  expect(screen.getByText(/Overdue/)).toBeTruthy();
  expect(screen.getByText("Sold out")).toBeTruthy();
  expect(screen.getByText("2 ready ·")).toBeTruthy();
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("25");
});
