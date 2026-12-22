import { describe, expect, it } from "vitest";
import type { Mission } from "./types";
import { toPublicMission } from "./public";

function mission(overrides: Partial<Mission> = {}): Mission {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    id: "m1",
    orgId: "o1",
    userId: "u1",
    userName: "Alice",
    userEmail: "alice@example.com",
    userRole: "user",
    model: { provider: "openai", id: "gpt-4o" }, tools: [], ownerAlerts: false,
    threadId: "t1",
    title: "Mission: five drafts",
    goal: "Create five drafts.",
    successCriteria: null,
    constraints: null,
    status: "queued",
    pausedReason: null,
    maxCycles: 100,
    cyclesUsed: 0,
    consecutiveFailures: 0,
    stallCount: 0,
    nextWakeAt: now,
    wakeReason: "create",
    quietHours: null,
    minWakeMinutes: 5,
    cycleTimeoutMinutes: 60,
    emailNotifications: false,
    needsAttention: false,
    currentActivity: null,
    currentActivityAt: null,
    lastActivityAt: null,
    lastCycleStart: null,
    lastReportAt: null,
    lastNotifiedStatus: null,
    lastNotifiedAt: null,
    dossier: {
      state: {},
      decisions: [],
      artifacts: [],
      draftIds: [],
      recentMessages: [],
    },
    plan: [],
    leaseOwner: null,
    leaseExpiresAt: null,
    leaseHeartbeatAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("toPublicMission", () => {
  it("degrades a malformed stored plan to an empty plan", () => {
    const malformed = mission({
      plan: [{ step: 123, status: "nope" }] as unknown as Mission["plan"],
    });
    expect(() => toPublicMission(malformed)).not.toThrow();
    expect(toPublicMission(malformed).plan).toEqual([]);
  });

  it("keeps a valid stored plan", () => {
    const plan = mission({ plan: [{ step: "Draft listings", status: "doing" }] });
    expect(toPublicMission(plan).plan).toEqual([
      { step: "Draft listings", status: "doing" },
    ]);
  });
});
