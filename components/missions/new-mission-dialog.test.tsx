// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { PublicAgent } from "@/lib/agents/agents.config";
import type { PublicMission } from "@/lib/missions/public";
import { NewMissionDialog } from "./new-mission-dialog";

const builderAgent: PublicAgent = {
  id: "builder-1",
  name: "Etsy Builder",
  description: "Creates drafts",
  orgId: "o1",
  authMode: "none",
  hasJwtSecret: false,
  jwtSecretStatus: "none",
  origin: "builder",
};

const manualAgent: PublicAgent = {
  ...builderAgent,
  id: "manual-1",
  name: "Manual Agent",
  origin: "manual",
};

function mission(overrides: Partial<PublicMission> = {}): PublicMission {
  return {
    id: "mission-1",
    agentId: builderAgent.id,
    threadId: "thread-1",
    title: "Mission: Create five drafts.",
    goal: "Create five drafts.",
    successCriteria: null,
    constraints: null,
    status: "queued",
    pausedReason: null,
    approvalMode: "ask_before_risky",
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

function renderDialog(
  overrides: Partial<Parameters<typeof NewMissionDialog>[0]> = {},
) {
  const onClose = vi.fn();
  const onCreated = vi.fn();
  render(
    <NewMissionDialog
      open
      agents={[builderAgent, manualAgent]}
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
  it("offers only builder agents and submits the documented defaults", async () => {
    const created = mission();
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ mission: created }, 201));
    vi.stubGlobal("fetch", fetchMock);
    const { onCreated, onClose } = renderDialog();

    expect(screen.queryByRole("option", { name: "Manual Agent" })).toBeNull();
    expect(screen.getByRole("option", { name: "Etsy Builder" })).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/Goal/), {
      target: { value: "Create five drafts." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start mission" }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(created));
    expect(onClose).not.toHaveBeenCalled();
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      agentId: "builder-1",
      goal: "Create five drafts.",
      successCriteria: null,
      constraints: null,
      approvalMode: "ask_before_risky",
      maxCycles: 100,
      cycleTimeoutMinutes: 60,
      minWakeMinutes: 5,
      quietHours: null,
      emailNotifications: false,
    });
  });

  it("keeps cycle limits under Advanced and hides the internal min-wake guard", () => {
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
    vi.stubGlobal("fetch", fetchMock);
    renderDialog();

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
    vi.stubGlobal(
      "fetch",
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
    vi.stubGlobal("fetch", fetchMock);
    renderDialog();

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

  it("prefills the Etsy drafts template for a connection-backed agent", () => {
    const etsyAgent: PublicAgent = {
      ...builderAgent,
      requirements: {
        model: {
          provider: "openai",
          id: "gpt-4o",
          platformTier: false,
          requiresKey: true,
          depKey: "openai_api_key",
          name: "OpenAIResponses",
        },
        tools: [
          {
            name: "etsy",
            requiresKey: null,
            provider: null,
            connection: "etsy",
            platformFallback: false,
          },
        ],
        connectors: [],
      },
    };
    renderDialog({ agents: [etsyAgent, manualAgent] });

    fireEvent.click(
      screen.getByRole("button", { name: "Use Etsy drafts template" }),
    );

    const goal = screen.getByLabelText(/Goal/) as HTMLTextAreaElement;
    expect(goal.value).toContain("Create 5 draft listings");
    expect(goal.value).toContain("Do not publish.");
    expect(
      (screen.getByLabelText(/Success criteria/) as HTMLTextAreaElement).value,
    ).toContain("Five draft listings exist");
    expect(
      (screen.getByLabelText(/Constraints/) as HTMLTextAreaElement).value,
    ).toContain("Do not publish any listing");
    expect(
      (screen.getByRole("radio", {
        name: /Ask before risky actions/,
      }) as HTMLInputElement).checked,
    ).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Weekly" }));
    fireEvent.click(screen.getByRole("button", { name: "Use Etsy review template" }));
    expect(goal.value).toContain("Review my Etsy shop");
    expect((screen.getByLabelText(/Constraints/) as HTMLTextAreaElement).value)
      .toContain("Never infer sales");
    expect(screen.getByRole("button", { name: "Start mission" })).toBeTruthy();
  });

  it("hides the Etsy template when the agent has no Etsy connection", () => {
    renderDialog();
    expect(
      screen.queryByRole("button", { name: "Use Etsy drafts template" }),
    ).toBeNull();
  });

  it("explains that missions need a builder agent when there is none", () => {
    renderDialog({ agents: [manualAgent] });
    expect(screen.getByText(/Missions run agents built with the agent builder/)).toBeTruthy();
    expect(screen.getByRole("link", { name: /Build an agent/ })).toBeTruthy();
    expect(screen.queryByLabelText(/Goal/)).toBeNull();
  });

  it("dismisses with Escape and the backdrop when idle", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { onClose } = renderDialog();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("dialog").parentElement!);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

it("previews a weekly schedule and optionally defers the immediate kickoff", async () => {
  const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ mission: mission() }, 201));
  vi.stubGlobal("fetch", fetchMock);
  renderDialog();
  fireEvent.change(screen.getByLabelText(/Goal/), { target: { value: "Manage my shop" } });
  fireEvent.click(screen.getByRole("button", { name: "Weekly" }));
  fireEvent.change(screen.getByLabelText(/Day of week/), { target: { value: "5" } });
  fireEvent.change(screen.getByLabelText(/Check-in time/), { target: { value: "10:30" } });
  fireEvent.change(screen.getByLabelText(/Schedule timezone/), { target: { value: "Europe/London" } });
  expect(screen.getByText(/Next scheduled check-in/)).toBeTruthy();
  expect(screen.getByText(/The agent chooses when to work/)).toBeTruthy();
  fireEvent.click(screen.getByLabelText("Start working now"));
  fireEvent.click(screen.getByRole("button", { name: "Schedule mission" }));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
    schedule: { frequency: "weekly", weekday: 5, time: "10:30", tz: "Europe/London" },
    startOnSchedule: true,
  });
});

it("sends an explicit default and an override for an MCP tool", async () => {
  const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ mission: mission() }, 201));
  vi.stubGlobal("fetch", fetchMock);
  renderDialog();
  fireEvent.change(screen.getByLabelText(/Goal/), { target: { value: "Review orders." } });
  fireEvent.click(screen.getByLabelText("Set custom tool permissions"));
  fireEvent.change(screen.getByLabelText("Unlisted tools"), { target: { value: "deny" } });
  fireEvent.change(screen.getByLabelText("Tool name"), { target: { value: "mcp_get_orders" } });
  fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
  fireEvent.change(screen.getByLabelText("Permission for mcp_get_orders"), { target: { value: "allow" } });
  fireEvent.click(screen.getByRole("button", { name: "Start mission" }));
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  expect(JSON.parse(String(fetchMock.mock.calls[0][1].body)).toolPolicy).toMatchObject({
    default: "deny",
    rules: expect.arrayContaining([{ tool: "mcp_get_orders", decision: "allow" }]),
  });
});

it("sends a USD spending cap, model amount and tool amount as integer millionths", async () => {
  const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ mission: mission() }, 201));
  vi.stubGlobal("fetch", fetchMock);
  renderDialog();
  fireEvent.change(screen.getByLabelText(/Goal/), { target: { value: "Review orders." } });
  fireEvent.click(screen.getByLabelText("Set a spending limit"));
  fireEvent.change(screen.getByLabelText("Spending limit (USD)"), { target: { value: "5.25" } });
  fireEvent.change(screen.getByLabelText("Reserve per model request (USD)"), { target: { value: "0.000125" } });
  fireEvent.click(screen.getByRole("button", { name: "Add tool amount" }));
  fireEvent.change(screen.getByLabelText("Tool name"), { target: { value: "mcp_paid" } });
  fireEvent.change(screen.getByLabelText("USD per call"), { target: { value: "0.05" } });
  fireEvent.click(screen.getByRole("button", { name: "Start mission" }));
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  expect(JSON.parse(String(fetchMock.mock.calls[0][1].body)).spendingPolicy).toEqual({
    limit: 5_250_000, modelRequest: 125, tools: [{ name: "mcp_paid", amount: 50_000 }],
  });
});
