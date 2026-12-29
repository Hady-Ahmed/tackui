// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComponentType, ReactNode } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { DIRECT_CHAT_ID } from "@/lib/agents/direct-chat";
import { ChatShell } from "./chat-shell";
import { loadSetupDraft, saveSetupDraft, setupDraftKey } from "./chat-setup-draft";
import { MobileAwareTextArea } from "./mobile-aware-textarea";
import type { PublicAgent } from "@/lib/agents/agents.config";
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

const { push, switchTargets } = vi.hoisted(() => ({
  push: vi.fn(),
  switchTargets: [] as Promise<string>[],
}));
vi.mock("next/navigation", () => {
  const router = { push };
  return { useRouter: () => router };
});

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: { useSession: () => ({ data: { user: { id: "author" } } }) },
}));

vi.mock("@/lib/auth/use-auth-config", () => ({
  useAuthConfig: () => ({ config: null }),
}));

const { chatProps, chatConfigurations } = vi.hoisted(() => ({
  chatProps: [] as Array<{
    className?: string;
    input?: { textArea?: unknown };
    threadId?: string;
    onError?: (event: { error: Error }) => void;
  }>,
  chatConfigurations: [] as Array<{ agentId: string; threadId: string; hasExplicitThreadId: boolean }>,
}));

vi.mock("@copilotkit/react-core/v2", () => ({
  CopilotChatUserMessage: () => null,
  CopilotChat: (props: {
    className?: string;
    input?: { textArea?: unknown };
    threadId?: string;
    welcomeScreen?: { welcomeMessage: ComponentType };
    onError?: (event: { error: Error }) => void;
  }) => {
    chatProps.push(props);
    const WelcomeMessage = props.welcomeScreen?.welcomeMessage;
    return (
      <div data-testid="copilot-chat" className={props.className}>
        {WelcomeMessage && <WelcomeMessage />}
      </div>
    );
  },
  CopilotChatConfigurationProvider: ({ children, ...configuration }: {
    children: ReactNode;
    agentId: string;
    threadId: string;
    hasExplicitThreadId: boolean;
  }) => {
    chatConfigurations.push(configuration);
    return children;
  },
  CopilotChatInput: { TextArea: () => null },
  useCopilotKit: () => ({
    copilotkit: { getAgent: () => null },
  }),
}));

vi.mock("./direct-chat", () => ({
  DirectChatSetup: ({ children }: { children: ReactNode }) => children,
  DirectChatView: () => null,
}));

vi.mock("./agent-sidebar", () => ({
  AgentSidebar: (props: {
    agents: PublicAgent[];
    activeAgent: string;
    directChatEnabled: boolean;
    workspaceSwitchHref: () => Promise<string>;
    editHref: (agent: PublicAgent) => string | undefined;
    missionsEnabled: boolean;
    onSelectMission: (id: string) => void;
    onSelectAgent: (id: string) => void;
    onSelectThread: (id: string) => void;
    onNewChat: () => void;
    onNewMission: () => void;
    onTabChange: (tab: "chat" | "missions") => void;
  }) => (
    <aside>
      <button type="button" onClick={() => switchTargets.push(props.workspaceSwitchHref())}>Switch workspace</button>
      <span data-testid="missions-enabled">{String(props.missionsEnabled)}</span>
      <span data-testid="active-agent">{props.activeAgent}</span>
      <span data-testid="agent-order">{props.agents.map((agent) => agent.id).join(",")}</span>
      {props.directChatEnabled && (
        <button type="button" onClick={() => props.onSelectAgent(DIRECT_CHAT_ID)}>Direct chats</button>
      )}
      {props.agents.map((agent) => (
        <div key={agent.id}>
          <button type="button" onClick={() => props.onSelectAgent(agent.id)}>{`Choose ${agent.name}`}</button>
          {props.editHref(agent) && <a href={props.editHref(agent)}>{`Edit ${agent.name}`}</a>}
        </div>
      ))}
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
      <button type="button" data-testid="chat-tab" onClick={() => props.onTabChange("chat")} />
      <button type="button" data-testid="missions-tab" onClick={() => props.onTabChange("missions")} />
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
  ChatToolCallsView: () => null,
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
    agents?: PublicAgent[];
    missions?: PublicMission[];
    missionsStatus?: number;
    missionsErrorCode?: string;
    restoredThreads?: { id: string }[];
    setupBlockers?: unknown[];
  } = {},
) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/agents") {
      return {
        ok: true,
        status: 200,
        json: async () => options.agents ?? [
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
            authorUserId: "author",
          },
        ],
      };
    }
    if (url === "/api/agents/agent-1/setup") {
      return { ok: true, status: 200, json: async () => ({ blockers: options.setupBlockers ?? [] }) };
    }
    if (url.startsWith("/api/threads?")) {
      return { ok: true, status: 200, json: async () => ({ threads: options.restoredThreads ?? [] }) };
    }
    if (url === "/api/missions") {
      const status = options.missionsStatus ?? 200;
      if (status !== 200) {
        return {
          ok: false,
          status,
          json: async () => ({ code: options.missionsErrorCode }),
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
    localStorage.clear();
    sessionStorage.clear();
    push.mockClear();
    chatProps.length = 0;
    chatConfigurations.length = 0;
    switchTargets.length = 0;
    window.history.replaceState(null, "", "/app");
  });

  it("introduces the selected agent and prefers its catalog tagline", async () => {
    const agent: PublicAgent = {
      id: "agent-1",
      name: "Briefing Desk",
      description: "Summarize the day's updates",
      orgId: "org-1",
      authMode: "none",
      hasJwtSecret: false,
      jwtSecretStatus: "none",
    };
    stubShellFetch({ agents: [
      agent,
      {
        ...agent,
        id: "agent-2",
        name: "Research Desk",
        description: "Explore unfamiliar topics",
        templateTagline: "Find and compare sources",
      },
    ] });
    render(<ChatShell />);

    fireEvent.click(await screen.findByRole("button", { name: "Choose Briefing Desk" }));
    expect(await screen.findByRole("heading", { name: "Chat with Briefing Desk" })).toBeTruthy();
    expect(screen.getByText("Summarize the day's updates")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Choose Research Desk" }));

    expect(await screen.findByRole("heading", { name: "Chat with Research Desk" })).toBeTruthy();
    expect(screen.getByText("Find and compare sources")).toBeTruthy();
    expect(screen.queryByText("Explore unfamiliar topics")).toBeNull();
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
    await screen.findByRole("button", { name: "Choose Test Agent" });

    const shell = container.firstElementChild as HTMLElement;
    expect(shell.className).toContain("h-dvh");
    expect(shell.className).not.toContain("h-screen");

    expect(screen.getByTestId("copilot-chat").className).toContain("min-h-0");
    // #621: the composer's Enter handling is customized through the input
    // slot; losing this prop silently restores Enter-to-send on phones.
    expect(chatProps.at(-1)?.input?.textArea).toBe(MobileAwareTextArea);
  });

  it("starts a fresh thread in the selected chat and only replays saved conversations", async () => {
    stubShellFetch();
    render(<ChatShell />);
    await screen.findByTestId("copilot-chat");
    const initial = chatConfigurations.at(-1);
    expect(initial).toMatchObject({ agentId: DIRECT_CHAT_ID, hasExplicitThreadId: false });

    fireEvent.click(await screen.findByRole("button", { name: "Choose Test Agent" }));
    const agentChat = chatConfigurations.at(-1);
    expect(agentChat).toMatchObject({ agentId: "agent-1", hasExplicitThreadId: false });
    expect(agentChat?.threadId).not.toBe(initial?.threadId);

    const selectThread = screen.getByTestId("select-thread");
    fireEvent.click(selectThread);
    expect(chatConfigurations.at(-1)).toMatchObject({ agentId: "agent-1", threadId: "thread-2", hasExplicitThreadId: true });

    const newChat = screen.getByTestId("new-chat");
    fireEvent.click(newChat);
    expect(chatConfigurations.at(-1)).toMatchObject({ agentId: "agent-1", hasExplicitThreadId: false });
    expect(chatConfigurations.at(-1)?.threadId).not.toBe("thread-2");
    expect(screen.queryByRole("button", { name: "New chat with Test Agent" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Direct chats" }));
    const directChat = chatConfigurations.at(-1);
    expect(directChat).toMatchObject({ agentId: DIRECT_CHAT_ID, hasExplicitThreadId: false });
    expect(directChat?.threadId).not.toBe(initial?.threadId);
    expect(localStorage.getItem("recentChatAgents:org-1")).toBe('["agent-1"]');

    fireEvent.click(selectThread);
    expect(chatConfigurations.at(-1)).toMatchObject({ agentId: DIRECT_CHAT_ID, threadId: "thread-2", hasExplicitThreadId: true });
    fireEvent.click(newChat);
    expect(chatConfigurations.at(-1)).toMatchObject({ agentId: DIRECT_CHAT_ID, hasExplicitThreadId: false });
    expect(chatConfigurations.at(-1)?.threadId).not.toBe("thread-2");
    expect(chatProps.every((props) => props.threadId === undefined)).toBe(true);
  });

  it("carries over the selected direct chat and starts fresh when leaving an agent", async () => {
    stubShellFetch();
    render(<ChatShell />);
    const agent = await screen.findByRole("button", { name: "Choose Test Agent" });
    fireEvent.click(screen.getByTestId("select-thread"));
    fireEvent.click(screen.getByRole("button", { name: "Switch workspace" }));
    await expect(switchTargets.at(-1)).resolves.toBe("/app?agent=direct-chat&thread=thread-2");

    fireEvent.click(agent);
    fireEvent.click(screen.getByRole("button", { name: "Switch workspace" }));
    await expect(switchTargets.at(-1)).resolves.toBe("/app");
  });

  it.each([true, false])("reopens a direct chat when switching into a workspace without agents (saved: %s)", async (saved) => {
    const id = "account-thread";
    const key = setupDraftKey("", DIRECT_CHAT_ID, id);
    await saveSetupDraft(key, "author", { text: "Continue this draft", files: [] });
    window.history.replaceState(null, "", `/app?agent=direct-chat&thread=${id}`);
    stubShellFetch({ agents: [], restoredThreads: saved ? [{ id }] : [] });
    render(<ChatShell initialDirectThreadId={id} />);

    expect(screen.queryByRole("heading", { name: "New chat" })).toBeNull();
    expect(chatConfigurations).toHaveLength(0);
    await waitFor(() => expect(chatConfigurations.at(-1)).toMatchObject({
      agentId: DIRECT_CHAT_ID, threadId: id, hasExplicitThreadId: saved,
    }));
    expect(chatConfigurations.every((chat) => chat.threadId === id)).toBe(true);
  });

  it("lets the viewer retry opening their direct conversation after a transient lookup error", async () => {
    const id = "saved-direct-thread";
    window.history.replaceState(null, "", `/app?agent=direct-chat&thread=${id}`);
    const request = stubShellFetch({ restoredThreads: [{ id }] });
    request.mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}) });
    render(<ChatShell initialDirectThreadId={id} />);

    const error = await screen.findByRole("alert");
    expect(error.textContent).toBe("Couldn’t open this conversation.");
    expect(chatConfigurations).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(chatConfigurations.at(-1)).toMatchObject({
      agentId: DIRECT_CHAT_ID, threadId: id, hasExplicitThreadId: true,
    }));
  });

  it("keeps agent chat available when AgentOS is disabled", async () => {
    stubShellFetch();
    render(<ChatShell directChatEnabled={false} />);
    await screen.findByRole("heading", { name: "Chat with Test Agent" });

    expect(screen.queryByRole("button", { name: "Direct chats" })).toBeNull();
    const previousThread = chatConfigurations.at(-1)?.threadId;
    fireEvent.click(screen.getByTestId("new-chat"));
    expect(chatConfigurations.at(-1)).toMatchObject({ agentId: "agent-1", hasExplicitThreadId: false });
    expect(chatConfigurations.at(-1)?.threadId).not.toBe(previousThread);
  });

  it("offers separate key and connection setup and includes the active conversation", async () => {
    stubShellFetch();
    render(<ChatShell />);
    fireEvent.click(await screen.findByRole("button", { name: "Choose Test Agent" }));
    fireEvent.click(screen.getByTestId("select-thread"));
    const failure = Object.assign(new Error("Blocked"), { status: 402, payload: {
      code: "AGENT_REQUIREMENTS_MISSING",
      error: "Setup required.",
      blockers: [{ kind: "secret", provider: "openai" }, { kind: "connection", provider: "etsy", stage: "app_credentials" }],
    } });
    act(() => chatProps.at(-1)?.onError?.({ error: failure }));
    expect(screen.getByRole("button", { name: "Add OpenAI key" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Connect Etsy" }));
    await waitFor(() => expect(push).toHaveBeenCalledWith(
      "/app/connections?return_to=%2Fapp%3Fagent%3Dagent-1%26thread%3Dthread-2#connection-etsy",
    ));
    expect(window.location.search).toBe("?agent=agent-1&thread=thread-2");
  });

  it("shows all missing setup in one checklist before sending an installed agent a message", async () => {
    const agent: PublicAgent = {
      id: "agent-1", name: "Demo", description: "", endpoint: "", orgId: "org-1", authMode: "none",
      hasJwtSecret: false, jwtSecretStatus: "none", origin: "builder", sourceTemplateId: "listing",
    };
    const request = stubShellFetch({
      agents: [agent],
      setupBlockers: [
        { kind: "secret", provider: "openai", message: "Add OpenAI to chat." },
        { kind: "connection", provider: "etsy", stage: "oauth", message: "Sign in to Etsy." },
      ],
    });
    render(<ChatShell />);
    fireEvent.click(await screen.findByRole("button", { name: "Choose Demo" }));
    const checklist = await screen.findByRole("region", { name: "Finish setup" });
    expect(within(checklist).getByRole("button", { name: "Add OpenAI key" })).toBeTruthy();
    expect(within(checklist).getByRole("button", { name: "Connect Etsy" })).toBeTruthy();
    expect(request).toHaveBeenCalledWith("/api/agents/agent-1/setup", expect.objectContaining({ signal: expect.anything() }));
  });

  it("resumes the same unsaved thread after setup without requesting history replay", async () => {
    const key = setupDraftKey("org-1", "agent-1", "new-thread");
    await saveSetupDraft(key, "author", { text: "Draft to retry", files: [] });
    expect(await loadSetupDraft(key, "different-user")).toBeNull();
    expect(await loadSetupDraft(key, "author")).toEqual({ text: "Draft to retry", files: [] });
    window.history.replaceState(null, "", "/app?agent=agent-1&thread=new-thread");
    stubShellFetch();
    render(<ChatShell />);
    await screen.findByRole("heading", { name: "Chat with Test Agent" });
    expect(chatConfigurations.at(-1)).toMatchObject({ threadId: "new-thread", hasExplicitThreadId: false });
  });

  it.each([true, false])("replays the conversation from the editor only if the exact lookup succeeds (%s)", async (found) => {
    const fetchMock = stubShellFetch({ restoredThreads: found ? [{ id: "thread-2" }] : [] });
    window.history.replaceState(null, "", "/app?agent=agent-1&thread=thread-2");
    render(<ChatShell />);
    await screen.findByRole("heading", { name: "Chat with Test Agent" });
    expect(fetchMock).toHaveBeenCalledWith("/api/threads?agentId=agent-1&threadId=thread-2");
    expect(chatConfigurations.at(-1)?.hasExplicitThreadId).toBe(found);
    if (found) expect(chatConfigurations.at(-1)?.threadId).toBe("thread-2");

    fireEvent.click(screen.getByTestId("select-thread"));
    expect(screen.getByRole("link", { name: "Edit Test Agent" }).getAttribute("href"))
      .toBe("/agents?edit=agent-1&fromAgent=agent-1&fromThread=thread-2");
  });

  it("remembers agent order and starts direct chat on reload", async () => {
    const ids = ["agent-1", "agent-2", "agent-3", "agent-4"];
    const agents = ids.map((id): PublicAgent => ({
      id, name: id, description: "Preview agent", orgId: "org-1",
      authMode: "none", hasJwtSecret: false, jwtSecretStatus: "none",
    }));
    stubShellFetch({ agents });
    const view = render(<ChatShell />);
    await screen.findByRole("button", { name: "Choose agent-4" });
    expect(screen.getByTestId("agent-order").textContent).toBe(ids.join(","));
    fireEvent.click(screen.getByRole("button", { name: "Choose agent-4" }));
    fireEvent.click(screen.getByRole("button", { name: "Choose agent-3" }));
    expect(screen.getByTestId("agent-order").textContent).toBe("agent-3,agent-4,agent-1,agent-2");

    view.unmount();
    render(<ChatShell />);
    await screen.findByRole("button", { name: "Choose agent-4" });
    expect(screen.getByTestId("agent-order").textContent).toBe("agent-3,agent-4,agent-1,agent-2");
    expect(screen.getByTestId("active-agent").textContent).toBe(DIRECT_CHAT_ID);
  });

  it("uses a valid agent deep link before saved history and skips removed agents", async () => {
    localStorage.setItem("recentChatAgents:org-1", JSON.stringify(["removed-agent", "agent-1"]));
    window.history.pushState(null, "", "/app?agent=agent-2");
    const agents = ["agent-1", "agent-2", "agent-3"].map((id): PublicAgent => ({
      id, name: id, description: "Preview agent", orgId: "org-1",
      authMode: "none", hasJwtSecret: false, jwtSecretStatus: "none",
    }));
    stubShellFetch({ agents });
    render(<ChatShell initialAgentRequested />);
    expect(screen.getByText("Loading agents…")).toBeTruthy();
    expect(chatConfigurations).toHaveLength(0);
    await screen.findByRole("button", { name: "Choose agent-2" });
    expect(screen.getByTestId("active-agent").textContent).toBe("agent-2");
    expect(chatConfigurations.some(({ agentId }) => agentId === DIRECT_CHAT_ID)).toBe(false);
    expect(screen.getByTestId("agent-order").textContent).toBe("agent-2,agent-1,agent-3");
    expect(localStorage.getItem("recentChatAgents:org-1")).toBe('["agent-2","agent-1"]');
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
    await screen.findByRole("button", { name: "Choose Test Agent" });

    fireEvent.click(screen.getByTestId("select-mission"));

    expect(await screen.findByTestId("mission-view")).toBeTruthy();
    expect(screen.getByTestId("mission-view").textContent).toBe("m1");
    expect(window.location.search).toContain("mission=m1");
  });

  it("switches tabs while remembering the selected mission and updating the URL", async () => {
    window.history.pushState(null, "", "/app?mission=m1");
    stubShellFetch({ missions: [missionFixture()] });
    render(<ChatShell />);
    await screen.findByTestId("mission-view");

    fireEvent.click(screen.getByTestId("chat-tab"));
    expect(await screen.findByTestId("copilot-chat")).toBeTruthy();
    expect(window.location.search).not.toContain("mission=");

    fireEvent.click(screen.getByTestId("missions-tab"));
    expect((await screen.findByTestId("mission-view")).textContent).toBe("m1");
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
    await screen.findByRole("button", { name: "Choose Test Agent" });

    fireEvent.click(screen.getByTestId("new-mission"));
    expect(screen.getByTestId("new-mission-dialog")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Mock create" }));

    expect(await screen.findByTestId("mission-view")).toBeTruthy();
    expect(screen.getByTestId("mission-view").textContent).toBe("m-created");
    expect(screen.queryByTestId("new-mission-dialog")).toBeNull();
  });

  it("hides the missions section when the API is not configured", async () => {
    stubShellFetch({ missionsStatus: 503, missionsErrorCode: "MISSIONS_NOT_CONFIGURED" });
    render(<ChatShell />);
    await screen.findByRole("button", { name: "Choose Test Agent" });

    await waitFor(() =>
      expect(screen.getByTestId("missions-enabled").textContent).toBe("false"),
    );
  });

  it("shows a retry on transient mission-list failures", async () => {
    const fetchMock = stubShellFetch({ missionsStatus: 503 });
    render(<ChatShell />);
    await waitFor(() =>
      expect(screen.getByTestId("missions-enabled").textContent).toBe("true"),
    );
    fireEvent.click(screen.getByTestId("missions-tab"));
    expect(screen.getByRole("alert").textContent).toContain("Couldn’t refresh the mission list.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url === "/api/missions")).toHaveLength(2));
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
