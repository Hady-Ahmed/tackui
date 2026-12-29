// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { PublicMission } from "@/lib/missions/public";
import { NewMissionDialog } from "./new-mission-dialog";
import { FREE_ROUTER_MODEL } from "@/lib/agents/free-router";

function mission(overrides: Partial<PublicMission> = {}): PublicMission {
  return {
    id: "mission-1",
    model: { provider: "openai", id: "gpt-4o" }, tools: [], ownerAlerts: false,
    threadId: "thread-1",
    title: "Mission: Create five drafts.",
    goal: "Create five drafts.",
    successCriteria: null,
    constraints: null,
    status: "queued",
    pausedReason: null,
    maxCycles: 100,
    cyclesUsed: 0,
    consecutiveFailures: 0,
    stallCount: 0,
    nextWakeAt: new Date().toISOString(),
    wakeReason: "create",
    quietHours: null,
    minWakeMinutes: 5,
    cycleTimeoutMinutes: 60,
    emailNotifications: false,
    needsAttention: false,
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

const model = { provider: "openai", id: "gpt-4o", platformTier: false, requiresKey: false, depKey: null };

function stubFetch(submit = vi.fn(), models = [model]) {
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === "/api/models") return jsonResponse({ models });
    if (url === "/api/tools") return jsonResponse({ tools: [] });
    if (url === "/api/credentials") return jsonResponse({ credentials: [], catalog: {} });
    if (url === "/api/missions/connectors") return jsonResponse({ connectors: [] });
    return submit(url, init);
  });
}

async function chooseModel() {
  await screen.findByRole("option", { name: "gpt-4o" });
  fireEvent.change(screen.getByLabelText("Model"), { target: { value: JSON.stringify([model.provider, model.id]) } });
}

function renderDialog(
  overrides: Partial<Parameters<typeof NewMissionDialog>[0]> = {},
) {
  const onClose = vi.fn();
  const onCreated = vi.fn();
  render(
    <NewMissionDialog
      open
      onClose={onClose}
      onCreated={onCreated}
      {...overrides}
    />,
  );
  return { onClose, onCreated };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("NewMissionDialog", () => {
  it("submits the chosen model and defaults without selecting tools", async () => {
    const created = mission();
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ mission: created }, 201));
    stubFetch(fetchMock);
    const { onCreated, onClose } = renderDialog();

    await chooseModel();
    const goal = screen.getByLabelText(/Goal/);
    const modelPicker = screen.getByLabelText("Model");
    const schedule = screen.getByRole("group", { name: "Check-in schedule" });
    expect(goal.compareDocumentPosition(modelPicker) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(modelPicker.compareDocumentPosition(schedule) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.change(goal, {
      target: { value: "Create five drafts." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start mission" }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(created));
    expect(onClose).not.toHaveBeenCalled();
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      model: { provider: "openai", id: "gpt-4o" }, tools: [], ownerAlerts: false,
      goal: "Create five drafts.",
      successCriteria: null,
      constraints: null,
      maxCycles: 100,
      cycleTimeoutMinutes: 60,
      minWakeMinutes: 5,
      quietHours: null,
      emailNotifications: false,
    });
  });

  it("keeps cycle limits under Advanced and hides the internal min-wake guard", () => {
    stubFetch();
    renderDialog();
    const summary = screen.getByText("Advanced settings");
    const details = summary.closest("details");
    expect(details?.open).toBe(false);
    expect(screen.queryByLabelText(/Shortest wait/)).toBeNull();
  });

  it("passes a custom cycle budget and quiet hours", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ mission: mission({ maxCycles: 300 }) }, 201));
    stubFetch(fetchMock);
    renderDialog();

    await chooseModel();
    fireEvent.change(screen.getByLabelText(/Goal/), {
      target: { value: "Create five drafts." },
    });
    fireEvent.click(screen.getByText("Advanced settings"));
    fireEvent.change(screen.getByLabelText("Cycle budget"), {
      target: { value: "custom" },
    });
    fireEvent.change(screen.getByLabelText("Custom cycle budget"), {
      target: { value: "300" },
    });
    fireEvent.click(screen.getByLabelText("Quiet hours"));
    fireEvent.change(screen.getByLabelText("Start"), {
      target: { value: "21:30" },
    });
    fireEvent.change(screen.getByLabelText("End"), {
      target: { value: "06:30" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start mission" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as {
      maxCycles: number;
      quietHours: { start: string; end: string; tz: string };
    };
    expect(body.maxCycles).toBe(300);
    expect(body.quietHours).toMatchObject({
      start: "21:30",
      end: "06:30",
    });
    expect(body.quietHours.tz.length).toBeGreaterThan(0);
  });

  it("shows the server's active-cap error and does not close", async () => {
    stubFetch(
      vi.fn().mockResolvedValue(
        jsonResponse(
          {
            error: "You already have 5 active missions. Stop or complete one first.",
            code: "MISSION_LIMIT",
          },
          409,
        ),
      ),
    );
    const { onCreated, onClose } = renderDialog();

    await chooseModel();
    fireEvent.change(screen.getByLabelText(/Goal/), {
      target: { value: "Create five drafts." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start mission" }));

    expect(
      await screen.findByText(
        "You already have 5 active missions. Stop or complete one first.",
      ),
    ).toBeTruthy();
    expect(onCreated).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("validates numeric fields before making a request", async () => {
    const fetchMock = vi.fn();
    stubFetch(fetchMock);
    renderDialog();

    await chooseModel();
    fireEvent.change(screen.getByLabelText(/Goal/), {
      target: { value: "Create five drafts." },
    });
    fireEvent.change(screen.getByLabelText(/Max time per cycle/), {
      target: { value: "5" },
    });
    // Native constraint validation would block a real click on the
    // min=15 input in a browser; dispatch the submit directly so the
    // component's own guard is what runs.
    fireEvent.submit(screen.getByRole("dialog").querySelector("form")!);

    expect(
      await screen.findByText(
        "Max time per cycle must be a whole number between 15 and 120 minutes.",
      ),
    ).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("dismisses with Escape and the backdrop when idle", async () => {
    const fetchMock = vi.fn();
    stubFetch(fetchMock);
    const { onClose } = renderDialog();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("dialog").parentElement!);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

it("previews a weekly schedule and optionally defers the immediate kickoff", async () => {
  const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ mission: mission() }, 201));
  stubFetch(fetchMock);
  renderDialog();
  await chooseModel();
  fireEvent.change(screen.getByLabelText(/Goal/), { target: { value: "Manage my shop" } });
  fireEvent.click(screen.getByRole("button", { name: "Weekly" }));
  fireEvent.change(screen.getByLabelText(/Day of week/), { target: { value: "5" } });
  fireEvent.change(screen.getByLabelText(/Check-in time/), { target: { value: "10:30" } });
  fireEvent.change(screen.getByLabelText(/Schedule timezone/), { target: { value: "Europe/London" } });
  expect(screen.getByText(/Next scheduled check-in/)).toBeTruthy();
  expect(screen.getByText(/The agent checks in on this schedule/)).toBeTruthy();
  fireEvent.click(screen.getByLabelText("Start working now"));
  fireEvent.click(screen.getByLabelText("Allow early alerts"));
  fireEvent.click(screen.getByRole("button", { name: "Schedule mission" }));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
    schedule: { frequency: "weekly", weekday: 5, time: "10:30", tz: "Europe/London" },
    startOnSchedule: true,
    ownerAlerts: true,
  });
});

it("requires an explicit free model choice and discloses scheduled pauses", async () => {
  stubFetch(vi.fn(), [model, { ...model, ...FREE_ROUTER_MODEL }]);
  renderDialog();
  await screen.findByRole("option", { name: "Free via OpenRouter" });
  const picker = screen.getByLabelText<HTMLSelectElement>("Model");
  expect(picker.value).toBe("");
  fireEvent.change(picker, { target: { value: JSON.stringify([FREE_ROUTER_MODEL.provider, FREE_ROUTER_MODEL.id]) } });
  expect(screen.getByText(/Scheduled runs retry automatically when free capacity returns/)).toBeTruthy();
  expect(screen.getByRole("link", { name: "Add API key" }).getAttribute("href")).toBe("/app/credentials");
});
