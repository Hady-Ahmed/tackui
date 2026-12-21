import { describe, it, expect } from "vitest";
import { emptyDossier } from "./dossier";
import { LATE_CYCLE_THRESHOLD_MS, renderCyclePrompt, wakeReasonLabel } from "./prompt";
import type { Mission, MissionMessage, WakeReason } from "./types";

function mission(overrides: Partial<Mission> = {}): Mission {
  const now = new Date("2026-01-02T10:00:00.000Z");
  return {
    id: "mission-1",
    orgId: "org-1",
    userId: "user-1",
    userName: "Alice",
    userEmail: "alice@example.com",
    userRole: "user",
    agentId: "agent-1",
    threadId: "thread-1",
    title: "Mission: five drafts",
    goal: "Create five draft listings.",
    successCriteria: "Five drafts exist.",
    constraints: "Never publish.",
    status: "running",
    pausedReason: null,
    approvalMode: "ask_before_risky",
    maxCycles: 100,
    cyclesUsed: 1,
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
    lastCycleStart: now,
    lastReportAt: null,
    lastNotifiedStatus: null,
    lastNotifiedAt: null,
    dossier: emptyDossier(),
    plan: [{ step: "Draft one listing", status: "doing" }],
    leaseOwner: "worker-a",
    leaseExpiresAt: now,
    leaseHeartbeatAt: now,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function message(content: string): MissionMessage {
  return {
    id: `message-${content}`,
    seq: 1,
    missionId: "mission-1",
    cycleId: "cycle-1",
    role: "user",
    kind: "steer",
    content,
    metadata: {},
    consumedAt: new Date(),
    createdAt: new Date(),
  };
}

describe("renderCyclePrompt", () => {
  it("renders the rules, dossier, trigger, and queued messages", () => {
    const prompt = renderCyclePrompt({
      mission: mission(),
      messages: [message("Use a vintage style.")],
      now: new Date("2026-01-02T10:00:00.000Z"),
      scheduledFor: new Date("2026-01-02T10:00:00.000Z"),
    });

    expect(prompt).toContain(
      'You are running the mission "Mission: five drafts" as a persistent background agent.',
    );
    expect(prompt).toContain("End every cycle by calling `mission_report`.");
    expect(prompt).toContain("Every `mission_report` call MUST include `plan`");
    expect(prompt).toContain("mark completed work done");
    expect(prompt).toContain("The plan replaces the stored plan");
    expect(prompt).toContain("Input blocker contract:");
    expect(prompt).toContain("never `id`");
    expect(prompt).toContain("already attached is not a missing tool");
    expect(prompt).toContain("Approval mode: ask_before_risky.");
    expect(prompt).toContain("the runtime parks it for review");
    expect(prompt).toContain("GOAL\nCreate five draft listings.");
    expect(prompt).toContain("SUCCESS CRITERIA\nFive drafts exist.");
    expect(prompt).toContain("CONSTRAINTS\nNever publish.");
    expect(prompt).toContain("PLAN\n1. [doing] Draft one listing");
    expect(prompt).toContain("TRIGGER\ncreate");
    expect(prompt).toContain("QUEUED USER MESSAGES\n- Use a vintage style.");
    expect(prompt).toContain("NOW: 2026-01-02T10:00:00.000Z");
    expect(prompt).not.toContain("running late");
  });

  it("maps every wake reason to its trigger label", () => {
    const reasons: WakeReason[] = [
      "create",
      "wake",
      "steer",
      "blocker_resolved",
      "approval_resolved",
      "reopen",
      "retry",
    ];
    for (const reason of reasons) {
      const prompt = renderCyclePrompt({
        mission: mission({ wakeReason: reason }),
        messages: [],
        now: new Date("2026-01-02T10:00:00.000Z"),
        scheduledFor: new Date("2026-01-02T10:00:00.000Z"),
      });
      expect(prompt).toContain(`TRIGGER\n${wakeReasonLabel(reason)}`);
    }
    expect(wakeReasonLabel("steer")).toBe("user steer");
  });

  it("adds the interrupted-cycle note", () => {
    const prompt = renderCyclePrompt({
      mission: mission(),
      messages: [],
      previousCycle: { status: "interrupted", uncertain: true },
      now: new Date("2026-01-02T10:00:00.000Z"),
      scheduledFor: new Date("2026-01-02T10:00:00.000Z"),
    });
    expect(prompt).toContain(
      "previous cycle interrupted: verify external state before acting",
    );
  });

  it("calls out lateness past the threshold only", () => {
    const scheduled = new Date("2026-01-02T10:00:00.000Z");
    const justUnder = renderCyclePrompt({
      mission: mission(),
      messages: [],
      now: new Date(scheduled.getTime() + LATE_CYCLE_THRESHOLD_MS),
      scheduledFor: scheduled,
    });
    expect(justUnder).not.toContain("running late");

    const late = renderCyclePrompt({
      mission: mission(),
      messages: [],
      now: new Date(scheduled.getTime() + LATE_CYCLE_THRESHOLD_MS + 1),
      scheduledFor: scheduled,
    });
    expect(late).toContain("running late; re-check external state");
  });

  it("renders an open blocker and never duplicates queued messages", () => {
    const prompt = renderCyclePrompt({
      mission: mission({ dossier: { ...emptyDossier(), notes: "Keep it short." } }),
      messages: [message("Only once.")],
      openBlocker: {
        kind: "input",
        title: "Shop name",
        detail: "What should the shop be called?",
      },
      now: new Date("2026-01-02T10:00:00.000Z"),
      scheduledFor: new Date("2026-01-02T10:00:00.000Z"),
    });
    expect(prompt).toContain("OPEN BLOCKER (input)");
    expect(prompt).toContain("NOTES\nKeep it short.");
    expect(prompt.match(/Only once\./g)).toHaveLength(1);
  });

  it("scrubs exact secret values from the prompt", () => {
    const prompt = renderCyclePrompt({
      mission: mission(),
      messages: [message("My key is sk-live-123456.")],
      now: new Date("2026-01-02T10:00:00.000Z"),
      scheduledFor: new Date("2026-01-02T10:00:00.000Z"),
      redactValues: ["sk-live-123456"],
    });
    expect(prompt).not.toContain("sk-live-123456");
    expect(prompt).toContain("[redacted]");
  });
});

it("delivers every task, prioritizes prerequisites and scrubs notes", () => {
  const plan: Mission["plan"] = Array.from({ length: 50 }, (_, i) => ({
    id: i + 1, step: `Review ${i + 1} ${"x".repeat(150)}`, priority: "medium", status: "todo",
  }));
  plan[0] = { ...plan[0], depends_on: [50], due_at: "2026-01-01T10:00:00Z", note: "Use key-to-redact" };
  const prompt = renderCyclePrompt({
    mission: mission({ plan }), now: new Date("2026-01-02T10:00:00Z"),
    messages: [], redactValues: ["key-to-redact"],
  });
  expect(prompt).toContain("Ready in suggested order: #50 (unlocks #1), #2");
  expect(prompt).toContain("Overdue: #1");
  expect(prompt).not.toContain("key-to-redact");
  expect(prompt).toContain("Use [redacted]");
  expect(prompt.match(/Review 50 /g)).toHaveLength(1);
  expect(prompt).toContain("reassess priorities");
});
