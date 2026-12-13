// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { PublicAgent } from "@/lib/agents/agents.config";
import type {
  MissionDetailResponse,
  PublicMission,
  PublicMissionMessage,
} from "@/lib/missions/public";
import { MissionView } from "./mission-view";

const agent: PublicAgent = {
  id: "agent-1",
  name: "Etsy Builder",
  description: "",
  orgId: "o1",
  authMode: "none",
  hasJwtSecret: false,
  jwtSecretStatus: "none",
  origin: "builder",
};

const DOSSIER = {
  state: {},
  decisions: [],
  artifacts: [],
  draftIds: [],
  recentMessages: [],
};

function mission(overrides: Partial<PublicMission> = {}): PublicMission {
  return {
    id: "m1",
    agentId: agent.id,
    threadId: "t1",
    title: "Mission: five drafts",
    goal: "Create five drafts.",
    successCriteria: null,
    constraints: null,
    status: "running",
    pausedReason: null,
    approvalMode: "ask_before_risky",
    maxCycles: 100,
    cyclesUsed: 3,
    consecutiveFailures: 0,
    stallCount: 0,
    nextWakeAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    wakeReason: "wake",
    quietHours: null,
    minWakeMinutes: 5,
    cycleTimeoutMinutes: 60,
    emailNotifications: false,
    needsAttention: false,
    currentActivity: "Creating drafts",
    currentActivityAt: new Date().toISOString(),
    lastActivityAt: new Date().toISOString(),
    lastReportAt: null,
    plan: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function message(overrides: Partial<PublicMissionMessage> = {}): PublicMissionMessage {
  return {
    id: "msg-1",
    seq: 1,
    cycleId: "c1",
    role: "assistant",
    kind: "message",
    content: "Working on it.",
    metadata: {},
    consumedAt: null,
    createdAt: new Date().toISOString(),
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

interface ActionResult {
  mission?: PublicMission;
  status?: number;
  error?: string;
}

function stubMissionFetch(options: {
  initial: PublicMission;
  messages?: PublicMissionMessage[];
  report?: unknown;
  onAction?: (action: string, body: unknown) => ActionResult;
}) {
  const state = {
    mission: options.initial,
    messages: [...(options.messages ?? [])],
  };
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const path = url.split("?")[0]!;
      if (method === "GET" && path === `/api/missions/${state.mission.id}`) {
        const params = new URL(url, "http://localhost").searchParams;
        const payload: MissionDetailResponse = {
          mission: { ...state.mission, dossier: DOSSIER },
          latestCycle: null,
          latestReport: options.report
            ? {
                id: "c1",
                seq: 1,
                status: "completed",
                wakeReason: "wake",
                startedAt: new Date().toISOString(),
                endedAt: new Date().toISOString(),
                report: options.report,
              }
            : null,
        };
        if (params.get("include")?.includes("messages")) {
          payload.messages = state.messages;
          payload.messagesCursor = state.messages.at(-1)?.seq ?? 0;
        }
        return jsonResponse(payload);
      }
      if (method === "POST" && path.endsWith("/seen")) {
        state.mission = { ...state.mission, needsAttention: false };
        return jsonResponse({ mission: state.mission });
      }
      const action = path.split("/").at(-1)!;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const result = options.onAction?.(action, body) ?? {
        mission: state.mission,
      };
      if (result.error) {
        return jsonResponse(
          { error: result.error, code: "MISSION_TEST" },
          result.status ?? 400,
        );
      }
      if (result.mission) state.mission = result.mission;
      return jsonResponse({ mission: state.mission });
    },
  );
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, state };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("MissionView — header and chat", () => {
  it("renders the mission, latest report, and message history, and clears seen", async () => {
    const { fetchMock } = stubMissionFetch({
      initial: mission({ needsAttention: true, currentActivity: "Using Etsy…" }),
      messages: [
        message({ id: "goal", seq: 1, role: "user", kind: "user_goal", content: "Create five drafts." }),
        message({ id: "work", seq: 2, content: "Working on it." }),
      ],
      report: {
        status: "continue",
        summary: "Two drafts created.",
        next_step: "Create three more.",
      },
    });
    const onMissionChanged = vi.fn();
    render(
      <MissionView
        missionId="m1"
        agents={[agent]}
        onMissionChanged={onMissionChanged}
      />,
    );

    expect(await screen.findByText("Mission: five drafts")).toBeTruthy();
    // The mount request asks for messages only; timeline events are PR 5's
    // Timeline tab, and re-adding them here would re-introduce the 200-event
    // page churn this poll deliberately avoids.
    expect(fetchMock).toHaveBeenCalledWith("/api/missions/m1?include=messages");
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes("timeline")),
    ).toBe(false);
    expect(screen.getByText("Running")).toBeTruthy();
    expect(screen.getByText(/Using Etsy/)).toBeTruthy();
    expect(screen.getByText(/Etsy Builder/)).toBeTruthy();
    expect(screen.getByText("3 / 100")).toBeTruthy();
    expect(screen.getByText("Two drafts created.")).toBeTruthy();
    expect(screen.getByText("Next: Create three more.")).toBeTruthy();
    expect(screen.getByText("Create five drafts.")).toBeTruthy();
    expect(screen.getByText("Working on it.")).toBeTruthy();

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/missions/m1/seen", {
        method: "POST",
      }),
    );
    await waitFor(() =>
      expect(onMissionChanged).toHaveBeenCalledWith(
        expect.objectContaining({ id: "m1", needsAttention: false }),
      ),
    );
  });

  it("polls with both cursors and merges only new messages", async () => {
    const first = message({ id: "msg-1", seq: 1, content: "First update." });
    const { fetchMock, state } = stubMissionFetch({
      initial: mission({ status: "queued", currentActivity: null }),
      messages: [first],
    });
    render(
      <MissionView missionId="m1" agents={[agent]} onMissionChanged={() => {}} />,
    );

    await waitFor(() => expect(screen.getByText("First update.")).toBeTruthy());
    const initialCalls = fetchMock.mock.calls.length;

    const second = message({ id: "msg-2", seq: 2, content: "Second update." });
    state.messages.push(second);
    // One real poll tick (the component's interval is 2s).
    await new Promise((resolve) => setTimeout(resolve, 2200));

    await waitFor(() => expect(screen.getByText("Second update.")).toBeTruthy());
    expect(fetchMock.mock.calls.length).toBeGreaterThan(initialCalls);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/missions/m1?include=messages&messagesAfter=1",
      expect.objectContaining({ signal: expect.anything() }),
    );
    // The first message is still rendered exactly once after the merge.
    expect(screen.getAllByText("First update.")).toHaveLength(1);
  });

  it("ignores a poll response older than the state on screen", async () => {
    const newer = mission({
      status: "running",
      updatedAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const stale = mission({
      status: "completed",
      updatedAt: new Date(Date.now() - 60_000).toISOString(),
    });
    let detailCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/missions/m1?")) {
        detailCalls += 1;
        return jsonResponse({
          mission: detailCalls === 1 ? newer : stale,
          latestCycle: null,
          latestReport: null,
          messages: [],
          messagesCursor: 0,
        });
      }
      return jsonResponse({ mission: newer });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <MissionView missionId="m1" agents={[agent]} onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");
    expect(screen.getByText("Running")).toBeTruthy();

    await new Promise((resolve) => setTimeout(resolve, 2200));
    // The stale "completed" payload must not rewind the header or stop the
    // poll timer that is still driving a running mission.
    expect(screen.getByText("Running")).toBeTruthy();
    expect(screen.queryByText("Completed")).toBeNull();
    expect(detailCalls).toBeGreaterThanOrEqual(2);
  }, 10_000);

  it("does not poll once the mission is terminal", async () => {
    const { fetchMock } = stubMissionFetch({
      initial: mission({ status: "completed" }),
      messages: [message({ content: "All done." })],
    });
    render(
      <MissionView missionId="m1" agents={[agent]} onMissionChanged={() => {}} />,
    );
    await waitFor(() => expect(screen.getByText("All done.")).toBeTruthy());
    const calls = fetchMock.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 2200));
    expect(fetchMock.mock.calls.length).toBe(calls);
  });

  it("steers a running mission with the interrupt flag", async () => {
    const { fetchMock } = stubMissionFetch({
      initial: mission({ status: "running" }),
    });
    render(
      <MissionView missionId="m1" agents={[agent]} onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");

    const textarea = screen.getByLabelText("Message the mission");
    fireEvent.change(textarea, { target: { value: "Use the blue template." } });
    fireEvent.click(screen.getByLabelText("Interrupt now"));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/missions/m1/steer",
        expect.objectContaining({ method: "POST" }),
      ),
    );
    const call = fetchMock.mock.calls.find(
      (candidate) => candidate[0] === "/api/missions/m1/steer",
    )!;
    expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({
      message: "Use the blue template.",
      interrupt: true,
    });
    await waitFor(() =>
      expect((textarea as HTMLTextAreaElement).value).toBe(""),
    );
  });

  it("sends a completed mission's message as a reopen", async () => {
    const { fetchMock } = stubMissionFetch({
      initial: mission({ status: "completed" }),
    });
    render(
      <MissionView missionId="m1" agents={[agent]} onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");
    expect(screen.getByText(/Finished/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Message the mission"), {
      target: { value: "Add two more drafts." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send & reopen" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/missions/m1/reopen",
        expect.objectContaining({ method: "POST" }),
      ),
    );
    const call = fetchMock.mock.calls.find(
      (candidate) => candidate[0] === "/api/missions/m1/reopen",
    )!;
    expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({
      message: "Add two more drafts.",
    });
  });

  it("pauses and resumes through the header controls", async () => {
    const { fetchMock } = stubMissionFetch({
      initial: mission({ status: "queued" }),
      onAction: (action) =>
        action === "pause"
          ? { mission: mission({ status: "paused", pausedReason: "user" }) }
          : { mission: mission({ status: "queued" }) },
    });
    render(
      <MissionView missionId="m1" agents={[agent]} onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");

    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/missions/m1/pause",
        expect.objectContaining({ method: "POST" }),
      ),
    );
    const resume = await screen.findByRole("button", { name: "Resume" });
    fireEvent.click(resume);
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/missions/m1/resume",
        expect.objectContaining({ method: "POST" }),
      ),
    );
  });

  it("confirms before stopping a mission", async () => {
    const { fetchMock } = stubMissionFetch({
      initial: mission({ status: "queued" }),
      onAction: (action) =>
        action === "stop"
          ? { mission: mission({ status: "cancelled" }) }
          : { mission: mission({ status: "queued" }) },
    });
    render(
      <MissionView missionId="m1" agents={[agent]} onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");

    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    const dialog = screen.getByRole("dialog", {
      name: /Stop mission "Mission: five drafts"/,
    });
    expect(fetchMock).not.toHaveBeenCalledWith(
      "/api/missions/m1/stop",
      expect.anything(),
    );

    fireEvent.click(within(dialog).getByRole("button", { name: "Stop mission" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/missions/m1/stop",
        expect.objectContaining({ method: "POST" }),
      ),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("stops polling and surfaces the error when the mission disappears", async () => {
    let detailCalls = 0;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/missions/m1")) {
          detailCalls += 1;
          if (detailCalls === 1) {
            return jsonResponse({
              mission: mission({ status: "running" }),
              latestCycle: null,
              latestReport: null,
              messages: [],
              messagesCursor: 0,
            });
          }
          return jsonResponse({ error: "Mission not found" }, 404);
        }
        return jsonResponse({ mission: mission({ status: "running" }) });
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    render(
      <MissionView missionId="m1" agents={[agent]} onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");
    expect(
      await screen.findByText("Mission not found", {}, { timeout: 3000 }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();

    // The interval must stop after the terminal status — no request storm
    // against a mission that no longer exists.
    const callsAfterError = detailCalls;
    await new Promise((resolve) => setTimeout(resolve, 2200));
    expect(detailCalls).toBe(callsAfterError);
  }, 10_000);

  it("offers Retry instead of a composer for a failed mission", async () => {
    const { fetchMock } = stubMissionFetch({
      initial: mission({ status: "failed" }),
    });
    render(
      <MissionView missionId="m1" agents={[agent]} onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");
    expect(
      screen.getByText(/This mission stopped after an error/),
    ).toBeTruthy();
    expect(screen.queryByLabelText("Message the mission")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/missions/m1/retry",
        expect.objectContaining({ method: "POST" }),
      ),
    );
  });

  it("leaves Enter to the browser on a coarse pointer and sends on a fine pointer", async () => {
    let coarse = true;
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: coarse && query === "(pointer: coarse)",
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    const { fetchMock } = stubMissionFetch({
      initial: mission({ status: "running" }),
    });
    render(
      <MissionView missionId="m1" agents={[agent]} onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");
    const textarea = screen.getByLabelText("Message the mission");
    fireEvent.change(textarea, { target: { value: "Use blue." } });

    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(fetchMock).not.toHaveBeenCalledWith(
      "/api/missions/m1/steer",
      expect.anything(),
    );

    coarse = false;
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/missions/m1/steer",
        expect.objectContaining({ method: "POST" }),
      ),
    );
  });

  it("shows the server error when the mission cannot load", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({ error: "Mission not found" }, 404),
      ),
    );
    render(
      <MissionView missionId="missing" agents={[agent]} onMissionChanged={() => {}} />,
    );
    expect(await screen.findByText("Mission not found")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
  });
});
