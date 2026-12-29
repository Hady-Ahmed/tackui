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
import type {
  MissionDetailResponse,
  PublicMission,
  PublicMissionBlocker,
  PublicMissionEvent,
  PublicMissionMessage,
} from "@/lib/missions/public";
import type { MissionDossier } from "@/lib/missions/types";
import type { PublicArtifact } from "@/lib/storage/public";
import { MissionView } from "./mission-view";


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
    model: { provider: "openai", id: "gpt-4o" }, tools: [], ownerAlerts: false,
    threadId: "t1",
    title: "Mission: five drafts",
    goal: "Create five drafts.",
    successCriteria: null,
    constraints: null,
    status: "running",
    pausedReason: null,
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

function event(overrides: Partial<PublicMissionEvent> = {}): PublicMissionEvent {
  return {
    id: 1,
    cycleId: null,
    type: "mission_created",
    payload: {},
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function blocker(
  overrides: Partial<PublicMissionBlocker> = {},
): PublicMissionBlocker {
  return {
    id: "b1",
    kind: "input",
    status: "open",
    title: "Mission needs you",
    detail: "The agent needs a shop name.",
    payload: {
      request: {
        questions: [{ key: "shop_name", label: "Shop name", type: "text" }],
      },
    },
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
  events?: PublicMissionEvent[];
  dossier?: MissionDossier;
  report?: unknown;
  heartbeatAt?: string | null;
  leaseStaleAfterMs?: number;
  blocker?: PublicMissionBlocker | null;
  artifacts?: PublicArtifact[];
  latestCycle?: MissionDetailResponse["latestCycle"];
  onAction?: (
    action: string,
    body: unknown,
    state: {
      mission: PublicMission;
      messages: PublicMissionMessage[];
      events: PublicMissionEvent[];
      blocker: PublicMissionBlocker | null;
    },
  ) => ActionResult;
}) {
  const state = {
    mission: options.initial,
    messages: [...(options.messages ?? [])],
    events: [...(options.events ?? [])],
    blocker: options.blocker ?? null,
  };
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const path = url.split("?")[0]!;
      if (method === "GET" && path === `/api/missions/${state.mission.id}`) {
        const params = new URL(url, "http://localhost").searchParams;
        const payload: MissionDetailResponse = {
          mission: {
            ...state.mission,
            dossier: options.dossier ?? DOSSIER,
            leaseHeartbeatAt: options.heartbeatAt ?? null,
          },
          latestCycle: options.latestCycle ?? null,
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
          blocker: state.blocker,
          leaseStaleAfterMs: options.leaseStaleAfterMs,
        };
        if (params.get("include")?.includes("messages")) {
          const afterRaw = params.get("messagesAfter");
          if (afterRaw === null) {
            const page = state.messages.slice(-50);
            payload.messages = page;
            payload.messagesCursor = page.at(-1)?.seq ?? 0;
            payload.messagesHasMore = state.messages.length > 50;
          } else {
            const after = Number(afterRaw);
            const page = state.messages.filter((item) => item.seq > after);
            payload.messages = page;
            payload.messagesCursor =
              page.at(-1)?.seq ?? after;
          }
        }
        if (params.get("include")?.includes("timeline")) {
          const after = Number(params.get("after") ?? 0);
          payload.timeline = state.events.filter((event) => event.id > after);
        }
        return jsonResponse(payload);
      }
      if (
        method === "GET" &&
        path === `/api/missions/${state.mission.id}/timeline`
      ) {
        const params = new URL(url, "http://localhost").searchParams;
        const beforeRaw = params.get("before");
        const before =
          beforeRaw === null || beforeRaw === "" ? null : Number(beforeRaw);
        const sorted = [...state.events]
          .filter((item) => before === null || item.id < before)
          .sort((a, b) => b.id - a.id);
        return jsonResponse({ events: sorted.slice(0, 200) });
      }
      if (
        method === "GET" &&
        path === `/api/missions/${state.mission.id}/artifacts`
      ) {
        return jsonResponse(options.artifacts ?? []);
      }
      if (method === "GET" && path === `/api/missions/${state.mission.id}/triggers`) {
        return jsonResponse({ triggers: [] });
      }
      if (
        method === "GET" &&
        path === `/api/missions/${state.mission.id}/messages`
      ) {
        const params = new URL(url, "http://localhost").searchParams;
        const before = params.get("before");
        const limit = Number(params.get("limit") ?? 50);
        const cutoff = before
          ? state.messages.findIndex((item) => item.id === before)
          : state.messages.length;
        const end = cutoff === -1 ? state.messages.length : cutoff;
        const start = Math.max(0, end - limit);
        return jsonResponse({
          messages: state.messages.slice(start, end),
          hasMore: start > 0,
        });
      }
      if (method === "POST" && path.endsWith("/seen")) {
        state.mission = { ...state.mission, needsAttention: false };
        return jsonResponse({ mission: state.mission });
      }
      if (method === "PATCH" && path === `/api/missions/${state.mission.id}`) {
        const body = JSON.parse(String(init?.body)) as {
          title?: string;
          emailNotifications?: boolean;
          ownerAlerts?: boolean;
          schedule?: PublicMission["schedule"];
          constraints?: string | null;
        };
        state.mission = {
          ...state.mission,
          ...(body.constraints !== undefined ? { constraints: body.constraints } : {}),
          ...(body.schedule !== undefined ? { schedule: body.schedule } : {}),
          ...(body.title !== undefined ? { title: body.title } : {}),
          emailNotifications:
            body.emailNotifications ?? state.mission.emailNotifications,
          ownerAlerts: body.ownerAlerts ?? state.mission.ownerAlerts,
        };
        return jsonResponse({ mission: state.mission });
      }
      if (method === "DELETE" && path === `/api/missions/${state.mission.id}`) {
        return jsonResponse(null, 204);
      }
      const action = path.split("/").at(-1)!;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (action === "resolve" && state.blocker) {
        state.blocker = null;
        state.mission = {
          ...state.mission,
          status: "queued",
          needsAttention: false,
          updatedAt: new Date(Date.now() + 1000).toISOString(),
        };
      }
      const result = options.onAction?.(action, body, state) ?? {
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
  it("asks the owner to verify tool effects before retrying", async () => {
    const { fetchMock } = stubMissionFetch({
      initial: mission({
        status: "paused", pausedReason: "failures",
        recoveryReview: { id: "first-review", cycleId: "cycle-review", reason: "tool_effects", tools: ["update_listing"] },
      }),
      onAction: (action, _body, state) => ({
        mission: action === "recovery"
          ? { ...state.mission, status: "queued", recoveryReview: null, updatedAt: new Date().toISOString() }
          : state.mission,
      }),
    });
    render(<MissionView missionId="m1" onMissionChanged={vi.fn()} />);
    expect(await screen.findByText("Mission needs a recovery review")).toBeTruthy();
    expect(screen.getByText(/Waiting for a recovery review/)).toBeTruthy();
    expect(screen.getByText(/update_listing/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
    const confirm = screen.getByRole("button", { name: "Confirm recovery review" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: "Recovery notes" }), { target: { value: "Listing update already applied." } });
    fireEvent.click(confirm);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/missions/m1/recovery",
      expect.objectContaining({ body: JSON.stringify({ reviewId: "first-review", note: "Listing update already applied." }) }),
    ));
    await waitFor(() => expect(screen.queryByText("Mission needs a recovery review")).toBeNull());
  });

  it("shows the checkpoint during takeover and returns the owner's notes with the current request", async () => {
    const takeover = { requestedAt: "2026-12-20T19:00:00.000Z", activity: "Saving a draft…" };
    const { fetchMock } = stubMissionFetch({
      initial: mission({ status: "waiting" }),
      dossier: { ...DOSSIER, notes: "Draft 123 is ready.", lastReport: { status: "wait", summary: "Saved listing images." } },
      onAction: (action, body, state) => {
        if (action === "takeover") return {
          mission: { ...state.mission, status: "paused", takeover, updatedAt: new Date().toISOString() },
        };
        if (action === "return") {
          expect(body).toEqual({ note: "I corrected the images.", requestedAt: takeover.requestedAt });
          return { mission: { ...state.mission, status: "queued", takeover: null, updatedAt: new Date().toISOString() } };
        }
        return { mission: state.mission };
      },
    });
    render(<MissionView missionId="m1" onMissionChanged={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Take over" }));
    expect(await screen.findByText("Last saved checkpoint")).toBeTruthy();
    expect(screen.getByText("Draft 123 is ready.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();

    fireEvent.change(screen.getByRole("textbox", { name: "Handoff notes" }), { target: { value: "I corrected the images." } });
    fireEvent.click(screen.getByRole("button", { name: "Hand back to agent" }));
    await waitFor(() => expect(screen.queryByText("Last saved checkpoint")).toBeNull());
    expect(fetchMock).toHaveBeenCalledWith("/api/missions/m1/takeover/return", expect.objectContaining({ method: "POST" }));
  });

  it("labels important alerts and renders their content as plain text", async () => {
    stubMissionFetch({
      initial: mission({ needsAttention: true, hasUnreadAlert: true }),
      messages: [message({
        kind: "alert",
        content: "Inventory is low. [Untrusted link](https://example.test)",
      })],
    });
    render(<MissionView missionId="m1" onMissionChanged={vi.fn()} />);
    expect(await screen.findByText("Important update")).toBeTruthy();
    expect(screen.getByText("Inventory is low. [Untrusted link](https://example.test)")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Untrusted link" })).toBeNull();
  });

  it("renders the mission and message history, and clears seen", async () => {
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

        onMissionChanged={onMissionChanged}
      />,
    );

    expect(await screen.findByText("Mission: five drafts")).toBeTruthy();
    // Opening Chat loads the conversation. Timeline loads on demand.
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/missions/m1?include=messages",
      expect.objectContaining({ signal: expect.anything() }),
    );
    expect(fetchMock).not.toHaveBeenCalledWith(
      "/api/missions/m1/timeline?order=desc",
      expect.objectContaining({ signal: expect.anything() }),
    );
    expect(screen.getByText("Running")).toBeTruthy();
    expect(screen.getAllByText(/Using Etsy/).length).toBeGreaterThan(0);
    expect(screen.getByText(/gpt-4o/)).toBeTruthy();
    // The report lands in the chat thread as the worker's settlement message;
    // the header does not duplicate it.
    expect(screen.queryByText("Latest report")).toBeNull();
    expect(screen.queryByText("Two drafts created.")).toBeNull();
    expect(screen.getByText("Create five drafts.")).toBeTruthy();
    expect(screen.getByText("Working on it.")).toBeTruthy();

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/missions/m1/seen",
        expect.objectContaining({ method: "POST" }),
      ),
    );
    await waitFor(() =>
      expect(onMissionChanged).toHaveBeenCalledWith(
        expect.objectContaining({ id: "m1", needsAttention: false }),
      ),
    );
  });

  it("loads earlier messages when history spans multiple pages", async () => {
    const history = Array.from({ length: 60 }, (_, index) =>
      message({
        id: `m-${index + 1}`,
        seq: index + 1,
        content: `Message ${index + 1}`,
      }),
    );
    const { fetchMock } = stubMissionFetch({
      initial: mission({ status: "completed" }),
      messages: history,
    });
    render(
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
    );
    await screen.findByText("Message 60");
    expect(screen.queryByText("Message 1")).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: "Load earlier messages" }),
    );
    expect(await screen.findByText("Message 1")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/missions/m1/messages?before=m-11&limit=50",
      expect.objectContaining({ signal: expect.anything() }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Load earlier messages" }),
      ).toBeNull(),
    );
  });

  it("renders markdown in mission messages", async () => {
    stubMissionFetch({
      initial: mission({ status: "completed" }),
      messages: [
        message({
          content: "**bold** and [link](https://example.com)",
        }),
      ],
    });
    render(
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
    );
    expect(await screen.findByText("bold")).toBeTruthy();
    const link = screen.getByRole("link", { name: "link" });
    expect(link.getAttribute("href")).toBe("https://example.com");
  });

  it("keeps a task request and the composer available during independent work", async () => {
    stubMissionFetch({
      initial: mission({ status: "running" }),
      blocker: blocker({ payload: { ...blocker().payload, taskId: 4 } }),
    });
    render(<MissionView missionId="m1" onMissionChanged={() => {}} />);
    expect(await screen.findByText(/Task #4 needs your input. Other work can continue/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send answers" })).toBeTruthy();
    expect(document.querySelector("textarea:not([disabled])")).toBeTruthy();
  });

  it("renders the open blocker above the chat and clears it on resolve", async () => {
    const { fetchMock } = stubMissionFetch({
      initial: mission({ status: "blocked", needsAttention: true }),
      blocker: blocker(),
    });
    const onMissionChanged = vi.fn();
    render(
      <MissionView
        missionId="m1"

        onMissionChanged={onMissionChanged}
      />,
    );

    expect(
      await screen.findByRole("region", {
        name: "Mission blocker: Mission needs you",
      }),
    ).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Shop name"), {
      target: { value: "Copper & Pine" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send answers" }));

    await waitFor(() =>
      expect(onMissionChanged).toHaveBeenCalledWith(
        expect.objectContaining({ id: "m1", status: "queued" }),
      ),
    );
    const resolveCall = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith("/blockers/b1/resolve"),
    );
    expect(resolveCall).toBeTruthy();
    expect(JSON.parse(String(resolveCall?.[1]?.body))).toEqual({
      resolution: { values: { shop_name: "Copper & Pine" } },
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("region", {
          name: "Mission blocker: Mission needs you",
        }),
      ).toBeNull(),
    );
  });

  it("shows live status in Chat and opens tool activity in Timeline", async () => {
    const { state } = stubMissionFetch({
      initial: mission({
        status: "running",
        currentActivity: "Using etsy…",
      }),
      events: [
        event({
          id: 1,
          cycleId: "c1",
          type: "tool_call",
          payload: {
            name: "create_draft_listing",
            args: '{"title":"Sunset print"}',
            toolCallId: "call-1",
          },
        }),
        event({
          id: 2,
          cycleId: "c1",
          type: "artifact_saved",
          payload: { artifactId: "art-1", name: "sunset.png" },
        }),
      ],
    });
    render(
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
    );

    const activity = await screen.findByRole("status", {
      name: "Mission activity",
    });
    expect(within(activity).getByText("Using etsy…")).toBeTruthy();
    expect(within(activity).queryByText(/Tool call|Sunset print|Artifact saved/)).toBeNull();

    state.mission = mission({
      status: "running",
      currentActivity: "Thinking…",
      updatedAt: new Date(Date.now() + 1000).toISOString(),
    });
    await waitFor(
      () =>
        expect(
          within(
            screen.getByRole("status", { name: "Mission activity" }),
          ).getByText("Thinking…"),
        ).toBeTruthy(),
      { timeout: 5_000 },
    );
    fireEvent.click(within(activity).getByRole("button", { name: "View timeline" }));
    const timeline = screen.getByRole("tabpanel", { name: "Timeline" });
    expect(await within(timeline).findByText("Create draft listing")).toBeTruthy();
    expect(within(timeline).getByText("Artifact saved")).toBeTruthy();
  }, 10_000);

  it("shows a queued mission's scheduled next cycle in Chat", async () => {
    stubMissionFetch({
      initial: mission({
        status: "queued",
        currentActivity: null,
        nextWakeAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      }),
    });
    render(
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
    );

    const activity = await screen.findByRole("status", {
      name: "Mission activity",
    });
    expect(within(activity).getByText(/Next cycle in/)).toBeTruthy();
    expect(
      within(activity).getByText(/wakes on its own/),
    ).toBeTruthy();
  });

  it("shows one retry notice and keeps technical details in Timeline", async () => {
    const error = "The agent ended without a valid mission_report.";
    const endedAt = new Date().toISOString();
    stubMissionFetch({
      initial: mission({ status: "queued", consecutiveFailures: 1 }),
      latestCycle: {
        id: "c1", seq: 1, status: "failed", wakeReason: "create", startedAt: endedAt, endedAt, report: null,
      },
      messages: [message({ role: "system", kind: "system", content: `Cycle failed: ${error}` })],
      events: [
        event({ id: 1, cycleId: "c1", type: "tool_result", payload: { result: "Raw failure details" } }),
        event({ id: 2, cycleId: "c1", type: "cycle_failed", payload: { error } }),
      ],
    });
    render(<MissionView missionId="m1" onMissionChanged={() => {}} />);

    const activity = await screen.findByRole("status", { name: "Mission activity" });
    expect(within(activity).getByText(/Last run failed\. Retrying in/)).toBeTruthy();
    expect(screen.queryByText(/Cycle failed:|Last activity|Next cycle in/)).toBeNull();
    expect(within(activity).queryByText("Tool result")).toBeNull();
    fireEvent.click(within(activity).getByRole("button", { name: "View timeline" }));
    const timeline = screen.getByRole("tabpanel", { name: "Timeline" });
    expect(await within(timeline).findByText(error)).toBeTruthy();
  });

  it("pauses the composer while a blocker is open and shows the queued state on resolve", async () => {
    const { fetchMock } = stubMissionFetch({
      initial: mission({ status: "blocked", needsAttention: true }),
      blocker: blocker(),
      onAction: (action, _body, state) =>
        action === "resolve"
          ? {
              mission: {
                ...state.mission,
                status: "queued",
                nextWakeAt: new Date(Date.now() - 1000).toISOString(),
              },
            }
          : { mission: state.mission },
    });
    render(
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
    );

    const notice = await screen.findByText("This mission is waiting for you.");
    const noticeBox = notice.closest('[role="status"]');
    expect(noticeBox?.textContent).toContain(
      "Answer the questions in the card above",
    );
    expect(screen.queryByLabelText("Message the mission")).toBeNull();

    fireEvent.change(screen.getByLabelText("Shop name"), {
      target: { value: "Copper & Pine" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send answers" }));

    await waitFor(() =>
      expect(
        screen.getByText("Queued — starting as soon as a worker is free"),
      ).toBeTruthy(),
    );
    expect(
      fetchMock.mock.calls.some(([url]) =>
        String(url).includes("/blockers/b1/resolve"),
      ),
    ).toBe(true);
  });

  it("polls with both cursors and merges only new messages", async () => {
    const first = message({ id: "msg-1", seq: 1, content: "First update." });
    const { fetchMock, state } = stubMissionFetch({
      initial: mission({ status: "queued", currentActivity: null }),
      messages: [first],
    });
    render(
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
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

  it("clears needs_attention when a mission completes while open", async () => {
    const { fetchMock, state } = stubMissionFetch({
      initial: mission({ status: "running", needsAttention: false }),
    });
    const onMissionChanged = vi.fn();
    render(
      <MissionView
        missionId="m1"

        onMissionChanged={onMissionChanged}
      />,
    );
    await screen.findByText("Mission: five drafts");
    expect(fetchMock).not.toHaveBeenCalledWith(
      "/api/missions/m1/seen",
      expect.anything(),
    );

    // The worker finishes the cycle while the user is watching: the poll
    // delivers the completed + needs-attention state, and the open view must
    // clear the badge rather than leaving the stale "Needs you" dot behind.
    state.mission = mission({
      status: "completed",
      needsAttention: true,
      updatedAt: new Date(Date.now() + 1000).toISOString(),
    });

    await waitFor(() => expect(screen.getByText("Completed")).toBeTruthy(), {
      timeout: 5_000,
    });
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/missions/m1/seen",
        expect.objectContaining({ method: "POST" }),
      ),
    );
    await waitFor(() =>
      expect(onMissionChanged).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "m1",
          status: "completed",
          needsAttention: false,
        }),
      ),
    );
  }, 10_000);

  it("shows a steer sent to a blocked mission immediately and keeps polling", async () => {
    const first = message({ id: "msg-1", seq: 1, content: "Needs the tool." });
    const { fetchMock } = stubMissionFetch({
      initial: mission({ status: "blocked" }),
      messages: [first],
      onAction: (action, body, state) => {
        if (action === "steer") {
          const content = (body as { message?: string }).message ?? "";
          state.messages.push(
            message({
              id: "msg-user",
              seq: 2,
              role: "user",
              kind: "steer",
              content,
            }),
          );
        }
        return { mission: state.mission };
      },
    });
    render(
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
    );
    await waitFor(() => expect(screen.getByText("Needs the tool.")).toBeTruthy());

    fireEvent.change(screen.getByLabelText("Message the mission"), {
      target: { value: "ive added the tool" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    // The post-send refresh must include messages; otherwise a blocked
    // mission's stopped poll left the message invisible until remount.
    await waitFor(() =>
      expect(screen.getByText("ive added the tool")).toBeTruthy(),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/missions/m1?include=messages&messagesAfter=1",
      expect.objectContaining({ signal: expect.anything() }),
    );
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
        const first = detailCalls === 1;
        return jsonResponse({
          mission: first ? newer : stale,
          latestCycle: null,
          latestReport: null,
          messages: first
            ? [message({ id: "msg-3", seq: 3, content: "Newest." })]
            : [],
          // A stale response that reports a lower cursor must not rewind the
          // request cursor: later polls still ask for messages after 3.
          messagesCursor: first ? 3 : 1,
        });
      }
      return jsonResponse({ mission: newer });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");
    expect(screen.getByText("Running")).toBeTruthy();

    await waitFor(() => expect(detailCalls).toBeGreaterThanOrEqual(3), {
      timeout: 6_000,
    });
    // The stale "completed" payload must not rewind the header or the
    // cursor; the poll timer keeps driving the running mission.
    expect(screen.getByText("Running")).toBeTruthy();
    expect(screen.queryByText("Completed")).toBeNull();
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls.every((url) => !url.includes("messagesAfter=1"))).toBe(true);
    expect(urls.at(-1)).toContain("messagesAfter=3");
  }, 10_000);

  it("does not poll once the mission is terminal", async () => {
    const { fetchMock } = stubMissionFetch({
      initial: mission({ status: "completed" }),
      messages: [message({ content: "All done." })],
    });
    render(
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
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
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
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
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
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
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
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
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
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
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");
    expect(
      await screen.findByText("Mission not found", {}, { timeout: 3000 }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();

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
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");
    expect(
      screen.getByText(/Retry from the header to continue/),
    ).toBeTruthy();
    expect(screen.getByText(/stopped after an error/)).toBeTruthy();
    expect(screen.queryByLabelText("Message the mission")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/missions/m1/retry",
        expect.objectContaining({ method: "POST" }),
      ),
    );
  });

  it("offers retry after a Mission fails", async () => {
    stubMissionFetch({
      initial: mission({ status: "failed" }),
    });
    render(
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");
    expect(screen.getByText(/stopped after an error/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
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
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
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
      <MissionView missionId="missing" onMissionChanged={() => {}} />,
    );
    expect(await screen.findByText("Mission not found")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("toggles email updates through the settings PATCH", async () => {
    const { fetchMock, state } = stubMissionFetch({
      initial: mission({ emailNotifications: false }),
    });
    const onMissionChanged = vi.fn();
    render(
      <MissionView
        missionId="m1"

        onMissionChanged={onMissionChanged}
      />,
    );

    const toggle = await screen.findByRole("button", {
      name: "Email updates off",
    });
    fireEvent.click(toggle);

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/missions/m1",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ emailNotifications: true }),
        }),
      ),
    );
    await waitFor(() => expect(state.mission.emailNotifications).toBe(true));
    expect(onMissionChanged).toHaveBeenCalledWith(
      expect.objectContaining({ emailNotifications: true }),
    );
  });
});

describe("MissionView — supervision tabs", () => {
  it("renders the plan, constraints, and dossier decisions", async () => {
    stubMissionFetch({
      initial: mission({
        successCriteria: "Five published drafts.",
        constraints: "Never publish without approval.",
        plan: [
          { step: "Draft listings", status: "done" },
          { step: "Upload images", status: "doing" },
        ],
      }),
      dossier: {
        ...DOSSIER,
        decisions: [
          { at: new Date().toISOString(), text: "Use the blue template." },
        ],
        notes: "The shop is seasonal.",
      },
    });
    render(
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");

    fireEvent.click(screen.getByRole("tab", { name: "Plan" }));
    expect(screen.getByText("Five published drafts.")).toBeTruthy();
    expect(screen.getByText("Never publish without approval.")).toBeTruthy();
    expect(screen.getByText("Draft listings")).toBeTruthy();
    expect(screen.getByText("Upload images")).toBeTruthy();
    expect(screen.getByText("Use the blue template.")).toBeTruthy();
    expect(screen.getByText("The shop is seasonal.")).toBeTruthy();
    // The chat pane stays mounted to preserve scroll/draft state, but is
    // hidden while another tab is selected.
    expect(
      screen
        .getByLabelText("Message the mission")
        .closest("#mission-panel-chat")
        ?.hasAttribute("hidden"),
    ).toBe(true);
  });

  it("points a blocked mission back to the Chat tab", async () => {
    stubMissionFetch({
      initial: mission({ status: "blocked", needsAttention: true }),
    });
    render(
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");
    expect(screen.getByText(/waiting on you/)).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Plan" }));
    fireEvent.click(screen.getByRole("button", { name: "Open chat" }));
    expect(screen.getByLabelText("Message the mission")).toBeTruthy();
  });

  it("previews image artifacts and links downloads", async () => {
    stubMissionFetch({
      initial: mission(),
      artifacts: [
        {
          id: "artifact-1",
          name: "draft.png",
          mime: "image/png",
          size: 2048,
          cycleId: "cycle-1234",
          metadata: {},
          createdAt: new Date().toISOString(),
        },
      ],
    });
    render(
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");

    fireEvent.click(screen.getByRole("tab", { name: "Artifacts" }));
    const preview = await screen.findByRole("button", { name: "Preview draft.png" });
    expect(preview.querySelector("img")?.getAttribute("src")).toBe(
      "/api/artifacts/artifact-1",
    );
    const download = screen.getByRole("link", { name: "Download draft.png" });
    expect(download.getAttribute("href")).toBe("/api/artifacts/artifact-1?download=1");
    expect(download.getAttribute("download")).toBe("draft.png");
    expect(screen.getByText(/image\/png/)).toBeTruthy();
    expect(screen.getByText(/2\.0 KB/)).toBeTruthy();
    expect(screen.getByText(/cycle cycle-12/)).toBeTruthy();
  });

  it("links the latest report's artifacts into the Artifacts tab", async () => {
    stubMissionFetch({
      initial: mission({ status: "completed" }),
      report: { summary: "Saved two images.", artifacts: ["a1", "a2"] },
      artifacts: [
        {
          id: "a1",
          name: "one.png",
          mime: "image/png",
          size: 10,
          cycleId: null,
          metadata: {},
          createdAt: new Date().toISOString(),
        },
      ],
    });
    render(
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");

    fireEvent.click(await screen.findByRole("button", { name: "View 2 artifacts" }));
    expect(await screen.findByRole("button", { name: "Preview one.png" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Artifacts" }).getAttribute("aria-selected")).toBe(
      "true",
    );
  });

  it("seeds the timeline newest-first and polls forward from the newest id", async () => {
    const created = event({ id: 1, type: "mission_created" });
    const tool = event({
      id: 2,
      cycleId: "c1",
      type: "tool_call",
      payload: {
        name: "mission_report",
        args: '{"summary":"two drafts"}',
        apiKey: "sk-live",
      },
    });
    const { fetchMock, state } = stubMissionFetch({
      initial: mission({ status: "running" }),
      events: [created, tool],
    });
    render(
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");

    fireEvent.click(screen.getByRole("tab", { name: "Timeline" }));
    const timelinePanel = screen.getByRole("tabpanel", { name: "Timeline" });
    expect(
      await within(timelinePanel).findByText("Mission report"),
    ).toBeTruthy();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/missions/m1/timeline?order=desc",
      expect.objectContaining({ signal: expect.anything() }),
    ));
    const labels = within(timelinePanel)
      .getAllByText(/Mission report|Mission created/)
      .map((node) => node.textContent);
    expect(labels).toEqual(["Mission report", "Mission created"]);
    // The payload is redacted before it reaches the DOM, even while the
    // native disclosure is closed.
    expect(screen.getByText(/"apiKey": "\[redacted\]"/)).toBeTruthy();

    state.events.push(
      event({ id: 3, type: "report_received", payload: { status: "continue" } }),
    );
    await waitFor(
      () =>
        expect(fetchMock).toHaveBeenCalledWith(
          "/api/missions/m1?include=timeline,messages&after=2&messagesAfter=0",
          expect.objectContaining({ signal: expect.anything() }),
        ),
      { timeout: 4_000 },
    );
    expect(
      await within(
        screen.getByRole("tabpanel", { name: "Timeline" }),
      ).findByText("report_received"),
    ).toBeTruthy();
  }, 10_000);

  it("loads older timeline events with the before cursor", async () => {
    const events = Array.from({ length: 205 }, (_, index) =>
      event({
        id: index + 1,
        type: index === 0 ? "run_error" : "tool_call",
        payload:
          index === 0
            ? { message: "oldest event" }
            : { name: `tool_${index + 1}` },
      }),
    );
    const { fetchMock } = stubMissionFetch({
      initial: mission({ status: "completed" }),
      events,
    });
    render(
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");
    fireEvent.click(screen.getByRole("tab", { name: "Timeline" }));

    const loadOlder = await screen.findByRole("button", {
      name: "Load older events",
    });
    expect(screen.queryByText("oldest event")).toBeNull();

    fireEvent.click(loadOlder);
    expect(await screen.findByText("oldest event")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/missions/m1/timeline?order=desc&before=6",
      expect.objectContaining({ signal: expect.anything() }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Load older events" }),
      ).toBeNull(),
    );
  });

  it("recovers from a failed timeline seed with Retry", async () => {
    const { fetchMock } = stubMissionFetch({
      initial: mission({ status: "running" }),
      events: [event({ id: 1, type: "mission_created" })],
    });
    let timelineCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("/timeline?")) {
          timelineCalls += 1;
          if (timelineCalls === 1) return jsonResponse({ error: "boom" }, 500);
        }
        return fetchMock(input, init);
      }),
    );
    render(
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");

    fireEvent.click(screen.getByRole("tab", { name: "Timeline" }));
    expect(await screen.findByText("Couldn't load the timeline.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Mission created")).toBeTruthy();
    expect(timelineCalls).toBe(2);
  });

  it("shows that a free model retry needs no action and offers changing models", async () => {
    const retryAt = new Date(Date.now() + 30 * 60_000).toISOString();
    stubMissionFetch({
      initial: mission({
        status: "waiting", freeModelRetryAt: retryAt, nextWakeAt: retryAt,
        model: { provider: "openrouter-free", id: "openrouter/free" },
      }),
    });
    render(<MissionView missionId="m1" onMissionChanged={() => {}} />);
    expect(await screen.findByText(/This Mission will retry automatically/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Resume$/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Change model in Plan" }));
    expect(await screen.findByRole("heading", { name: "Model and tools" })).toBeTruthy();
  });

  it("points a free-model pause to Plan and keeps Resume available", async () => {
    stubMissionFetch({
      initial: mission({
        status: "paused", pausedReason: "free_model_limit",
        model: { provider: "openrouter-free", id: "openrouter/free" },
      }),
    });
    render(<MissionView missionId="m1" onMissionChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Change model in Plan" }));
    expect(await screen.findByRole("heading", { name: "Model and tools" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Edit setup" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Resume$/ })).toBeTruthy();
  });

  it("tops up the budget through the dialog", async () => {
    const { fetchMock } = stubMissionFetch({
      initial: mission({
        status: "paused",
        pausedReason: "budget",
        cyclesUsed: 100,
        maxCycles: 100,
      }),
    });
    render(
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");
    expect(screen.getByText(/cycle budget is exhausted/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Top up" }));
    const dialog = screen.getByRole("dialog", {
      name: /Top up budget for Mission: five drafts/,
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "+50" }));
    expect(within(dialog).getByText("New budget: 100 / 150")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Top up" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/missions/m1/budget",
        expect.objectContaining({ method: "POST" }),
      ),
    );
    const call = fetchMock.mock.calls.find(
      (candidate) => candidate[0] === "/api/missions/m1/budget",
    )!;
    expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({
      maxCycles: 150,
    });
  });

  it("renames a mission from the header", async () => {
    const { fetchMock, state } = stubMissionFetch({
      initial: mission({ status: "paused" }),
    });
    render(
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");
    fireEvent.click(
      screen.getByRole("button", { name: "Rename mission Mission: five drafts" }),
    );
    const input = screen.getByLabelText("Mission title");
    fireEvent.change(input, { target: { value: "Draft summer listings" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("heading", { name: "Draft summer listings" });
    expect(state.mission.title).toBe("Draft summer listings");
    const call = fetchMock.mock.calls.find(
      (candidate) => (candidate[1] as RequestInit | undefined)?.method === "PATCH",
    )!;
    expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({
      title: "Draft summer listings",
    });
  });

  it("deletes a mission after confirmation", async () => {
    const onMissionDeleted = vi.fn();
    const { fetchMock } = stubMissionFetch({
      initial: mission({ status: "completed" }),
    });
    render(
      <MissionView
        missionId="m1"

        onMissionChanged={() => {}}
        onMissionDeleted={onMissionDeleted}
      />,
    );
    await screen.findByText("Mission: five drafts");
    fireEvent.click(
      screen.getByRole("button", { name: "Delete mission Mission: five drafts" }),
    );
    expect(
      screen.getByRole("dialog", { name: 'Delete mission "Mission: five drafts"' }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete mission" }));
    await waitFor(() => expect(onMissionDeleted).toHaveBeenCalledWith("m1"));
    expect(
      fetchMock.mock.calls.some(
        (candidate) =>
          (candidate[1] as RequestInit | undefined)?.method === "DELETE",
      ),
    ).toBe(true);
  });

  it("does not delete a mission when the confirmation is cancelled", async () => {
    const onMissionDeleted = vi.fn();
    const { fetchMock } = stubMissionFetch({
      initial: mission({ status: "completed" }),
    });
    render(
      <MissionView
        missionId="m1"

        onMissionChanged={() => {}}
        onMissionDeleted={onMissionDeleted}
      />,
    );
    await screen.findByText("Mission: five drafts");
    fireEvent.click(
      screen.getByRole("button", { name: "Delete mission Mission: five drafts" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onMissionDeleted).not.toHaveBeenCalled();
    expect(
      fetchMock.mock.calls.some(
        (candidate) =>
          (candidate[1] as RequestInit | undefined)?.method === "DELETE",
      ),
    ).toBe(false);
  });

  it("uses the server-provided heartbeat staleness threshold", async () => {
    stubMissionFetch({
      initial: mission({ status: "running" }),
      heartbeatAt: new Date(Date.now() - 180_000).toISOString(),
      leaseStaleAfterMs: 300_000,
    });
    render(
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");
    expect(screen.queryByText(/temporarily unavailable/)).toBeNull();
  });

  it("warns when a running mission's worker heartbeat is stale", async () => {
    stubMissionFetch({
      initial: mission({ status: "running" }),
      heartbeatAt: new Date(Date.now() - 120_000).toISOString(),
    });
    render(
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");
    expect(screen.getByText(/worker is temporarily unavailable/)).toBeTruthy();
  });

  it("does not warn for a fresh worker heartbeat", async () => {
    stubMissionFetch({
      initial: mission({ status: "running" }),
      heartbeatAt: new Date().toISOString(),
    });
    render(
      <MissionView missionId="m1" onMissionChanged={() => {}} />,
    );
    await screen.findByText("Mission: five drafts");
    expect(screen.queryByText(/temporarily unavailable/)).toBeNull();
  });
});

it("changes a sleeping mission to weekly without starting a run", async () => {
  const { state } = stubMissionFetch({ initial: mission({
    status: "waiting", schedule: { frequency: "daily", time: "10:00", tz: "UTC" },
  }) });
  render(<MissionView missionId="m1" onMissionChanged={() => {}} />);
  fireEvent.click(await screen.findByRole("tab", { name: "Plan" }));
  const plan = screen.getByRole("tabpanel", { name: "Plan" });
  expect(within(plan).queryByText(/Check-in schedule|Early alerts|Run when something happens/i)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Mission settings" }));
  const settings = screen.getByRole("dialog", { name: "Mission settings" });
  expect(within(settings).getByText("Daily at 10:00 (UTC)")).toBeTruthy();
  expect(within(settings).getByText(/The agent checks in on this schedule/)).toBeTruthy();
  const triggers = within(settings).getByText("Run when something happens");
  expect(triggers.closest("details")?.open).toBe(false);
  const close = within(settings).getByRole("button", { name: "Close" });
  expect(document.activeElement).toBe(close);
  fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(triggers);
  fireEvent.keyDown(triggers, { key: "Tab" });
  expect(document.activeElement).toBe(close);
  fireEvent.click(triggers);
  expect(await within(settings).findByRole("button", { name: "Add webhook" })).toBeTruthy();
  fireEvent.click(within(settings).getByRole("button", { name: "Edit schedule" }));
  fireEvent.click(screen.getByRole("button", { name: "Weekly" }));
  fireEvent.change(screen.getByLabelText(/Day of week/), { target: { value: "3" } });
  fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));
  await within(settings).findByText("Every Wednesday at 10:00 (UTC)");
  fireEvent.click(within(settings).getByRole("button", { name: "Close" }));
  fireEvent.click(screen.getByRole("button", { name: "Add constraints" }));
  fireEvent.change(screen.getByLabelText("Instructions for every future run"), {
    target: { value: "Drafts only" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save constraints" }));
  await screen.findByRole("button", { name: "Edit constraints" });
  expect(state.mission.constraints).toBe("Drafts only");
  expect(state.mission.status).toBe("waiting");
});

it("explains the completed mission’s schedule and saves early alerts separately", async () => {
  const { fetchMock } = stubMissionFetch({ initial: mission({ status: "completed", schedule: null }) });
  render(<MissionView missionId="m1" onMissionChanged={() => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: "Mission settings" }));
  const settings = within(screen.getByRole("dialog", { name: "Mission settings" }));
  expect(settings.getByText("Until done")).toBeTruthy();
  expect(settings.getByText(/the goal is met/)).toBeTruthy();
  expect(settings.getByText(/After reopening it.*waiting, paused, or blocked/)).toBeTruthy();
  expect(settings.queryByRole("button", { name: "Edit schedule" })).toBeNull();

  const alerts = settings.getByRole<HTMLInputElement>("checkbox", { name: "Allow early alerts" });
  fireEvent.click(alerts);
  await waitFor(() => expect(alerts.checked).toBe(true));
  expect(fetchMock).toHaveBeenCalledWith("/api/missions/m1", expect.objectContaining({
    method: "PATCH", body: JSON.stringify({ ownerAlerts: true }),
  }));
  await waitFor(() => expect(alerts.disabled).toBe(false));
  fireEvent.click(settings.getByRole("button", { name: "Close" }));
  fireEvent.click(screen.getByRole("button", { name: "Mission settings" }));
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Allow early alerts" }).checked).toBe(true);
});

it("explains when schedule and early alerts can be edited during a run", async () => {
  stubMissionFetch({ initial: mission({ status: "running", schedule: null }) });
  render(<MissionView missionId="m1" onMissionChanged={() => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: "Mission settings" }));
  const settings = within(screen.getByRole("dialog", { name: "Mission settings" }));
  expect(settings.getByText(/edit the schedule when the mission is waiting, paused, or blocked/)).toBeTruthy();
  expect(settings.queryByRole("button", { name: "Edit schedule" })).toBeNull();
  expect(settings.getByRole<HTMLInputElement>("checkbox", { name: "Allow early alerts" }).disabled).toBe(true);
});

it("opens the schedule editor for a waiting mission without a schedule field", async () => {
  stubMissionFetch({ initial: mission({ status: "waiting" }) });
  render(<MissionView missionId="m1" onMissionChanged={() => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: "Mission settings" }));
  const settings = within(screen.getByRole("dialog", { name: "Mission settings" }));
  fireEvent.click(settings.getByRole("button", { name: "Edit schedule" }));
  expect(settings.getByRole("button", { name: "Until done", pressed: true })).toBeTruthy();
});

it("shows task progress and the next check-in in Chat, with the task list first in Plan", async () => {
  const work = new Date(Date.now() + 10 * 60000).toISOString();
  const checkIn = new Date(Date.now() + 3600000).toISOString();
  stubMissionFetch({
    initial: mission({
      status: "waiting", schedule: { frequency: "daily", time: "12:00", tz: "UTC" },
      nextWakeAt: work, workWakeAt: work, nextCheckInAt: checkIn,
      plan: [
        { id: 1, priority: "high", step: "Review inventory", status: "done" },
        { id: 2, priority: "medium", step: "Draft an update", status: "todo" },
        { id: 3, priority: "low", step: "Review archived stock", status: "cancelled", note: "Out of scope" },
      ],
    }),
    messages: [message({ kind: "check_in", content: "Four drafts this week" })],
  });
  render(<MissionView missionId="m1" onMissionChanged={() => {}} />);
  await screen.findByText(/Agent plans to work in/);
  const progress = screen.getByRole("region", { name: "Mission progress" });
  expect(within(progress).getByText("1 of 2 done")).toBeTruthy();
  expect(within(progress).getByText("Next check-in").nextElementSibling?.querySelector("time")?.dateTime).toBe(checkIn);
  expect(screen.queryByText("Cycles used")).toBeNull();
  expect(screen.getByText(/Scheduled check-in/)).toBeTruthy();
  expect(screen.getByText("Four drafts this week")).toBeTruthy();
  fireEvent.click(within(progress).getByRole("button", { name: "View plan" }));
  const plan = screen.getByRole("tabpanel", { name: "Plan" });
  expect(within(plan).getAllByRole("heading", { level: 2 })[0].textContent).toBe("Plan");
  expect(within(plan).getByText("3 of 100 cycles used")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Mission settings" }));
  const settings = screen.getByRole("dialog", { name: "Mission settings" });
  expect(within(settings).getByText("Agent’s next work session")).toBeTruthy();
  expect(within(settings).getByText("Your next check-in")).toBeTruthy();
});
