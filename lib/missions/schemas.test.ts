import { describe, it, expect } from "vitest";
import {
  MAX_REPORT_STATE_BYTES,
  blockerResolveSchema,
  blockerSecretSchema,
  missionApprovalSchema,
  missionBudgetSchema,
  missionCreateSchema,
  missionDossierSchema,
  missionMemorySearchSchema,
  missionReopenSchema,
  missionReportSchema,
  missionReportSubmissionSchema,
  missionSteerSchema,
  missionUpdateSchema,
  quietHoursSchema,
} from "./schemas";

describe("missionReportSchema", () => {
  const base = { status: "continue" as const, summary: "Made progress." };

  it("accepts a minimal continue report", () => {
    const parsed = missionReportSchema.parse(base);
    expect(parsed.status).toBe("continue");
  });

  it("strips unknown fields", () => {
    const parsed = missionReportSchema.parse({ ...base, evil: "x" });
    expect(parsed).not.toHaveProperty("evil");
  });

  it("rejects a blocked report without a blocker", () => {
    const result = missionReportSchema.safeParse({
      status: "blocked",
      summary: "Need a key.",
    });
    expect(result.success).toBe(false);
  });

  it("rejects a blocked report with an explicit null blocker", () => {
    const result = missionReportSchema.safeParse({
      status: "blocked",
      summary: "Need a key.",
      blocker: null,
    });
    expect(result.success).toBe(false);
  });

  it("accepts a blocked report with a typed blocker", () => {
    const result = missionReportSchema.safeParse({
      status: "blocked",
      summary: "Need a key.",
      blocker: {
        kind: "secret",
        title: "OpenAI key",
        detail: "Image generation needs it.",
        request: { provider: "openai" },
      },
    });
    expect(result.success).toBe(true);
  });

  it("rejects a bare wait report (no wake_at, no next_step)", () => {
    const result = missionReportSchema.safeParse({
      status: "wait",
      summary: "Waiting.",
    });
    expect(result.success).toBe(false);
  });

  it("accepts a wait with next_step (the worker applies the 60 min fallback)", () => {
    const result = missionReportSchema.safeParse({
      status: "wait",
      summary: "Waiting for the upload.",
      next_step: "Poll Etsy in an hour.",
    });
    expect(result.success).toBe(true);
  });

  it("accepts a wait with wake_at", () => {
    const result = missionReportSchema.safeParse({
      status: "wait",
      summary: "Waiting.",
      wake_at: "2026-12-13T18:00:00.000Z",
    });
    expect(result.success).toBe(true);
  });

  it("rejects an offset wake_at that is not ISO 8601", () => {
    const result = missionReportSchema.safeParse({
      status: "wait",
      summary: "Waiting.",
      wake_at: "tomorrow lunchtime",
    });
    expect(result.success).toBe(false);
  });

  it("rejects a done report with a too-short summary and no result", () => {
    const result = missionReportSchema.safeParse({ status: "done", summary: "Done." });
    expect(result.success).toBe(false);
  });

  it("accepts a done report with a result", () => {
    const result = missionReportSchema.safeParse({
      status: "done",
      summary: "Done.",
      result: "Created 5 draft listings: 1, 2, 3, 4, 5.",
    });
    expect(result.success).toBe(true);
  });

  it("rejects an oversized state blob", () => {
    const result = missionReportSchema.safeParse({
      ...base,
      state: { blob: "x".repeat(MAX_REPORT_STATE_BYTES) },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.path.includes("state"))).toBe(true);
    }
  });

  it("accepts a state blob at the cap", () => {
    // JSON overhead: {"blob":"…"} = 10 chars + the payload.
    const size = MAX_REPORT_STATE_BYTES - 12;
    const result = missionReportSchema.safeParse({
      ...base,
      state: { blob: "x".repeat(size) },
    });
    expect(result.success).toBe(true);
  });

  it("rejects more than 50 artifacts", () => {
    const result = missionReportSchema.safeParse({
      ...base,
      artifacts: Array.from({ length: 51 }, (_, i) => `a${i}`),
    });
    expect(result.success).toBe(false);
  });
});

describe("missionReportSubmissionSchema", () => {
  it("requires plan and state on every new report", () => {
    const missingPlan = missionReportSubmissionSchema.safeParse({
      status: "continue",
      summary: "Made progress.",
      state: {},
    });
    expect(missingPlan.success).toBe(false);
    if (!missingPlan.success) {
      expect(missingPlan.error.issues.some((i) => i.path[0] === "plan")).toBe(true);
    }

    const missingState = missionReportSubmissionSchema.safeParse({
      status: "continue",
      summary: "Made progress.",
      plan: [],
    });
    expect(missingState.success).toBe(false);
    if (!missingState.success) {
      expect(missingState.error.issues.some((i) => i.path[0] === "state")).toBe(true);
    }
  });

  it("accepts empty plan/state placeholders", () => {
    const result = missionReportSubmissionSchema.safeParse({
      status: "continue",
      summary: "Made progress.",
      plan: [],
      state: {},
    });
    expect(result.success).toBe(true);
  });

  it("loads historical steps but requires task ids and priorities in new reports", () => {
    const legacy = {
      status: "continue", summary: "Started.", state: {},
      plan: [{ step: "Create draft", status: "doing" }],
    };
    expect(missionReportSchema.parse(legacy)).toEqual(legacy);
    expect(missionReportSubmissionSchema.safeParse(legacy).success).toBe(false);
  });

  it("accepts an updated done plan", () => {
    const result = missionReportSubmissionSchema.safeParse({
      status: "done",
      summary: "Finished.",
      result: "Draft created.",
      plan: [{ id: 1, priority: "high", step: "Create draft", status: "done" }],
      state: { draftId: "123" },
    });
    expect(result.success).toBe(true);
  });
});

describe("missionCreateSchema", () => {
  const valid = { model: { provider: "openai", id: "gpt-4o" }, goal: "Create five draft listings." };

  it("applies product defaults", () => {
    const parsed = missionCreateSchema.parse(valid);
    expect(parsed.maxCycles).toBe(100);
    expect(parsed.tools).toEqual([]);
    expect(parsed.cycleTimeoutMinutes).toBe(60);
    expect(parsed.minWakeMinutes).toBe(5);
    expect(parsed.emailNotifications).toBe(false);
  });

  it("requires a non-empty goal", () => {
    expect(missionCreateSchema.safeParse({ model: { provider: "openai", id: "gpt-4o" }, goal: "   " }).success).toBe(false);
    expect(
      missionCreateSchema.safeParse({ model: { provider: "openai", id: "gpt-4o" }, goal: "x".repeat(4001) }).success,
    ).toBe(false);
  });

  it("bounds maxCycles 25–1000", () => {
    expect(missionCreateSchema.safeParse({ ...valid, maxCycles: 24 }).success).toBe(false);
    expect(missionCreateSchema.safeParse({ ...valid, maxCycles: 25 }).success).toBe(true);
    expect(missionCreateSchema.safeParse({ ...valid, maxCycles: 1000 }).success).toBe(true);
    expect(missionCreateSchema.safeParse({ ...valid, maxCycles: 1001 }).success).toBe(false);
  });

  it("bounds cycleTimeoutMinutes 15–120", () => {
    expect(missionCreateSchema.safeParse({ ...valid, cycleTimeoutMinutes: 14 }).success).toBe(false);
    expect(missionCreateSchema.safeParse({ ...valid, cycleTimeoutMinutes: 15 }).success).toBe(true);
    expect(missionCreateSchema.safeParse({ ...valid, cycleTimeoutMinutes: 120 }).success).toBe(true);
    expect(missionCreateSchema.safeParse({ ...valid, cycleTimeoutMinutes: 121 }).success).toBe(false);
  });

  it("bounds minWakeMinutes 1–1440", () => {
    expect(missionCreateSchema.safeParse({ ...valid, minWakeMinutes: 0 }).success).toBe(false);
    expect(missionCreateSchema.safeParse({ ...valid, minWakeMinutes: 1 }).success).toBe(true);
    expect(missionCreateSchema.safeParse({ ...valid, minWakeMinutes: 1441 }).success).toBe(false);
  });
});

describe("quietHoursSchema", () => {
  it("accepts a valid overnight window", () => {
    expect(
      quietHoursSchema.safeParse({ start: "22:00", end: "08:00", tz: "Europe/London" })
        .success,
    ).toBe(true);
  });

  it("rejects a bad time, bad timezone, and zero-length window", () => {
    expect(quietHoursSchema.safeParse({ start: "9:00", end: "08:00", tz: "UTC" }).success).toBe(false);
    expect(quietHoursSchema.safeParse({ start: "22:00", end: "8:00", tz: "UTC" }).success).toBe(false);
    expect(quietHoursSchema.safeParse({ start: "22:00", end: "08:00", tz: "Mars/Base" }).success).toBe(false);
    expect(quietHoursSchema.safeParse({ start: "08:00", end: "08:00", tz: "UTC" }).success).toBe(false);
  });
});

describe("control body schemas", () => {
  it("validates steer messages", () => {
    expect(missionSteerSchema.parse({ message: "Focus on tags" }).interrupt).toBe(false);
    expect(missionSteerSchema.safeParse({ message: "" }).success).toBe(false);
  });

  it("validates an absolute budget value", () => {
    expect(missionBudgetSchema.parse({ maxCycles: 150 }).maxCycles).toBe(150);
    expect(missionBudgetSchema.safeParse({ maxCycles: 0 }).success).toBe(false);
    expect(missionBudgetSchema.safeParse({ add: 50 }).success).toBe(false);
  });

  it("validates approvals", () => {
    expect(missionApprovalSchema.parse({ accepted: true }).accepted).toBe(true);
    expect(missionApprovalSchema.safeParse({ accepted: "yes" }).success).toBe(false);
  });

  it("validates mission updates and reopens", () => {
    expect(missionUpdateSchema.safeParse({}).success).toBe(false);
    expect(missionUpdateSchema.safeParse({ unknown: true }).success).toBe(false);
    expect(missionUpdateSchema.parse({ title: "New title" }).title).toBe("New title");
    expect(missionUpdateSchema.parse({ emailNotifications: true }).emailNotifications).toBe(
      true,
    );
    expect(missionReopenSchema.safeParse({}).success).toBe(true);
    expect(missionReopenSchema.safeParse({ message: "  " }).success).toBe(false);
    expect(missionReopenSchema.parse({ message: "Keep going" }).message).toBe(
      "Keep going",
    );
  });

  it("defaults a generic blocker resolution to an empty object", () => {
    expect(blockerResolveSchema.parse({}).resolution).toEqual({});
  });

  it("validates write-only secret bodies", () => {
    expect(
      blockerSecretSchema.safeParse({ provider: "openai", values: { api_key: "sk-x" } })
        .success,
    ).toBe(true);
    expect(blockerSecretSchema.safeParse({ provider: "", values: {} }).success).toBe(false);
  });
});

describe("missionDossierSchema", () => {
  it("fills defaults and keeps a partial dossier parseable", () => {
    const parsed = missionDossierSchema.parse({ notes: "hello" });
    expect(parsed.notes).toBe("hello");
    expect(parsed.state).toEqual({});
    expect(parsed.decisions).toEqual([]);
    expect(parsed.artifacts).toEqual([]);
    expect(parsed.draftIds).toEqual([]);
    expect(parsed.recentMessages).toEqual([]);
  });
});

it("rejects invalid schedules and deferral without a calendar", () => {
  const base = { model: { provider: "openai", id: "gpt-4o" }, goal: "Monitor sales", startOnSchedule: true };
  expect(missionCreateSchema.safeParse(base).success).toBe(false);
  for (const schedule of [
    { frequency: "weekly", time: "09:00", tz: "UTC" },
    { frequency: "weekly", time: "09:00", weekday: 7, tz: "UTC" },
    { frequency: "daily", time: "24:00", tz: "UTC" },
    { frequency: "daily", time: "09:00", tz: "Not/AZone" },
  ]) {
    expect(missionCreateSchema.safeParse({ ...base, schedule }).success).toBe(false);
    expect(missionUpdateSchema.safeParse({ schedule }).success).toBe(false);
  }
});

it("allows a task-specific request only for a blocked task in this snapshot", () => {
  const report = {
    status: "blocked", summary: "Approval needed.", state: {},
    blocker: { task_id: 2, kind: "approval", title: "Publish?", detail: "Check", request: {} },
    plan: [{ id: 2, step: "Publish", status: "blocked", note: "Wait for approval", priority: "high" }],
  };
  expect(missionReportSubmissionSchema.parse(report).blocker?.task_id).toBe(2);
  for (const changed of [{ status: "continue" }, { plan: [] }, { plan: [{ ...report.plan[0], status: "todo" }] }]) {
    expect(missionReportSubmissionSchema.safeParse({ ...report, ...changed }).success).toBe(false);
  }
});

it("bounds agent-authored memory entries and recall filters", () => {
  const report = { status: "continue", summary: "Finished research.", plan: [], state: {} };
  const lesson = { kind: "lesson", text: "  Compare delivery windows. " };
  expect(missionReportSubmissionSchema.parse({ ...report, memories: [lesson] }).memories)
    .toEqual([{ kind: "lesson", text: "Compare delivery windows." }]);
  for (const memories of [
    Array(5).fill(lesson), [{ ...lesson, kind: "tool_log" }], [{ ...lesson, text: "x".repeat(601) }],
  ]) expect(missionReportSubmissionSchema.safeParse({ ...report, memories }).success).toBe(false);
  expect(missionMemorySearchSchema.parse({ query: " shipping " })).toEqual({ query: "shipping" });
  expect(missionMemorySearchSchema.safeParse({ query: "shipping", kind: "state" }).success).toBe(false);
});
