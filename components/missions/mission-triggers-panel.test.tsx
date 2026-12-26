// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MissionTriggersPanel } from "./mission-triggers-panel";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("adds a named webhook by default and preserves the URL and token when renamed", async () => {
  const trigger = { id: "trigger-1", source: "webhook", label: "New order", configured: true,
    etsyShopId: null, lastReceivedAt: null };
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ triggers: [] }))
    .mockResolvedValueOnce(Response.json({ trigger, token: "created-token" }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ trigger: { ...trigger, label: "Orders ready for review" } }));
  vi.stubGlobal("fetch", request);
  render(<MissionTriggersPanel missionId="mission-1" />);

  fireEvent.change(await screen.findByLabelText("Name", { exact: true }), { target: { value: "New order" } });
  fireEvent.click(screen.getByRole("button", { name: "Add webhook" }));

  await screen.findByDisplayValue("created-token");
  const endpoint = window.location.origin + "/api/internal/mission-triggers/trigger-1";
  expect(screen.getByDisplayValue(endpoint)).toBeTruthy();
  fireEvent.click(screen.getByText("Example webhook request"));
  const example = screen.getByText(/Idempotency-Key: review-123/);
  expect(example.textContent).toContain('{"type":"review.requested","data":{"id":"123"}}');
  expect(example.textContent).not.toContain("created-token");
  expect(request).toHaveBeenLastCalledWith("/api/missions/mission-1/triggers", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ source: "webhook", label: "New order" }),
  });

  const card = within(screen.getByRole("listitem"));
  fireEvent.click(card.getByRole("button", { name: "Rename" }));
  const name = card.getByLabelText<HTMLInputElement>("New name");
  expect(name.value).toBe("New order");
  expect(document.activeElement).toBe(name);
  fireEvent.change(name, { target: { value: "  Orders ready for review  " } });
  fireEvent.click(card.getByRole("button", { name: "Save name" }));
  expect(await card.findByText("Orders ready for review")).toBeTruthy();
  expect(card.queryByLabelText("New name")).toBeNull();
  expect(card.getByDisplayValue(endpoint)).toBeTruthy();
  expect(card.getByDisplayValue("created-token")).toBeTruthy();
  expect(request).toHaveBeenLastCalledWith("/api/missions/mission-1/triggers/trigger-1", {
    method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "rename", label: "Orders ready for review" }),
  });
});

it("keeps Etsy setup and its saved triggers under Provider integrations", async () => {
  const trigger = { id: "etsy-1", source: "etsy_order_paid", label: "Existing paid orders", configured: true,
    etsyShopId: "123", lastReceivedAt: null };
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ triggers: [trigger] }))
    .mockResolvedValueOnce(Response.json({ trigger: { ...trigger, id: "etsy-2", label: "Custom Etsy name" } }, { status: 201 }));
  vi.stubGlobal("fetch", request);
  render(<MissionTriggersPanel missionId="mission-1" />);

  const providerSummary = await screen.findByText("Provider integrations (1)");
  const details = providerSummary.closest("details")!;
  expect(details.open).toBe(false);
  fireEvent.click(providerSummary);
  expect(details.open).toBe(true);
  const provider = within(details);
  expect(provider.getByText("Existing paid orders")).toBeTruthy();
  fireEvent.change(provider.getByLabelText("Etsy trigger name"), { target: { value: "Custom Etsy name" } });
  fireEvent.click(provider.getByRole("button", { name: "Add Etsy trigger" }));
  expect(await provider.findByText("Custom Etsy name")).toBeTruthy();
  expect(request).toHaveBeenLastCalledWith("/api/missions/mission-1/triggers", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ source: "etsy_order_paid", label: "Custom Etsy name" }),
  });
});
