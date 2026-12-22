import { describe, expect, it } from "vitest";
import type { PublicMission } from "@/lib/missions/public";
import {
  formatNextWake,
  formatRelativeTime,
  missionActivity,
  missionInitial,
  missionMessageLabel,
  missionNeedsYou,
  missionStatusLabel,
  missionSubtitle,
  nextWakeLabel,
  pausedBannerText,
  pausedReasonLabel,
  shouldOfferBudgetTopUp,
  sortMissions,
} from "./mission-display";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");

function mission(overrides: Partial<PublicMission> = {}): PublicMission {
  return {
    id: "m1",
    model: { provider: "openai", id: "gpt-4o" }, tools: [], ownerAlerts: false,
    threadId: "t1",
    title: "Mission: five drafts",
    goal: "Create five drafts.",
    successCriteria: null,
    constraints: null,
    status: "queued",
    pausedReason: null,
    maxCycles: 100,
    cyclesUsed: 3,
    consecutiveFailures: 0,
    stallCount: 0,
    nextWakeAt: new Date(NOW + 5 * 60_000).toISOString(),
    wakeReason: "wake",
    quietHours: null,
    minWakeMinutes: 5,
    cycleTimeoutMinutes: 60,
    emailNotifications: false,
    needsAttention: false,
    currentActivity: null,
    currentActivityAt: null,
    lastActivityAt: new Date(NOW - 60_000).toISOString(),
    lastReportAt: null,
    plan: [],
    createdAt: new Date(NOW - 3_600_000).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    ...overrides,
  };
}

describe("mission display helpers", () => {
  it("sorts needs-attention first, then the plan's status order", () => {
    const missions = [
      mission({ id: "cancelled", status: "cancelled" }),
      mission({ id: "completed", status: "completed" }),
      mission({ id: "paused", status: "paused" }),
      mission({ id: "queued", status: "queued" }),
      mission({ id: "running", status: "running" }),
      mission({
        id: "blocked",
        status: "blocked",
        needsAttention: true,
        updatedAt: new Date(NOW - 10_000).toISOString(),
      }),
    ];
    expect(sortMissions(missions).map((item) => item.id)).toEqual([
      "blocked",
      "running",
      "queued",
      "paused",
      "completed",
      "cancelled",
    ]);
  });

  it("treats a blocked mission as needing the user even after seen clears attention", () => {
    expect(
      missionNeedsYou(
        mission({ status: "blocked", needsAttention: false }),
      ),
    ).toBe(true);
    expect(
      missionNeedsYou(
        mission({ status: "completed", needsAttention: true }),
      ),
    ).toBe(true);
    expect(
      missionNeedsYou(
        mission({ status: "running", needsAttention: false }),
      ),
    ).toBe(false);
  });

  it("breaks ties by most recently updated", () => {
    const older = mission({
      id: "older",
      status: "running",
      updatedAt: new Date(NOW - 60_000).toISOString(),
    });
    const newer = mission({
      id: "newer",
      status: "running",
      updatedAt: new Date(NOW - 1_000).toISOString(),
    });
    expect(sortMissions([older, newer]).map((item) => item.id)).toEqual([
      "newer",
      "older",
    ]);
  });

  it("uses live activity for a running row and a wake label for queued", () => {
    expect(
      missionSubtitle(
        mission({ status: "running", currentActivity: "Using Etsy…" }),
        NOW,
      ),
    ).toBe("Using Etsy…");
    expect(missionSubtitle(mission({ status: "queued" }), NOW)).toBe("in 5 mins");
    expect(
      missionSubtitle(
        mission({ status: "queued", nextWakeAt: new Date(NOW - 1).toISOString() }),
        NOW,
      ),
    ).toBe("Waiting for a slot");
    expect(
      missionSubtitle(
        mission({ status: "failed", needsAttention: true }),
        NOW,
      ),
    ).toBe("Failed — retry");
    expect(
      missionSubtitle(
        mission({ status: "completed", needsAttention: true }),
        NOW,
      ),
    ).toBe("Completed — review");
    expect(
      missionSubtitle(mission({ status: "completed" }), NOW),
    ).toBe("Completed");
  });

  it("describes pause reasons without exposing worker-only detail", () => {
    expect(pausedReasonLabel("budget")).toBe("Paused — cycle budget reached");
    expect(pausedReasonLabel("user")).toBe("Paused by you");
    expect(pausedReasonLabel(null)).toBe("Paused");
    expect(pausedBannerText("budget")).toContain("Top up the budget");
    expect(pausedBannerText("user")).toContain("Resume when");
    expect(pausedBannerText("failures")).toContain("Review the chat");
    expect(pausedBannerText("error")).toContain("Resume to retry");
  });

  it("offers a top-up only when the budget is close or exhausted", () => {
    expect(
      shouldOfferBudgetTopUp(mission({ maxCycles: 100, cyclesUsed: 85 })),
    ).toBe(false);
    expect(
      shouldOfferBudgetTopUp(mission({ maxCycles: 100, cyclesUsed: 92 })),
    ).toBe(true);
    expect(
      shouldOfferBudgetTopUp(
        mission({ status: "paused", pausedReason: "budget", cyclesUsed: 100 }),
      ),
    ).toBe(true);
    // A terminal mission at zero budget can still be topped up so Reopen or
    // Retry has cycles to run.
    expect(
      shouldOfferBudgetTopUp(mission({ status: "completed", cyclesUsed: 100 })),
    ).toBe(true);
    expect(
      shouldOfferBudgetTopUp(
        mission({ status: "completed", maxCycles: 2_000, cyclesUsed: 2_000 }),
      ),
    ).toBe(false);
    expect(
      shouldOfferBudgetTopUp(
        mission({
          status: "paused",
          pausedReason: "budget",
          maxCycles: 2_000,
          cyclesUsed: 2_000,
        }),
      ),
    ).toBe(false);
    expect(
      shouldOfferBudgetTopUp(mission({ maxCycles: 20, cyclesUsed: 18 })),
    ).toBe(true);
    // A budget pause with cycles left (e.g. a top-up that lost the resume
    // race) is not "close": the header offers Resume, not a top-up.
    expect(
      shouldOfferBudgetTopUp(
        mission({
          status: "paused",
          pausedReason: "budget",
          maxCycles: 100,
          cyclesUsed: 40,
        }),
      ),
    ).toBe(false);
    expect(pausedBannerText("budget", true)).toContain("lifetime cap");
    expect(pausedBannerText("user", true)).toContain("lifetime cap");
    // The lifetime flag means exhausted: a capped mission with headroom is a
    // normal pause and keeps the reason-specific copy.
    expect(pausedBannerText("user", false, true)).toContain("Paused by you");
    expect(pausedBannerText("budget", false, true)).toContain("headroom");
    expect(pausedBannerText("budget", false, false)).toContain("Top up");
  });

  it("formats relative times and wakes", () => {
    expect(formatRelativeTime(null, NOW)).toBe("—");
    expect(formatRelativeTime(new Date(NOW - 20_000).toISOString(), NOW)).toBe(
      "just now",
    );
    expect(formatRelativeTime(new Date(NOW - 5 * 60_000).toISOString(), NOW)).toBe(
      "5 mins ago",
    );
    expect(formatRelativeTime(new Date(NOW - 2 * 3_600_000).toISOString(), NOW)).toBe(
      "2 hours ago",
    );
    expect(nextWakeLabel(new Date(NOW + 5 * 60_000).toISOString(), NOW)).toBe(
      "in 5 mins",
    );
    expect(nextWakeLabel(new Date(NOW - 1).toISOString(), NOW)).toBe(
      "Waiting for a slot",
    );
    expect(
      formatNextWake(mission({ status: "completed" }), NOW),
    ).toBe("—");
    expect(formatNextWake(mission({ status: "paused" }), NOW)).toBe("—");
    expect(formatNextWake(mission({ status: "blocked" }), NOW)).toBe("—");
  });

  it("derives collapsed tile initials from the mission body", () => {
    expect(missionInitial("Mission: five drafts")).toBe("F");
    expect(missionInitial("mission:  audit Etsy shops")).toBe("A");
    expect(missionInitial("Create five drafts")).toBe("C");
    expect(missionInitial("Mission:   ")).toBe("M");
    expect(missionInitial("")).toBe("M");
  });

  it("maps statuses and message kinds to product copy", () => {
    expect(missionStatusLabel("blocked")).toBe("Needs you");
    expect(missionStatusLabel("cancelled")).toBe("Stopped");
    expect(missionMessageLabel("steer")).toBe("You");
    expect(missionMessageLabel("summary")).toBe("Cycle summary");
    expect(missionMessageLabel("message")).toBeNull();
    expect(missionActivity(mission({ status: "blocked" }), NOW)).toBe(
      "Needs your input to continue",
    );
  });
});
