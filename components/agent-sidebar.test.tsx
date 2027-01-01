// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { AgentSidebar } from "./agent-sidebar";
import { DIRECT_CHAT_ID } from "@/lib/agents/direct-chat";
import type { PublicAgent } from "@/lib/agents/agents.config";
import type { PublicMission } from "@/lib/missions/public";

/**
 * Component wiring of the catalog-pause surfaces (#432): the paused
 * state's copy is actor-neutral on EVERY surface — the expanded row's
 * subtitle, the state dot's tooltip/aria, and the collapsed rail's
 * tile title/aria — because the installer's row cannot tell which
 * unpublish authority paused it (the author's own unpublish, the
 * auto-unpublish when the author deletes their agent, org governance,
 * or a platform takedown all flip the same is_active bit). Naming
 * "the curator" would send the appeal to the wrong door.
 *
 * The tombstone ("Removed") state is pinned alongside: it is a
 * DIFFERENT state (the listing row is hard-deleted) whose copy stays
 * put — and it never carries the pause strings. Data hooks are mocked
 * at the module boundary (CopilotKit's useAgent supplies run events; useBilling the plan gate); Link and the chrome
 * (account menu, theme toggle) are stubbed. RTL cleanup in afterEach
 * (vitest's `globals: false` disables auto-cleanup).
 *
 * The conversation delete confirm (#518) is pinned in its own describe:
 * the row's Delete opens the shared styled dialog (naming the
 * conversation), Cancel/Escape/backdrop never fire the DELETE, the
 * confirmed Delete fires it exactly once, and the #503 focus contract
 * holds (opens on Cancel, close restores to the trigger).
 */

vi.mock("@copilotkit/react-core/v2", () => ({
  useAgent: () => ({ agent: undefined }),
}));

vi.mock("@/lib/billing/use-billing", () => ({
  useBilling: () => ({ billing: null, loading: false }),
}));

vi.mock("./account-menu", () => ({
  AccountMenu: () => null,
}));

vi.mock("./org-switcher", () => ({ OrgSwitcher: () => null }));

vi.mock("./theme-toggle", () => ({
  ThemeToggle: () => null,
}));

vi.mock("next/link", () => ({
  default: (props: ComponentProps<"a">) => <a {...props} />,
}));

const pausedAgent = (): PublicAgent => ({
  id: "a-paused",
  name: "Flight Finder",
  description: "Searches live fares",
  orgId: "o1",
  authMode: "none",
  hasJwtSecret: false,
  jwtSecretStatus: "none",
  sourceTemplateId: "tpl-1",
  templateUnpublished: true,
});

const removedAgent = (): PublicAgent => ({
  ...pausedAgent(),
  id: "a-removed",
  name: "Weather Bot",
  templateUnpublished: undefined,
  templateRemovedAt: "2026-01-01T00:00:00.000Z",
});

const healthyAgent = (): PublicAgent => ({
  ...pausedAgent(),
  id: "a-live",
  name: "Docs Agent",
  templateUnpublished: undefined,
  templateTagline: "Answers from the handbook",
});

function sidebarProps(overrides: Partial<Parameters<typeof AgentSidebar>[0]> = {}) {
  return {
    agents: [] as PublicAgent[],
    activeAgent: "",
    activeThreadId: "",
    onSelectAgent: () => {},
    onNewChat: () => {},
    directChatEnabled: false,
    onSelectThread: () => {},
    missions: [] as PublicMission[],
    missionsEnabled: false,
    activeMissionId: null,
    onSelectMission: () => {},
    onNewMission: () => {},
    tab: "chat" as const,
    onTabChange: () => {},
    collapsed: false,
    onToggleCollapse: () => {},
    mobileOpen: false,
    onCloseMobile: () => {},
    ...overrides,
  };
}

describe("AgentSidebar — catalog pause copy is actor-neutral (#432)", () => {
  afterEach(() => {
    cleanup();
  });

  it("a paused row's subtitle, chip, and dot never name the curator", () => {
    render(<AgentSidebar {...sidebarProps({ agents: [pausedAgent()] })} />);
    // The visible subtitle is the issue's actor-neutral wording — no
    // actor named, the reversibility said plainly. The row renders in
    // both the desktop column and the mobile drawer — assert every copy.
    const subtitles = screen.getAllByText(
      "This listing is currently unpublished — it may come back.",
    );
    expect(subtitles.length).toBeGreaterThan(0);
    // The state name lives on the chip (unchanged): "Paused", not who.
    expect(screen.getAllByText("Paused").length).toBeGreaterThan(0);
    // The state dot's tooltip/aria are actor-neutral too.
    for (const dot of screen.getAllByTitle("Paused — the listing is unpublished")) {
      expect(dot.getAttribute("aria-label")).toBe("Paused — the listing is unpublished");
    }
    // Nothing on the surface names an actor the row cannot identify.
    expect(document.body.textContent).not.toMatch(/curator/i);
  });

  it("the collapsed rail's paused tile title/aria are actor-neutral too", () => {
    render(
      <AgentSidebar
        {...sidebarProps({ agents: [pausedAgent()], collapsed: true })}
      />,
    );
    for (const tile of screen.getAllByTitle(
      "Flight Finder (paused — the listing is unpublished)",
    )) {
      expect(tile.getAttribute("aria-label")).toBe(
        "Flight Finder (paused — the listing is unpublished)",
      );
    }
    expect(document.body.textContent).not.toMatch(/curator/i);
  });

  it("a tombstoned row keeps the Removed chip and its own copy — the pause strings never apply", () => {
    // Tombstone ≠ pause: the listing was hard-deleted, which is its own
    // state with its own copy (and a 410 at run time). The row must not
    // inherit the pause wording.
    render(<AgentSidebar {...sidebarProps({ agents: [removedAgent()] })} />);
    expect(screen.getAllByText("Removed").length).toBeGreaterThan(0);
    expect(
      screen.getAllByText("No longer available — past chats remain viewable").length,
    ).toBeGreaterThan(0);
    expect(
      screen.queryByText("This listing is currently unpublished — it may come back."),
    ).toBeNull();
    expect(screen.queryByTitle("Paused — the listing is unpublished")).toBeNull();
    expect(document.body.textContent).not.toMatch(/curator/i);
  });

  it("a healthy managed row keeps its live tagline — the pause copy is pause-only", () => {
    render(<AgentSidebar {...sidebarProps({ agents: [healthyAgent()] })} />);
    expect(screen.getAllByText("Answers from the handbook").length).toBeGreaterThan(0);
    expect(screen.queryByText("Paused")).toBeNull();
  });
});

describe("AgentSidebar — the conversation delete confirm (#518)", () => {
  const thread = { id: "t-1", name: "Flight research" };

  function stubThreadFetch() {
    const deletes: string[] = [];
    let threads = [thread];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (init?.method === "DELETE" && url === "/api/threads/t-1") {
        deletes.push(url);
        threads = [];
        return new Response(null, { status: 204 });
      }
      if (url.startsWith("/api/threads?")) return Response.json({ threads, nextCursor: null });
      return Response.json({}, { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);
    return { deletes, fetchMock };
  }

  async function openDelete() {
    const trigger = await screen.findByRole("button", { name: "Actions for Flight research" });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete conversation Flight research" }));
    return trigger;
  }

  function renderSidebarWith(overrides: { activeThreadId?: string; onNewChat?: () => void } = {}) {
    return render(
      <AgentSidebar
        {...sidebarProps({
          agents: [healthyAgent()],
          activeAgent: healthyAgent().id,
          activeThreadId: overrides.activeThreadId ?? "",
          onNewChat: overrides.onNewChat ?? (() => {}),
        })}
      />,
    );
  }

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("the row's Delete opens the styled confirm naming the conversation; Cancel, Escape and the backdrop never fire the DELETE", async () => {
    const { deletes, fetchMock } = stubThreadFetch();
    const onNewChat = vi.fn();
    renderSidebarWith({ onNewChat });

    await openDelete();
    const dialog = screen.getByRole("dialog", {
      name: 'Delete conversation "Flight research"',
    });
    expect(
      within(dialog).getByText(
        'Delete conversation "Flight research"? This cannot be undone.',
      ),
    ).toBeTruthy();
    // Focus lands on Cancel — the safe action on a destructive ask.
    expect(document.activeElement).toBe(
      within(dialog).getByRole("button", { name: "Cancel" }),
    );

    // Escape dismisses = cancel.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    // …and the backdrop (the overlay — the dialog panel's parent)
    // dismisses too.
    await openDelete();
    fireEvent.click(screen.getByRole("dialog").parentElement!);
    expect(screen.queryByRole("dialog")).toBeNull();
    // …and so does the dialog's own Cancel.
    await openDelete();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    expect(deletes).toEqual([]);
    expect(onNewChat).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("confirming deletes: the DELETE fires exactly once, the active conversation resets, the list refetches", async () => {
    const { deletes, fetchMock } = stubThreadFetch();
    const onNewChat = vi.fn();
    renderSidebarWith({ activeThreadId: "t-1", onNewChat });

    await openDelete();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(deletes).toEqual(["/api/threads/t-1"]));
    expect(deletes).toHaveLength(1);
    // The deleted thread was the active one — the surface starts a new
    // chat exactly as the old confirm-gated flow did.
    expect(onNewChat).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    // The dialog closes on any outcome.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("closing the confirm returns focus to the row actions", async () => {
    stubThreadFetch();
    renderSidebarWith();

    const trigger = await openDelete();
    expect(document.activeElement).not.toBe(trigger);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(trigger);
  });
});

describe("AgentSidebar — missions section", () => {
  const now = Date.now();

  function mission(overrides: Partial<PublicMission> = {}): PublicMission {
    return {
      id: "m1",
      model: { provider: "openai", id: "gpt-4o" }, tools: [], ownerAlerts: false,
      threadId: "t-mission",
      title: "Mission: five drafts",
      goal: "Create five drafts.",
      successCriteria: null,
      constraints: null,
      status: "running",
      pausedReason: null,
      maxCycles: 100,
      cyclesUsed: 4,
      consecutiveFailures: 0,
      stallCount: 0,
      nextWakeAt: new Date(now + 5 * 60_000).toISOString(),
      wakeReason: "wake",
      quietHours: null,
      minWakeMinutes: 5,
      cycleTimeoutMinutes: 60,
      emailNotifications: false,
      needsAttention: false,
      currentActivity: "Creating drafts",
      currentActivityAt: new Date(now).toISOString(),
      lastActivityAt: new Date(now).toISOString(),
      lastReportAt: null,
      plan: [],
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      threads: [
        { id: "t-regular", name: "Regular conversation" },
        { id: "t-mission", name: "Worker run" },
      ],
      nextCursor: null,
    })));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("filters mission threads out of the conversation list", async () => {
    render(
      <AgentSidebar
        {...sidebarProps({
          agents: [healthyAgent()],
          activeAgent: healthyAgent().id,
          missions: [mission()],
          missionsEnabled: true,
        })}
      />,
    );

    expect(await screen.findByText("Regular conversation")).toBeTruthy();
    expect(screen.queryByText("Worker run")).toBeNull();
  });

  it("hides the section when missions are not configured", async () => {
    render(
      <AgentSidebar
        {...sidebarProps({
          agents: [healthyAgent()],
          activeAgent: healthyAgent().id,
          missions: [mission()],
          missionsEnabled: false,
        })}
      />,
    );
    await screen.findByText("Regular conversation");
    expect(screen.queryByRole("tab", { name: "Missions" })).toBeNull();
  });

  it("selects a mission from the sidebar", () => {
    const onSelectMission = vi.fn();
    render(
      <AgentSidebar
        {...sidebarProps({
          agents: [healthyAgent()],
          activeAgent: healthyAgent().id,
          missions: [mission()],
          missionsEnabled: true,
          tab: "missions",
          onSelectMission,
        })}
      />,
    );

    fireEvent.click(
      screen.getAllByRole("button", { name: /Mission: five drafts/ })[0]!,
    );
    expect(onSelectMission).toHaveBeenCalledWith("m1");
  });

  it("announces mission attention and moves between tabs with the arrow keys", () => {
    const onTabChange = vi.fn();
    const props = sidebarProps({
      missions: [mission({ status: "blocked" })], missionsEnabled: true, onTabChange,
    });
    const view = render(<AgentSidebar {...props} />);
    const chat = screen.getByRole("tab", { name: "Chat" });
    const missions = screen.getByRole("tab", { name: "Missions, 1 mission needs attention" });
    expect(chat.getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("button", { name: "New mission" })).toBeNull();
    fireEvent.keyDown(chat, { key: "ArrowRight" });
    expect(onTabChange).toHaveBeenCalledWith("missions");
    expect(document.activeElement).toBe(missions);
    view.rerender(<AgentSidebar {...props} tab="missions" />);
    expect(missions.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("button", { name: "New mission" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "New chat" })).toBeNull();
    expect(screen.getByRole("link", { name: "Workspace data" }).getAttribute("href")).toBe("/knowledge");
  });
});

describe("AgentSidebar — navigation", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("puts Direct chats above Agents and switches the history list with the selection", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const direct = String(input).includes(`agentId=${DIRECT_CHAT_ID}`);
      return Response.json({ threads: [
        { id: direct ? "direct-thread" : "agent-thread", name: direct ? "Direct history" : "Agent history" },
      ], nextCursor: null });
    }));
    const agent = healthyAgent();
    const onSelectAgent = vi.fn();
    const props = sidebarProps({ agents: [agent], activeAgent: agent.id, directChatEnabled: true, onSelectAgent });
    const view = render(<AgentSidebar {...props} />);
    const directChats = screen.getByRole("button", { name: "Direct chats" });
    const agents = screen.getByRole("region", { name: "Agents" });
    expect(directChats.compareDocumentPosition(agents) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await screen.findByRole("button", { name: "Agent history" });

    fireEvent.click(directChats);
    expect(onSelectAgent).toHaveBeenCalledWith(DIRECT_CHAT_ID);
    view.rerender(<AgentSidebar {...props} activeAgent={DIRECT_CHAT_ID} collapsed />);
    const rail = within(screen.getByRole("complementary", { name: "Collapsed sidebar" }));
    expect(rail.getByRole("button", { name: "Direct chats" }).getAttribute("aria-current")).toBe("true");
    await screen.findByRole("button", { name: "Direct history" });
    expect(screen.queryByRole("button", { name: "Agent history" })).toBeNull();
  });

  it("shows every agent in the main list and keeps all-agent search alphabetical", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ threads: [], nextCursor: null })));
    const onSelectAgent = vi.fn();
    const agents = [
      { ...healthyAgent(), id: "zebra", name: "Zebra" },
      { ...healthyAgent(), id: "atlas", name: "Atlas", description: "Researches freight routes" },
      { ...healthyAgent(), id: "lumen", name: "Lumen" },
      { ...healthyAgent(), id: "cove", name: "Cove" },
      { ...healthyAgent(), id: "birch", name: "Birch" },
    ];
    const props = sidebarProps({ agents, activeAgent: "zebra", onSelectAgent });
    const view = render(<AgentSidebar {...props} />);
    await screen.findByText("No conversations yet");
    const list = screen.getByRole("list", { name: "Agents by recent use" });
    expect(within(list).getAllByText(/^(Atlas|Birch|Cove|Lumen|Zebra)$/).map((row) => row.textContent))
      .toEqual(["Zebra", "Atlas", "Lumen", "Cove", "Birch"]);
    list.scrollTop = 70;
    fireEvent.click(screen.getByRole("button", { name: "All agents 5" }));
    const browser = screen.getByRole("region", { name: "All agents" });
    expect(screen.getByRole("link", { name: "Workspace data" }).getAttribute("href")).toBe("/knowledge");
    expect(within(browser).getAllByText(/^(Atlas|Birch|Cove|Lumen|Zebra)$/).map((row) => row.textContent))
      .toEqual(["Atlas", "Birch", "Cove", "Lumen", "Zebra"]);
    const search = within(browser).getByRole("searchbox", { name: "Search agents" });
    expect(document.activeElement).toBe(search);
    fireEvent.change(search, { target: { value: "freight" } });
    expect(within(browser).getAllByRole("listitem")).toHaveLength(1);
    fireEvent.click(within(browser).getByRole("button", { name: /Atlas/ }));
    expect(onSelectAgent).toHaveBeenCalledWith("atlas");
    view.rerender(<AgentSidebar {...props} activeAgent="atlas" />);
    expect(list.scrollTop).toBe(0);
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.getByText("Atlas")).toBeTruthy();
    expect(screen.getByText("Zebra")).toBeTruthy();
    await screen.findByText("No conversations yet");
  });

  it("labels agent creation and keeps Workspace data outside the agent list", () => {
    render(<AgentSidebar {...sidebarProps()} />);
    expect(screen.queryByRole("button", { name: "Direct chats" })).toBeNull();
    const agents = within(screen.getByRole("region", { name: "Agents" }));
    expect(screen.getByRole("link", { name: "Workspace data" }).getAttribute("href")).toBe("/knowledge");
    expect(agents.queryByRole("link", { name: "Workspace data" })).toBeNull();
    const add = agents.getByRole("button", { name: "Add agent" });
    fireEvent.keyDown(add, { key: "ArrowDown" });
    const menu = screen.getByRole("menu", { name: "Add agent" });
    const create = within(menu).getByRole("menuitem", { name: "Create an agent" });
    const catalog = within(menu).getByRole("menuitem", { name: "Browse catalog" });
    expect(create.getAttribute("href")).toBe("/agents?add=1");
    expect(catalog.getAttribute("href")).toBe("/app/catalog");
    expect(document.activeElement).toBe(create);
    fireEvent.keyDown(create, { key: "ArrowDown" });
    expect(document.activeElement).toBe(catalog);
    fireEvent.keyDown(catalog, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(add);
  });

  it("keeps Workspace data in the collapsed rail when switching views", () => {
    const props = sidebarProps({ collapsed: true, missionsEnabled: true });
    const view = render(<AgentSidebar {...props} />);
    const rail = within(screen.getByRole("complementary", { name: "Collapsed sidebar" }));
    const link = rail.getByRole("link", { name: "Workspace data" });
    expect(link.getAttribute("href")).toBe("/knowledge");
    expect(link.getAttribute("title")).toBe("Workspace data");
    view.rerender(<AgentSidebar {...props} tab="missions" />);
    expect(rail.getByRole("link", { name: "Workspace data" })).toBe(link);
  });
});
