// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MissionTriggersPanel } from "./mission-triggers-panel";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("shows the webhook URL and its one-time token when a trigger is added", async () => {
  const trigger = { id: "trigger-1", source: "webhook", label: "New order", configured: true,
    etsyShopId: null, lastReceivedAt: null };
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ triggers: [] }))
    .mockResolvedValueOnce(Response.json({ trigger, token: "created-token" }, { status: 201 }));
  vi.stubGlobal("fetch", request);
  render(<MissionTriggersPanel missionId="mission-1" />);

  fireEvent.change(await screen.findByLabelText("Trigger name"), { target: { value: "New order" } });
  fireEvent.click(screen.getByRole("button", { name: "Add trigger" }));

  await screen.findByDisplayValue("created-token");
  expect(screen.getByDisplayValue(window.location.origin + "/api/internal/mission-triggers/trigger-1")).toBeTruthy();
  fireEvent.click(screen.getByText("Example webhook request"));
  const example = screen.getByText(/Idempotency-Key: review-123/);
  expect(example.textContent).toContain('{"type":"review.requested","data":{"id":"123"}}');
  expect(example.textContent).not.toContain("created-token");
  expect(request).toHaveBeenLastCalledWith("/api/missions/mission-1/triggers", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ source: "webhook", label: "New order" }),
  });
});
