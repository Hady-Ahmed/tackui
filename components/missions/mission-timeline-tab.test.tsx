// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { PublicMissionEvent } from "@/lib/missions/public";
import { MissionTimelineTab } from "./mission-timeline-tab";

afterEach(cleanup);

function event(id: number, type: string, payload: PublicMissionEvent["payload"]): PublicMissionEvent {
  return { id, type, payload, cycleId: "cycle-one", createdAt: new Date().toISOString() };
}

it("shows approval decisions and keeps paired call and result JSON in one disclosure", () => {
  render(<MissionTimelineTab
    events={[
      event(1, "tool_call", { toolCallId: "call-1", name: "lookup", args: '{"apiKey":"mock-secret","order":"2"}' }),
      event(2, "approval_resolved", { accepted: true, action: "lookup" }),
      event(3, "tool_result", { toolCallId: "call-1", content: '{"count":2}' }),
      event(4, "approval_resolved", { accepted: false, action: "update_order" }),
    ]}
    state="ready"
    hasOlder={false}
    onRetry={() => {}}
  />);

  expect(screen.getByText("Approved").closest("summary")?.textContent).toContain("lookup");
  expect(screen.getByText("Denied").closest("summary")?.textContent).toContain("update_order");
  const row = screen.getByText("Tool call — lookup").closest("details")!;
  expect(row.open).toBe(false);
  expect(within(row).getByText("Result").closest("summary")).toBeTruthy();
  expect(screen.getAllByRole("listitem")).toHaveLength(3);

  fireEvent.click(within(row).getByText("Tool call — lookup"));
  expect(row.open).toBe(true);
  expect(within(row).getByText("Tool call")).toBeTruthy();
  expect(within(row).getByText("Tool result")).toBeTruthy();
  expect(row.textContent).toContain("[redacted]");
  expect(row.textContent).not.toContain("mock-secret");
  expect(row.textContent).toContain("count");
});
