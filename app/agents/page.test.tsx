// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { PublicAgent } from "@/lib/agents/agents.config";
import type { PublicBuilderListing } from "@/lib/catalog/template-store";
import AgentsPage from "./page";

/**
 * Component wiring of the /agents row delete-confirm's live-listing
 * warning (#432): deleting a builder agent whose catalog listing is
 * live auto-unpublishes it (#416), pausing every installer's runs —
 * the confirm appends that blast radius ONLY when the row's #414
 * publish-state read (lazy, author-gated) landed and answers live.
 * Unknown states (never fetched — the read is author-gated, or a
 * failed read) and no-listing states keep the plain confirm: silence
 * is not a false claim.
 *
 * The page's data hooks (session, auth config, can-manage, billing)
 * are mocked at the module boundary and the heavy children (builder
 * form, publish dialog, connectors admin, upgrade dialog, back-to-chat)
 * are stubbed — the surface under test is the table row + the composed
 * confirm message. RTL cleanup in afterEach (vitest's `globals: false`
 * disables auto-cleanup). Follows the repo's component-test template
 * (components/builder/builder-form.test.tsx).
 */

const mockPush = vi.hoisted(() => vi.fn());
const mockGet = vi.hoisted(() => vi.fn(() => null));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => ({ get: mockGet }),
}));

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: {
    useSession: () => ({
      data: { user: { id: "user-1", name: "Ada", role: "member" } },
      isPending: false,
    }),
  },
}));

vi.mock("@/lib/auth/use-auth-config", () => ({
  useAuthConfig: () => ({
    config: {
      emailAndPassword: false,
      social: [],
      oidc: false,
      authDisabled: false,
      emailVerification: false,
      user: { id: "user-1", name: "Ada", role: "member" },
    },
    loading: false,
  }),
}));

vi.mock("@/lib/auth/use-can-manage-agents", () => ({
  useCanManageAgents: () => ({ canManage: true, loading: false }),
}));

vi.mock("@/lib/billing/use-billing", () => ({
  useBilling: () => ({ billing: null, loading: false }),
}));

vi.mock("@/components/back-to-chat", () => ({ BackToChat: () => null }));
vi.mock("@/components/builder/builder-form", () => ({
  BuilderForm: () => null,
}));
vi.mock("@/components/connectors-admin", () => ({
  ConnectorsAdmin: () => null,
}));
vi.mock("@/components/upgrade-dialog", () => ({ UpgradeDialog: () => null }));
vi.mock("@/components/publish-dialog", () => ({ PublishDialog: () => null }));

const builderAgent = (): PublicAgent => ({
  id: "a1",
  name: "Research Agent",
  description: "Does research",
  orgId: "o1",
  authMode: "none",
  hasJwtSecret: false,
  jwtSecretStatus: "none",
  origin: "builder",
  authorUserId: "user-1",
});

const manualAgent = (): PublicAgent => ({
  id: "a2",
  name: "Manual Agent",
  description: "Points at a backend",
  orgId: "o1",
  authMode: "none",
  hasJwtSecret: false,
  jwtSecretStatus: "none",
  endpoint: "http://backend.example.com/agent",
  origin: "manual",
});

/** A LIVE listing as the #414 publish-state read answers it (#432). */
const liveListing = (): PublicBuilderListing => ({
  id: "tpl-a1",
  slug: "research-agent",
  name: "Research Agent",
  tagline: "",
  description: "",
  origin: "builder",
  isActive: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

function stubPageFetch(
  publishListing: PublicBuilderListing | null | undefined,
  agents: PublicAgent[],
) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    const jsonRes = (body: unknown) => ({
      ok: true,
      status: 200,
      json: async () => body,
    });
    if (url === "/api/agents") return jsonRes(agents);
    if (/^\/api\/agents\/builder\/[^/]+\/publish$/.test(url)) {
      return jsonRes({ listing: publishListing ?? null });
    }
    if (url === "/api/models") return jsonRes({ models: [] });
    if (url === "/api/tools") return jsonRes({ tools: [] });
    if (url === "/api/credentials") {
      return jsonRes({ credentials: [], catalog: {} });
    }
    if (url === "/api/connectors") return jsonRes({ connectors: [] });
    return { ok: false, status: 404, json: async () => ({}) };
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("AgentsPage — the row delete-confirm's live-listing warning (#432)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("a builder agent with a LIVE listing appends the unpublish + installer-pause warning", async () => {
    stubPageFetch(liveListing(), [builderAgent()]);
    const confirmFn = vi.fn<(message: string) => boolean>(() => false);
    vi.stubGlobal("confirm", confirmFn);
    render(<AgentsPage />);
    // The agent renders in the desktop table AND the mobile card list —
    // either affordance composes the same confirm.
    const cells = await screen.findAllByText("Research Agent");
    // The lazy #414 publish-state read must have LANDED before the
    // click — the "Published" chip renders exactly when the ready state
    // answers live. Without this wait the confirm races the read and
    // falls back to the plain message (the unknown-state branch).
    await screen.findAllByText("Published");
    fireEvent.click(within_row_delete(cells[0]));
    await waitFor(() => expect(confirmFn).toHaveBeenCalledTimes(1));
    expect(confirmFn.mock.calls[0][0]).toBe(
      `Delete agent "Research Agent"? This cannot be undone. Its catalog listing will also be unpublished; workspaces that installed it keep their copy but their agents pause.`,
    );
  });

  it("a builder agent whose publish-state read answers no listing keeps the plain confirm", async () => {
    stubPageFetch(null, [builderAgent()]);
    const confirmFn = vi.fn<(message: string) => boolean>(() => false);
    vi.stubGlobal("confirm", confirmFn);
    render(<AgentsPage />);
    const cells = await screen.findAllByText("Research Agent");
    fireEvent.click(within_row_delete(cells[0]));
    await waitFor(() => expect(confirmFn).toHaveBeenCalledTimes(1));
    expect(confirmFn.mock.calls[0][0]).toBe(
      `Delete agent "Research Agent"? This cannot be undone.`,
    );
  });

  it("a manual agent never fetches a publish state and keeps the plain confirm", async () => {
    const fetchMock = stubPageFetch(liveListing(), [manualAgent()]);
    const confirmFn = vi.fn<(message: string) => boolean>(() => false);
    vi.stubGlobal("confirm", confirmFn);
    render(<AgentsPage />);
    const cells = await screen.findAllByText("Manual Agent");
    fireEvent.click(within_row_delete(cells[0]));
    await waitFor(() => expect(confirmFn).toHaveBeenCalledTimes(1));
    expect(confirmFn.mock.calls[0][0]).toBe(
      `Delete agent "Manual Agent"? This cannot be undone.`,
    );
    // The #414 read is builder-only — a manual row's delete cannot be
    // warned off a listing that does not exist.
    expect(
      fetchMock.mock.calls.filter((c) => String(c[0]).endsWith("/publish")),
    ).toHaveLength(0);
  });
});

/** The row's Delete control lives in the row containing the agent's
 *  name (RTL context scoping by the name cell). */
function within_row_delete(nameCell: HTMLElement): HTMLElement {
  const row = nameCell.closest("tr");
  if (!row) throw new Error("the name cell is not inside a table row");
  const button = Array.from(row.querySelectorAll("button")).find(
    (b) => b.textContent === "Delete" || b.textContent === "Remove",
  );
  if (!button) throw new Error("no delete control in the row");
  return button as HTMLElement;
}
