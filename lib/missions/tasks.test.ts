import { describe, expect, it } from "vitest";
import { missionPlanSchema } from "./schemas";
import { approvalTask, describeTaskChanges, heldTaskError, rankTasks } from "./tasks";
import type { MissionPlanStep } from "./types";

const now = Date.parse("2026-06-01T12:00:00Z");
const first: MissionPlanStep = { id: 1, step: "Check stock", status: "todo", priority: "low" };
const second: MissionPlanStep = { id: 2, step: "Prepare sale", status: "todo", priority: "medium" };
const urgent: MissionPlanStep = {
  id: 3, step: "Publish", status: "todo", priority: "high",
  depends_on: [2], due_at: "2026-06-01T13:00:00+02:00",
};

describe("mission tasks", () => {
  it("accepts legacy plans and round-trips full task graphs, including forward references", () => {
    const legacy = [{ step: "Review", status: "doing" }];
    expect(missionPlanSchema.parse(legacy)).toEqual(legacy);
    const plan = [urgent, { ...second, depends_on: [1] }, { ...first, status: "done", note: "Verified" }];
    expect(missionPlanSchema.parse(plan)).toEqual(plan);
  });

  it.each([
    [first, first],
    [first, { step: "Legacy", status: "done" }],
    [{ ...first, priority: undefined }],
    [{ ...first, id: 0 }],
    [{ ...first, priority: "urgent" }],
    [{ ...first, step: " " }],
    [{ ...first, due_at: "2026-06-01T13:00:00" }],
    [{ ...first, status: "blocked" }],
    [{ ...first, status: "cancelled", note: " " }],
    [{ ...first, depends_on: [1] }],
    [urgent],
    [second, { ...urgent, depends_on: [2, 2] }],
    [{ ...first, depends_on: [3] }, { ...second, depends_on: [1] }, urgent],
    [second, { ...urgent, status: "doing" }],
    [second, { ...urgent, status: "done" }],
    [{ ...second, status: "cancelled", note: "No sale" }, urgent],
  ].map((plan) => ({ plan })))("rejects invalid task plan $plan", ({ plan }) => {
    expect(missionPlanSchema.safeParse(plan).success).toBe(false);
  });

  it("promotes a chain of prerequisites and marks only ready work actionable", () => {
    const other = { ...first, id: 4, priority: "high" as const };
    const plan = [other, urgent, { ...second, depends_on: [1] }, first];
    const rows = rankTasks(plan, now);
    expect(rows.filter((r) => r.ready).map((r) => r.task.id)).toEqual([1, 4]);
    expect(rows[0]).toMatchObject({ promotedFor: 3, overdue: false });
    expect(rows.find((r) => r.task.id === 3)).toMatchObject({ overdue: true, waitingOn: [2] });
    expect(first.priority).toBe("low");
    expect(rankTasks([urgent, { ...second, status: "done" }], now)[0])
      .toMatchObject({ task: urgent, ready: true });
  });

  it("ranks overdue work first, then priority, earlier deadlines, ongoing work and input order", () => {
    const plan: MissionPlanStep[] = [
      first, second, { ...first, id: 3, status: "doing" },
      { ...first, id: 4, due_at: "2026-06-02T10:00:00Z" },
      { ...first, id: 5, due_at: "2026-06-01T11:00:00Z" },
      { ...first, id: 6, priority: "high", status: "blocked", note: "Offline" },
      { ...first, id: 7 }, { ...first, id: 8, status: "done" },
    ];
    expect(rankTasks(plan, now).map((row) => row.task.id)).toEqual([5, 2, 4, 3, 1, 7, 6, 8]);
  });

  it("records a compact task history without copying free text", () => {
    expect(describeTaskChanges([first], [first])).toBeUndefined();
    expect(describeTaskChanges([first], [{ ...first, priority: "high", note: "Private" }, second]))
      .toBe("#1 low → high · #2 added (medium)");
  });
});

it("binds guarded work to one focus and falls back to global for ambiguous work", () => {
  expect(approvalTask([first, second], now)).toBe(2);
  expect(approvalTask([{ ...first, status: "doing" }, second], now)).toBe(1);
  expect(approvalTask([first, second].map((task) => ({ ...task, status: "doing" })), now)).toBeUndefined();
  expect(approvalTask([], now)).toBeUndefined();
});

it("holds transitive dependencies behind the pending request", () => {
  const plan = [{ ...first, status: "blocked" as const }, { ...second, depends_on: [1] }, urgent];
  expect(heldTaskError(plan, plan, 1)).toBeNull();
  expect(heldTaskError(plan, [plan[0], plan[1], { ...urgent, depends_on: [] }], 1)).toContain("#3");
});
