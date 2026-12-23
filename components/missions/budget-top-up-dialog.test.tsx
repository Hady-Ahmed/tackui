// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { PublicMission } from "@/lib/missions/public";
import { BudgetTopUpDialog } from "./budget-top-up-dialog";

function mission(overrides: Partial<PublicMission> = {}): PublicMission {
  return {
    id: "m1",
    model: { provider: "openai", id: "gpt-4o" }, tools: [], ownerAlerts: false,
    threadId: "t1",
    title: "Mission: five drafts",
    goal: "Create five drafts.",
    successCriteria: null,
    constraints: null,
    status: "paused",
    pausedReason: "budget",
    maxCycles: 100,
    cyclesUsed: 100,
    consecutiveFailures: 0,
    stallCount: 0,
    nextWakeAt: new Date().toISOString(),
    wakeReason: "wake",
    quietHours: null,
    minWakeMinutes: 5,
    cycleTimeoutMinutes: 60,
    emailNotifications: false,
    needsAttention: true,
    currentActivity: null,
    currentActivityAt: null,
    lastActivityAt: null,
    lastReportAt: null,
    plan: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function renderDialog(
  overrides: Partial<Parameters<typeof BudgetTopUpDialog>[0]> = {},
) {
  const onClose = vi.fn();
  const onUpdated = vi.fn();
  const current = mission();
  render(
    <BudgetTopUpDialog
      open
      mission={current}
      onClose={onClose}
      onUpdated={onUpdated}
      {...overrides}
    />,
  );
  return { onClose, onUpdated, current };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("BudgetTopUpDialog", () => {
  it("submits an absolute cap from a preset and reports the update", async () => {
    const updated = mission({ maxCycles: 150, status: "queued", pausedReason: null });
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ mission: updated }));
    vi.stubGlobal("fetch", fetchMock);
    const { onClose, onUpdated } = renderDialog();

    fireEvent.click(screen.getByRole("button", { name: "+50" }));
    expect(screen.getByText("New budget: 100 / 150")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Top up" }));

    await waitFor(() => expect(onUpdated).toHaveBeenCalledWith(updated));
    expect(onClose).toHaveBeenCalled();
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ maxCycles: 150 });
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/missions/m1/budget");
  });

  it("accepts a typed custom amount", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ mission: mission() }));
    vi.stubGlobal("fetch", fetchMock);
    renderDialog();

    fireEvent.change(screen.getByLabelText("Cycles to add"), {
      target: { value: "75" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Top up" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ maxCycles: 175 });
  });

  it("rejects amounts over the lifetime cap before requesting", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    renderDialog({ mission: mission({ maxCycles: 1_900, cyclesUsed: 1_900 }) });

    fireEvent.change(screen.getByLabelText("Cycles to add"), {
      target: { value: "200" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Top up" }));

    expect(
      screen.getByText("The lifetime cap is 2,000 cycles."),
    ).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a zero or negative amount", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    renderDialog();

    fireEvent.change(screen.getByLabelText("Cycles to add"), {
      target: { value: "0" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Top up" }));

    expect(
      screen.getByText("Enter a whole number of cycles to add."),
    ).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("explains when the lifetime cap leaves no room to top up", () => {
    const { onClose } = renderDialog({
      mission: mission({ maxCycles: 2_000, cyclesUsed: 2_000 }),
    });

    expect(screen.getByText("Lifetime budget reached")).toBeTruthy();
    expect(screen.getByText(/Start a new mission/)).toBeTruthy();
    expect(screen.queryByLabelText("Cycles to add")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("keeps the dialog open on a rate-limit response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({ error: "Too many changes — slow down." }, 429),
      ),
    );
    const { onClose, onUpdated } = renderDialog();

    fireEvent.click(screen.getByRole("button", { name: "+50" }));
    fireEvent.click(screen.getByRole("button", { name: "Top up" }));

    expect(
      await screen.findByText("Too many changes — slow down."),
    ).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(onUpdated).not.toHaveBeenCalled();
  });

  it("shows the server's rejection and stays open", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(
          { error: "A top-up can add at most 500 cycles.", code: "MISSION_BUDGET_STEP" },
          400,
        ),
      ),
    );
    const { onClose, onUpdated } = renderDialog();

    fireEvent.click(screen.getByRole("button", { name: "+100" }));
    fireEvent.click(screen.getByRole("button", { name: "Top up" }));

    expect(
      await screen.findByText("A top-up can add at most 500 cycles."),
    ).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(onUpdated).not.toHaveBeenCalled();
  });
});
