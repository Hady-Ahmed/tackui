// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { AgentSidebar } from "./agent-sidebar";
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
 * at the module boundary (CopilotKit's useThreads/useAgent back the
 * conversation list; useBilling the plan gate); Link and the chrome
 * (account menu, theme toggle) are stubbed. RTL cleanup in afterEach
 * (vitest's `globals: false` disables auto-cleanup).
 *
 * The conversation delete confirm (#518) is pinned in its own describe:
 * the row's Delete opens the shared styled dialog (naming the
 * conversation), Cancel/Escape/backdrop never fire the DELETE, the
 * confirmed Delete fires it exactly once, and the #503 focus contract
 * holds (opens on Cancel, close restores to the trigger).
 */

const threadsMock = vi.hoisted(() => ({
  threads: [] as Array<{ id: string; name: string | null }>,
  refetchThreads: vi.fn(async () => {}),
}));

vi.mock("@copilotkit/react-core/v2", () => ({
  useThreads: () => ({
    threads: threadsMock.threads,
    isLoading: false,
    refetchThreads: threadsMock.refetchThreads,
  }),
  useAgent: () => ({ agent: undefined }),
}));

vi.mock("@/lib/billing/use-billing", () => ({
  useBilling: () => ({ billing: null, loading: false }),
}));

vi.mock("./account-menu", () => ({
  AccountMenu: () => null,
}));

vi.mock("./theme-toggle", () => ({
  ThemeToggle: () => null,
}));

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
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
    onSelectThread: () => {},
    missions: [] as PublicMission[],
    missionsEnabled: false,
    activeMissionId: null,
    onSelectMission: () => {},
    onNewMission: () => {},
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

  /** Thread DELETE stub — the only fetch the conversation list itself
   *  fires (the data hooks are mocked at the module boundary). */
  function stubThreadFetch() {
    const calls = { deletes: [] as string[] };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = init?.method ?? "GET";
      if (method === "DELETE" && url.startsWith("/api/threads/")) {
        calls.deletes.push(url);
        return { ok: true, status: 200, json: async () => ({}) };
      }
      return { ok: false, status: 500, json: async () => ({ error: `unrouted fetch: ${method} ${url}` }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    return { calls };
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

  beforeEach(() => {
    threadsMock.threads = [thread];
    threadsMock.refetchThreads.mockClear();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    threadsMock.threads = [];
  });

  it("the row's Delete opens the styled confirm naming the conversation; Cancel, Escape and the backdrop never fire the DELETE", () => {
    const { calls } = stubThreadFetch();
    const onNewChat = vi.fn();
    renderSidebarWith({ onNewChat });

    // The sidebar renders its content for the desktop rail AND the
    // mobile drawer (CSS-hidden, same tree) — the row action exists
    // twice; either instance's ask is the same dialog.
    const [trigger] = screen.getAllByRole("button", {
      name: "Delete conversation Flight research",
    });
    fireEvent.click(trigger!);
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
    fireEvent.click(trigger!);
    fireEvent.click(screen.getByRole("dialog").parentElement!);
    expect(screen.queryByRole("dialog")).toBeNull();
    // …and so does the dialog's own Cancel.
    fireEvent.click(trigger!);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    expect(calls.deletes).toEqual([]);
    expect(onNewChat).not.toHaveBeenCalled();
    expect(threadsMock.refetchThreads).not.toHaveBeenCalled();
  });

  it("confirming deletes: the DELETE fires exactly once, the active conversation resets, the list refetches", async () => {
    const { calls } = stubThreadFetch();
    const onNewChat = vi.fn();
    renderSidebarWith({ activeThreadId: "t-1", onNewChat });

    const [trigger] = screen.getAllByRole("button", {
      name: "Delete conversation Flight research",
    });
    fireEvent.click(trigger!);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(calls.deletes).toEqual(["/api/threads/t-1"]));
    expect(calls.deletes).toHaveLength(1);
    // The deleted thread was the active one — the surface starts a new
    // chat exactly as the old confirm-gated flow did.
    expect(onNewChat).toHaveBeenCalledTimes(1);
    expect(threadsMock.refetchThreads).toHaveBeenCalled();
    // The dialog closes on any outcome.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("closing the confirm returns focus to the row's Delete trigger", () => {
    stubThreadFetch();
    renderSidebarWith();

    const [trigger] = screen.getAllByRole("button", {
      name: "Delete conversation Flight research",
    });
    trigger!.focus();
    fireEvent.click(trigger!);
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
    threadsMock.threads = [
      { id: "t-regular", name: "Regular conversation" },
      { id: "t-mission", name: "Worker run" },
    ];
    threadsMock.refetchThreads.mockClear();
  });

  afterEach(() => {
    cleanup();
    threadsMock.threads = [];
  });

  it("filters mission threads out of the conversation list", () => {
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

    expect(screen.getAllByText("Regular conversation").length).toBeGreaterThan(0);
    expect(screen.queryByText("Worker run")).toBeNull();
  });

  it("hides the section when missions are not configured", () => {
    render(
      <AgentSidebar
        {...sidebarProps({
          agents: [healthyAgent()],
          missions: [mission()],
          missionsEnabled: false,
        })}
      />,
    );
    expect(screen.queryByText("Missions")).toBeNull();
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
          onSelectMission,
        })}
      />,
    );

    fireEvent.click(
      screen.getAllByRole("button", { name: /Mission: five drafts/ })[0]!,
    );
    expect(onSelectMission).toHaveBeenCalledWith("m1");
  });
});
