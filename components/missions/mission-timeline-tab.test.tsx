// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { PublicMissionEvent } from "@/lib/missions/public";
import { MissionTimelineTab } from "./mission-timeline-tab";

afterEach(cleanup);

function event(id: number, type: string, payload: PublicMissionEvent["payload"]): PublicMissionEvent {
  return { id, type, payload, cycleId: "cycle-one", createdAt: new Date().toISOString() };
}

it("keeps the approval, result, and chronological context on the tool row", () => {
  render(<MissionTimelineTab
    events={[
      event(1, "cycle_started", { seq: 1, wakeReason: "reopen" }),
      event(2, "approval_requested", { title: "Approve lookup" }),
      event(3, "tool_call", { toolCallId: "call-1", name: "lookup", args: '{"apiKey":"mock-secret","order":"2"}' }),
      event(4, "run_finished", {}),
      event(5, "approval_resolved", { accepted: true, action: "lookup", toolLevel: true }),
      event(6, "tool_call", { toolCallId: "call-1", name: "lookup", args: '{"apiKey":"mock-secret","order":"2"}' }),
      event(7, "tool_result", { toolCallId: "call-1", content: '"Found two orders."' }),
      event(8, "report_received", { status: "done" }),
      event(9, "report_processed", { targetStatus: "completed" }),
    ]}
    state="ready"
    hasOlder={false}
    onRetry={() => {}}
  />);

  const rows = screen.getAllByRole("listitem").filter((row) => !row.closest("details"));
  expect(rows).toHaveLength(3);
  expect(within(rows[0]).getByText("Mission reopened")).toBeTruthy();
  expect(within(rows[2]).getByText("Mission completed")).toBeTruthy();
  const row = within(rows[1]);
  expect(row.getByText("Lookup")).toBeTruthy();
  expect(row.getByText("Approved")).toBeTruthy();
  expect(row.getByText("Found two orders.")).toBeTruthy();

  const disclosure = row.getByText("Technical details").closest("details")!;
  expect(disclosure.open).toBe(false);
  fireEvent.click(row.getByText("Technical details"));
  expect(disclosure.open).toBe(true);
  expect(within(disclosure).getAllByText("tool_call")).toHaveLength(2);
  expect(within(disclosure).getByText("tool_result")).toBeTruthy();
  expect(disclosure.textContent).toContain("[redacted]");
  expect(disclosure.textContent).not.toContain("mock-secret");
  const diagnostics = screen.getByText("Technical details for this session").closest("details")!;
  expect(diagnostics.open).toBe(false);
  expect(within(diagnostics).getByText("run_finished")).toBeTruthy();
  expect(within(diagnostics).getByText("report_received")).toBeTruthy();
});
