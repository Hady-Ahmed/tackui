// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { ChatShell } from "./chat-shell";
import { MobileAwareTextArea } from "./mobile-aware-textarea";
import type { PublicMission } from "@/lib/missions/public";

/**
 * Class-level pin for the mobile-viewport contract (#617/#618). jsdom has
 * no layout engine and cannot simulate Android Chromium's large-viewport
 * 100vh, so the regression signal is the shell's own height unit:
 * `h-dvh` tracks the visible viewport while `h-screen` (100vh) hides the
 * bottom of the composer behind the browser chrome.
 *
 * The chat root must also stay shrinkable (`min-h-0`): without it a flex
 * column refuses to go below its content height when the keyboard
 * shrinks the viewport.
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

const { chatProps } = vi.hoisted(() => ({
  chatProps: [] as Array<{
    className?: string;
    input?: { textArea?: unknown };
  }>,
}));

vi.mock("@copilotkit/react-core/v2", () => ({
  CopilotChat: (props: {
    className?: string;
    input?: { textArea?: unknown };
  }) => {
    chatProps.push(props);
    return <div data-testid="copilot-chat" className={props.className} />;
  },
  CopilotChatInput: { TextArea: () => null },
  useCopilotKit: () => ({
    copilotkit: { getAgent: () => null },
  }),
}));

vi.mock("./agent-sidebar", () => ({
  AgentSidebar: (props: {
    missionsEnabled: boolean;
    onSelectMission: (id: string) => void;
    onSelectAgent: (id: string) => void;
    onSelectThread: (id: string) => void;
    onNewChat: () => void;
    onNewMission: () => void;
  }) => (
    <aside>
      <span data-testid="missions-enabled">{String(props.missionsEnabled)}</span>
      <button
        type="button"
        data-testid="select-mission"
        onClick={() => props.onSelectMission("m1")}
      />
      <button
        type="button"
        data-testid="select-agent"
        onClick={() => props.onSelectAgent("agent-1")}
      />
      <button
        type="button"
        data-testid="select-thread"
        onClick={() => props.onSelectThread("thread-2")}
      />
      <button
        type="button"
        data-testid="new-chat"
        onClick={() => props.onNewChat()}
      />
      <button
        type="button"
        data-testid="new-mission"
        onClick={() => props.onNewMission()}
      />
    </aside>
  ),
}));

vi.mock("./missions/new-mission-dialog", () => ({
  NewMissionDialog: ({
    open,
    onCreated,
  }: {
    open: boolean;
    onCreated: (mission: { id: string }) => void;
    onClose: () => void;
  }) =>
    open ? (
      <div data-testid="new-mission-dialog">
        <button
          type="button"
          onClick={() => onCreated({ id: "m-created" })}
        >
          Mock create
        </button>
      </div>
    ) : null,
}));

vi.mock("./missions/mission-view", () => ({
  MissionView: ({
    missionId,
    onMissionDeleted,
  }: {
    missionId: string;
    onMissionDeleted?: (id: string) => void;
  }) => (
    <div>
      <div data-testid="mission-view">{missionId}</div>
      <button
        type="button"
        data-testid="delete-mission"
        onClick={() => onMissionDeleted?.(missionId)}
      />
    </div>
  ),
}));

vi.mock("./hitl/approval-card", () => ({
  HitlHandlers: () => null,
}));

vi.mock("./tools/tool-renders", () => ({
  ToolRenders: () => null,
}));

vi.mock("./upgrade-dialog", () => ({
  UpgradeDialog: () => null,
}));

vi.mock("@/lib/billing/use-billing", () => ({
  useBilling: () => ({ billing: null }),
}));

function missionFixture(overrides: Partial<PublicMission> = {}): PublicMission {
  return {
    id: "m1",
    model: { provider: "openai", id: "gpt-4o" }, tools: [], ownerAlerts: false,
    threadId: "thread-1",
    title: "Mission: five drafts",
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

/** Agents list plus a missions response — the two fetches ChatShell makes on
 *  mount. `missionsStatus` lets a test drive the 503 "not configured" path. */
function stubShellFetch(
  options: {
    missions?: PublicMission[];
    missionsStatus?: number;
  } = {},
) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/agents") {
      return {
        ok: true,
        status: 200,
        json: async () => [
          {
            id: "agent-1",
            name: "Test Agent",
            description: "Probe",
            endpoint: "https://example.com/agent",
            orgId: "org-1",
            authMode: "none",
            hasJwtSecret: false,
            jwtSecretStatus: "none",
            origin: "builder",
          },
        ],
      };
    }
    if (url === "/api/missions") {
      const status = options.missionsStatus ?? 200;
      if (status !== 200) {
        return {
          ok: false,
          status,
          json: async () => ({ error: "Missions not configured" }),
        };
      }
      return {
        ok: true,
        status,
        json: async () => options.missions ?? [],
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("ChatShell — mobile viewport contract", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    chatProps.length = 0;
    window.history.replaceState(null, "", "/app");
  });

  it("locks the shell to the dynamic viewport and keeps the chat root shrinkable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => [
          {
            id: "agent-1",
            name: "Test Agent",
            description: "Probe",
            endpoint: "https://example.com/agent",
            orgId: "org-1",
            authMode: "none",
            hasJwtSecret: false,
            jwtSecretStatus: "none",
            origin: "manual",
          },
        ],
      }),
    );

    const { container } = render(<ChatShell />);
    await waitFor(() => expect(screen.getByText("Test Agent")).toBeTruthy());

    const shell = container.firstElementChild as HTMLElement;
    expect(shell.className).toContain("h-dvh");
    expect(shell.className).not.toContain("h-screen");

    expect(screen.getByTestId("copilot-chat").className).toContain("min-h-0");
    // #621: the composer's Enter handling is customized through the input
    // slot; losing this prop silently restores Enter-to-send on phones.
    expect(chatProps.at(-1)?.input?.textArea).toBe(MobileAwareTextArea);
  });

  it("selects a mission deep link and keeps it in the URL for OAuth returns", async () => {
    window.history.pushState(null, "", "/app?agent=agent-1&mission=m1");
    stubShellFetch({ missions: [missionFixture()] });

    render(<ChatShell />);

    expect(await screen.findByTestId("mission-view")).toBeTruthy();
    expect(screen.getByTestId("mission-view").textContent).toBe("m1");
    expect(window.location.search).toContain("mission=m1");
    expect(window.location.search).not.toContain("agent");
    // The mission view replaces the chat surface entirely.
    expect(screen.queryByTestId("copilot-chat")).toBeNull();
  });

  it.each(["select-agent", "select-thread", "new-chat"])(
    "leaves the mission when %s is selected",
    async (testId) => {
      window.history.pushState(null, "", "/app?mission=m1");
      stubShellFetch({ missions: [missionFixture()] });
      render(<ChatShell />);

      await screen.findByTestId("mission-view");
      fireEvent.click(screen.getByTestId(testId));

      await waitFor(() =>
        expect(screen.queryByTestId("mission-view")).toBeNull(),
      );
      expect(window.location.search).not.toContain("mission=");
      expect(screen.getByTestId("copilot-chat")).toBeTruthy();
    },
  );

  it("selects a mission from the sidebar", async () => {
    stubShellFetch({ missions: [missionFixture()] });
    render(<ChatShell />);
    await screen.findByText("Test Agent");

    fireEvent.click(screen.getByTestId("select-mission"));

    expect(await screen.findByTestId("mission-view")).toBeTruthy();
    expect(screen.getByTestId("mission-view").textContent).toBe("m1");
    expect(window.location.search).toContain("mission=m1");
  });

  it("clears the selection and URL when the active mission is deleted", async () => {
    stubShellFetch({ missions: [missionFixture()] });
    render(<ChatShell />);
    fireEvent.click(await screen.findByTestId("select-mission"));
    expect(await screen.findByTestId("mission-view")).toBeTruthy();
    expect(window.location.search).toContain("mission=m1");

    fireEvent.click(screen.getByTestId("delete-mission"));
    await waitFor(() =>
      expect(screen.queryByTestId("mission-view")).toBeNull(),
    );
    expect(window.location.search).not.toContain("mission=");
  });

  it("selects a newly created mission and closes the dialog", async () => {
    stubShellFetch();
    render(<ChatShell />);
    await screen.findByText("Test Agent");

    fireEvent.click(screen.getByTestId("new-mission"));
    expect(screen.getByTestId("new-mission-dialog")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Mock create" }));

    expect(await screen.findByTestId("mission-view")).toBeTruthy();
    expect(screen.getByTestId("mission-view").textContent).toBe("m-created");
    expect(screen.queryByTestId("new-mission-dialog")).toBeNull();
  });

  it("hides the missions section when the API is not configured", async () => {
    stubShellFetch({ missionsStatus: 503 });
    render(<ChatShell />);
    await screen.findByText("Test Agent");

    await waitFor(() =>
      expect(screen.getByTestId("missions-enabled").textContent).toBe("false"),
    );
  });

  it("refreshes the mission list every 15 seconds while visible", () => {
    vi.useFakeTimers();
    const fetchMock = stubShellFetch({ missions: [missionFixture()] });
    render(<ChatShell />);

    const missionCalls = () =>
      fetchMock.mock.calls.filter(([url]) => String(url) === "/api/missions")
        .length;
    expect(missionCalls()).toBe(1);

    // The timer fires the list refetch synchronously (the fetch call is
    // recorded before its first await); only the state update lands later.
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(missionCalls()).toBe(2);
    vi.useRealTimers();
  });
});
