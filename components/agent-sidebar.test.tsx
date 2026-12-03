// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { AgentSidebar } from "./agent-sidebar";
import type { PublicAgent } from "@/lib/agents/agents.config";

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
 */

vi.mock("@copilotkit/react-core/v2", () => ({
  useThreads: () => ({
    threads: [],
    isLoading: false,
    refetchThreads: async () => {},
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
