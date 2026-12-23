// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { PublicAgent } from "@/lib/agents/agents.config";
import type { PublicBuilderListing } from "@/lib/catalog/template-store";
import AgentsPage from "./page";

/**
 * Component wiring of the /agents row delete-confirm dialog (#484, copy
 * single-sourced in lib/catalog/delete-confirm.ts since #432): the row's
 * Delete/Remove opens the styled confirm (the unpublish dialog's
 * pattern) instead of the native `confirm()`, rendering that function's
 * message verbatim. The blast-radius line — since #481, the installer
 * copies tombstone into the Removed state (agents stop, past chats stay
 * viewable) — fires ONLY when the row's #414 publish-state read (lazy)
 * landed and answers live. Since #502 the read answers for org managers
 * too (the same set the Delete button admits), so the manager's view of
 * a member's published row is warned as well. Unknown states (never
 * fetched — a non-manager viewer's peer rows, or a failed read) and
 * no-listing states keep the plain confirm: silence is not a false
 * claim. Cancel and Escape dismiss without deleting; the dialog's Delete
 * fires the SAME DELETE the native confirm used to gate, exactly once.
 *
 * The page's data hooks (session, auth config, can-manage, billing)
 * are mocked at the module boundary and the heavy children (builder
 * form, publish dialog, connectors admin, upgrade dialog, back-to-chat)
 * are stubbed — the surface under test is the table row + the confirm
 * dialog. RTL cleanup in afterEach (vitest's `globals: false` disables
 * auto-cleanup). Follows the repo's component-test template
 * (components/builder/builder-form.test.tsx).
 */

const mockPush = vi.hoisted(() => vi.fn());
const mockReplace = vi.hoisted(() => vi.fn());
const mockGet = vi.hoisted(() => vi.fn<(name: string) => string | null>(() => null));
const mockSearchString = vi.hoisted(() => vi.fn(() => ""));
// Stable identities for the session/auth-config payloads: real hooks
// return referentially stable data between renders. Since #472 the
// catalog-loader effect keys on value primitives, so identity drift no
// longer re-runs it — but the stable singletons stay load-bearing for
// tests that block on assertions (fresh payloads per render used to spin
// the page's pre-#472 object-deps effects into a 1.4M-fetch loop).
const stableSession = vi.hoisted(() => ({
  data: { user: { id: "user-1", name: "Ada", role: "member" } },
  isPending: false,
}));
const stableAuthConfig = vi.hoisted(() => ({
  config: {
    emailAndPassword: false,
    social: [],
    oidc: false,
    authDisabled: false,
    emailVerification: false,
    user: { id: "user-1", name: "Ada", role: "member" },
  },
  loading: false,
}));
// Overridable handles for the two data hooks (#472): the default
// implementations return the stable singletons above (the #470 landmine
// fix — every other test keeps relying on that stability). The
// identity-drift pin swaps fresh-per-call payloads in; its describe's
// afterEach re-establishes these defaults.
const sessionHook = vi.hoisted(() => vi.fn(() => stableSession));
// Typed to the REAL hook's contract (use-auth-config returns
// `config: AuthConfig | null` while loading — the inferred-from-singleton
// shape was narrower than the thing it mocks, which the #472
// readiness-flip pin's null-config phase exposed).
const authConfigHook = vi.hoisted(() =>
  vi.fn<
    () => {
      config: { authDisabled: boolean } | null;
      loading: boolean;
    }
  >(() => stableAuthConfig),
);
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
  useSearchParams: () => ({ get: mockGet, toString: mockSearchString }),
}));

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: {
    useSession: sessionHook,
  },
}));

vi.mock("@/lib/auth/use-auth-config", () => ({
  useAuthConfig: authConfigHook,
}));

// Overridable like the two data hooks above: the #502 fetch-gate pins
// swap the viewer's manage bit in (and their afterEach re-establishes
// this default — the same discipline as the #472 describes).
const canManageHook = vi.hoisted(() =>
  vi.fn(() => ({ canManage: true, loading: false })),
);
vi.mock("@/lib/auth/use-can-manage-agents", () => ({
  useCanManageAgents: canManageHook,
}));

vi.mock("@/lib/billing/use-billing", () => ({
  useBilling: () => ({ billing: null, loading: false }),
}));

vi.mock("@/components/back-to-chat", () => ({
  BackToChat: ({ href = "/app" }: { href?: string }) => <a href={href}>Back to chat</a>,
}));
vi.mock("@/components/builder/builder-form", () => ({
  BuilderForm: ({ mode, onOpenChat, onCancel }: { mode: string; onOpenChat: () => void; onCancel: () => void }) =>
    mode === "edit" ? (
      <>
        <button onClick={onOpenChat}>Open in chat</button>
        <button onClick={onCancel}>Close editor</button>
      </>
    ) : null,
}));
vi.mock("@/components/connectors-admin", () => ({
  ConnectorsAdmin: () => null,
}));
vi.mock("@/components/upgrade-dialog", () => ({ UpgradeDialog: () => null }));
vi.mock("@/components/publish-dialog", () => ({ PublishDialog: () => null }));
// The sync dialog (#435) is a spy: the badge tests assert the OPEN (the
// dialog's content is its own test file's subject), and the #470 refresh
// test asserts the agent prop the page re-renders it with.
const builderUpdateDialogSpy = vi.hoisted(() =>
  vi.fn<(props: { agent: PublicAgent; onRefresh?: () => void }) => null>(
    () => null,
  ),
);
vi.mock("@/components/builder-update-dialog", () => ({
  BuilderUpdateDialog: (props: { agent: PublicAgent }) =>
    builderUpdateDialogSpy(props),
}));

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

/** A member-owned builder row — the #502 org-admin delete flow's
 *  subject: the viewer (user-1, the harness's canManage manager) is NOT
 *  the author, so the author-gated affordances (Edit, Publish control,
 *  sync badge) render nothing — only the manager's Delete. */
const memberBuilderAgent = (): PublicAgent => ({
  ...builderAgent(),
  id: "a4",
  name: "Member Agent",
  authorUserId: "member-9",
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

/** The delete-confirm dialog's copy, as the single-sourced function
 *  composes it (#432 branch, #481 Removed wording on the live branch). */
const BASE_MESSAGE = (name: string) =>
  `Delete agent "${name}"? This cannot be undone.`;
const LIVE_MESSAGE = (name: string) =>
  `${BASE_MESSAGE(name)} Its catalog listing will also be unpublished; workspaces that installed it keep their copy in a removed state — their agents stop (past conversations stay viewable) and nothing can restore them.`;

function stubPageFetch(
  publishListing: PublicBuilderListing | null | undefined,
  agents: PublicAgent[],
  opts: { publishStatus?: number; deleteStatus?: number } = {},
) {
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = init?.method ?? "GET";
      const jsonRes = (body: unknown, status = 200) => ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
      });
      if (url === "/api/agents") return jsonRes(agents);
      if (/^\/api\/agents\/builder\/[^/]+\/publish$/.test(url)) {
        if (opts.publishStatus) {
          return jsonRes({ error: "read failed" }, opts.publishStatus);
        }
        return jsonRes({ listing: publishListing ?? null });
      }
      if (method === "DELETE" && /^\/api\/agents\/[^/]+$/.test(url)) {
        const status = opts.deleteStatus ?? 200;
        return jsonRes(status === 200 ? {} : { error: "Delete failed" }, status);
      }
      if (url === "/api/models") return jsonRes({ models: [] });
      if (url === "/api/tools") return jsonRes({ tools: [] });
      if (url === "/api/credentials") {
        return jsonRes({ credentials: [], catalog: {} });
      }
      if (url === "/api/connectors") return jsonRes({ connectors: [] });
      return jsonRes({}, 404);
    },
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** How many DELETE /api/agents/[id] calls the stub has served — the
 *  "the delete fired exactly once" counter. */
function deleteCallCount(
  fetchMock: ReturnType<typeof stubPageFetch>,
): number {
  return fetchMock.mock.calls.filter(
    (call) =>
      String(call[0]).match(/^\/api\/agents\/[^/]+$/) &&
      (call[1]?.method ?? "GET") === "DELETE",
  ).length;
}

describe("AgentsPage — editing from chat", () => {
  afterEach(() => {
    cleanup();
    mockGet.mockReset().mockReturnValue(null);
    mockSearchString.mockReset().mockReturnValue("");
    mockPush.mockClear();
    mockReplace.mockReset();
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    vi.unstubAllGlobals();
  });

  it("opens the requested builder editor and returns to its conversation", async () => {
    Object.defineProperty(Element.prototype, "scrollIntoView", { value: vi.fn(), configurable: true });
    const params = new URLSearchParams({ edit: "a1", fromAgent: "a1", fromThread: "t1" });
    mockGet.mockImplementation((name) => params.get(name));
    stubPageFetch(null, [builderAgent()]);
    render(<AgentsPage />);

    await screen.findByRole("heading", { name: "Edit Research Agent" });
    fireEvent.click(screen.getByRole("button", { name: "Open in chat" }));
    expect(mockPush).toHaveBeenCalledWith("/app?agent=a1&thread=t1");
  });

  it("refuses the shortcut for a builder agent authored by another member", async () => {
    mockGet.mockImplementation((name) => name === "edit" ? "a1" : null);
    stubPageFetch(null, [{ ...builderAgent(), authorUserId: "another-member" }]);
    render(<AgentsPage />);

    await screen.findByText("This agent is unavailable to edit.");
    expect(screen.queryByRole("heading", { name: "Edit Research Agent" })).toBeNull();
  });

  it("closes to the agents list and keeps the original conversation link", async () => {
    Object.defineProperty(Element.prototype, "scrollIntoView", { value: vi.fn(), configurable: true });
    let params = new URLSearchParams({ edit: "a1", fromAgent: "a1", fromThread: "t1" });
    mockGet.mockImplementation((name) => params.get(name));
    mockSearchString.mockImplementation(() => params.toString());
    mockReplace.mockImplementation((href: string) => {
      params = new URL(href, "http://localhost").searchParams;
    });
    stubPageFetch(null, [builderAgent()]);
    const view = render(<AgentsPage />);

    const close = await screen.findByRole("button", { name: "Close editor" });
    expect(screen.queryByRole("button", { name: /^Close$/ })).toBeNull();
    fireEvent.click(close);
    view.rerender(<AgentsPage />);

    expect(screen.queryByRole("heading", { name: "Edit Research Agent" })).toBeNull();
    expect(screen.getByRole("heading", { name: /Configured agents/ })).toBe(document.activeElement);
    expect(screen.getByRole("link", { name: "Back to chat" }).getAttribute("href")).toBe("/app?agent=a1&thread=t1");
    expect(mockReplace).toHaveBeenCalledWith("/agents?fromAgent=a1&fromThread=t1", { scroll: false });
    expect(mockPush).not.toHaveBeenCalled();
  });
});

/** Opens the dialog from a row: the row's Delete/Remove control, scoped
 *  by the row containing the agent's name cell (RTL context scoping). */
async function openRowConfirm(nameCell: HTMLElement) {
  const row = nameCell.closest("tr");
  if (!row) throw new Error("the name cell is not inside a table row");
  const button = Array.from(row.querySelectorAll("button")).find(
    (b) => b.textContent === "Delete" || b.textContent === "Remove",
  );
  if (!button) throw new Error("no delete control in the row");
  fireEvent.click(button as HTMLElement);
  return await screen.findByRole("dialog");
}

describe("AgentsPage — the row delete-confirm dialog (#484)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("a builder agent with a LIVE listing shows the Removed-semantics blast-radius line; its Delete fires the DELETE once", async () => {
    const fetchMock = stubPageFetch(liveListing(), [builderAgent()]);
    render(<AgentsPage />);
    // The agent renders in the desktop table AND the mobile card list —
    // either affordance opens the same dialog.
    const cells = await screen.findAllByText("Research Agent");
    // The lazy #414 publish-state read must have LANDED before the
    // click — the "Published" chip renders exactly when the ready state
    // answers live. Without this wait the confirm races the read and
    // falls back to the base message (the unknown-state branch).
    await screen.findAllByText("Published");
    const dialog = await openRowConfirm(cells[0]);
    // The dialog renders the single-sourced message verbatim — with the
    // #481-reconciled blast radius (tombstoned into Removed, not
    // "paused").
    expect(within(dialog).getByText(LIVE_MESSAGE("Research Agent"))).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeTruthy();
    const confirmButton = within(dialog).getByRole("button", { name: "Delete" });
    expect(deleteCallCount(fetchMock)).toBe(0);
    fireEvent.click(confirmButton);
    await waitFor(() => expect(deleteCallCount(fetchMock)).toBe(1));
    // One click, one DELETE — and the dialog closed on the success.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(deleteCallCount(fetchMock)).toBe(1);
  });

  it("a builder agent whose publish-state read answers no listing shows only the base copy; Cancel dismisses without deleting", async () => {
    const fetchMock = stubPageFetch(null, [builderAgent()]);
    render(<AgentsPage />);
    const cells = await screen.findAllByText("Research Agent");
    const dialog = await openRowConfirm(cells[0]);
    expect(within(dialog).getByText(BASE_MESSAGE("Research Agent"))).toBeTruthy();
    // ONLY the base line — the blast radius must never render on a
    // no-listing state.
    expect(within(dialog).queryByText(/removed state/)).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(deleteCallCount(fetchMock)).toBe(0);
  });

  it("an org admin deleting a member's PUBLISHED builder agent sees the blast-radius line (#502)", async () => {
    const fetchMock = stubPageFetch(liveListing(), [memberBuilderAgent()]);
    render(<AgentsPage />);
    const cells = await screen.findAllByText("Member Agent");
    // The widened lazy read fires for the manager's view of the member's
    // row — the fetch gate now mirrors the route's widened gate (the
    // same canManageAgents set the Delete button admits).
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some((c) => String(c[0]).endsWith("/publish")),
      ).toBe(true),
    );
    // ...and it must LAND before the ask: the confirm captures the
    // state at click time (#484), and a non-authored row renders no
    // "Published" chip to wait for — flush the read's promise chain and
    // its state commit (the file's standard act-drain).
    await act(async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    const dialog = await openRowConfirm(cells[0]);
    // The SAME Removed-semantics disclosure the author gets — this is
    // the case the issue names: the deleter didn't publish the listing.
    expect(within(dialog).getByText(LIVE_MESSAGE("Member Agent"))).toBeTruthy();
  });

  it("an org admin deleting a member's UNPUBLISHED builder agent sees only the base copy — no invented blast radius", async () => {
    const fetchMock = stubPageFetch(null, [memberBuilderAgent()]);
    render(<AgentsPage />);
    const cells = await screen.findAllByText("Member Agent");
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some((c) => String(c[0]).endsWith("/publish")),
      ).toBe(true),
    );
    await act(async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    const dialog = await openRowConfirm(cells[0]);
    // The read answered no listing: ONLY the base line — the widened
    // read must never fabricate a warning.
    expect(within(dialog).getByText(BASE_MESSAGE("Member Agent"))).toBeTruthy();
    expect(within(dialog).queryByText(/removed state/)).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(deleteCallCount(fetchMock)).toBe(0);
  });

  it("Escape dismisses the confirm without deleting", async () => {
    const fetchMock = stubPageFetch(null, [builderAgent()]);
    render(<AgentsPage />);
    const cells = await screen.findAllByText("Research Agent");
    await openRowConfirm(cells[0]);
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(deleteCallCount(fetchMock)).toBe(0);
  });

  it("an in-flight DELETE locks the dialog: no second delete, no mid-flight cancel", async () => {
    const fetchMock = stubPageFetch(liveListing(), [builderAgent()]);
    render(<AgentsPage />);
    const cells = await screen.findAllByText("Research Agent");
    await screen.findAllByText("Published");
    const dialog = await openRowConfirm(cells[0]);
    // Defer the DELETE: the first click starts an in-flight round-trip
    // that nothing resolves until the test says so.
    let resolveDelete: (value: {
      ok: boolean;
      status: number;
      json: () => Promise<Record<string, never>>;
    }) => void = () => {};
    const okRes = {
      ok: true,
      status: 200,
      json: async () => ({} as Record<string, never>),
    };
    fetchMock.mockImplementationOnce((input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (
        /^\/api\/agents\/[^/]+$/.test(url) &&
        (init?.method ?? "GET") === "DELETE"
      ) {
        return new Promise<typeof okRes>((resolve) => {
          resolveDelete = resolve;
        });
      }
      const base = fetchMock.getMockImplementation();
      return base ? base(input, init) : Promise.resolve(okRes);
    });
    const confirmButton = within(dialog).getByRole("button", { name: "Delete" });
    fireEvent.click(confirmButton);
    await waitFor(() => expect(deleteCallCount(fetchMock)).toBe(1));
    // While the DELETE is in flight: a second click and an Escape both
    // no-op — the busy lock — so the delete fires exactly once and the
    // dialog cannot be dismissed mid-flight.
    fireEvent.click(confirmButton);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeTruthy();
    expect(deleteCallCount(fetchMock)).toBe(1);
    resolveDelete(okRes);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a FAILED publish-state read falls back to the base copy — the ask is never blocked on the read", async () => {
    stubPageFetch(liveListing(), [builderAgent()], { publishStatus: 500 });
    render(<AgentsPage />);
    const cells = await screen.findAllByText("Research Agent");
    // The read ERRORED before the ask: the row shows the muted
    // Publish-unavailable affordance, so the dialog below is provably
    // opened from the error branch — not from a read still in flight.
    await screen.findAllByText("Publish unavailable");
    const dialog = await openRowConfirm(cells[0]);
    // The dialog keeps the plain confirm: silence is not a false claim,
    // and the delete stays one click away.
    expect(within(dialog).getByText(BASE_MESSAGE("Research Agent"))).toBeTruthy();
    expect(within(dialog).queryByText(/removed state/)).toBeNull();
  });

  it("a manual agent never fetches a publish state and shows only the base copy", async () => {
    const fetchMock = stubPageFetch(liveListing(), [manualAgent()]);
    render(<AgentsPage />);
    const cells = await screen.findAllByText("Manual Agent");
    const dialog = await openRowConfirm(cells[0]);
    expect(within(dialog).getByText(BASE_MESSAGE("Manual Agent"))).toBeTruthy();
    // The #414 read is builder-only — a manual row's delete cannot be
    // warned off a listing that does not exist.
    expect(
      fetchMock.mock.calls.filter((c) => String(c[0]).endsWith("/publish")),
    ).toHaveLength(0);
    // Confirming the manual agent's delete still goes through the dialog.
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(deleteCallCount(fetchMock)).toBe(1));
  });
});

/** How many of the catalog-loader's four fetches (/api/models, /api/tools,
 *  /api/credentials, /api/connectors) the stub has served — the counter
 *  the #472 identity-drift pin keys on. */
function catalogFetchCount(
  fetchMock: ReturnType<typeof stubPageFetch>,
): number {
  const catalogPaths = [
    "/api/models",
    "/api/tools",
    "/api/credentials",
    "/api/connectors",
  ];
  return fetchMock.mock.calls.filter((call) =>
    catalogPaths.includes(String(call[0])),
  ).length;
}

describe("AgentsPage — the update-available badge (#435)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    builderUpdateDialogSpy.mockClear();
  });

  /** A builder INSTALL (managed row) the current user owns — the sync
   *  route's own gate (`authorUserId === viewer`) — carrying the
   *  server-stamped update state. */
  const installedAgent = (
    overrides: Partial<PublicAgent> = {},
  ): PublicAgent => ({
    id: "a3",
    name: "Installed Agent",
    description: "A builder install",
    orgId: "o1",
    authMode: "jwt",
    hasJwtSecret: true,
    jwtSecretStatus: "set",
    origin: "builder",
    sourceTemplateId: "tpl-3",
    authorUserId: "user-1",
    builderUpdateAvailable: true,
    builderUpdatePreview: {
      instructionsUpdated: true,
      toolsAdded: [],
      toolsRemoved: [],
      knowledgeContractChanged: false,
      knowledgeMergeAvailable: false,
      newCredentialNeeds: [],
    },
    ...overrides,
  });

  it("renders the badge on both surfaces for the installer and opens the dialog", async () => {
    stubPageFetch(liveListing(), [installedAgent()]);
    render(<AgentsPage />);
    // The desktop table row AND the mobile card both carry it.
    const badges = await screen.findAllByText("Update available");
    expect(badges).toHaveLength(2);
    fireEvent.click(badges[0]);
    await waitFor(() => expect(builderUpdateDialogSpy).toHaveBeenCalledTimes(1));
    const props = builderUpdateDialogSpy.mock.calls[0][0] as {
      agent: PublicAgent;
    };
    expect(props.agent.id).toBe("a3");
    expect(props.agent.builderUpdatePreview?.instructionsUpdated).toBe(true);
  });

  it("renders no badge when the copy is up to date", async () => {
    stubPageFetch(liveListing(), [
      installedAgent({ builderUpdateAvailable: undefined, builderUpdatePreview: undefined }),
    ]);
    render(<AgentsPage />);
    await screen.findAllByText("Installed Agent");
    expect(screen.queryAllByText("Update available")).toHaveLength(0);
    expect(builderUpdateDialogSpy).not.toHaveBeenCalled();
  });

  it("renders no badge for a non-author viewer — the route would 403 them", async () => {
    stubPageFetch(liveListing(), [
      installedAgent({ authorUserId: "someone-else" }),
    ]);
    render(<AgentsPage />);
    await screen.findAllByText("Installed Agent");
    expect(screen.queryAllByText("Update available")).toHaveLength(0);
    expect(builderUpdateDialogSpy).not.toHaveBeenCalled();
  });

  it("a refused-merge refresh (#470) re-renders the open dialog from the FRESH list row", async () => {
    // The merge-preview override: the checkbox rides the row's
    // `knowledgeMergeAvailable` (presence on both snapshots).
    const mergePreview = (available: boolean) => ({
      instructionsUpdated: false,
      toolsAdded: [],
      toolsRemoved: [],
      knowledgeContractChanged: false,
      knowledgeMergeAvailable: available,
      newCredentialNeeds: [],
    });
    // The dialog opens on the row captured at click time — the stale
    // snapshot that still offers the merge.
    stubPageFetch(liveListing(), [
      installedAgent({ builderUpdatePreview: mergePreview(true) }),
    ]);
    render(<AgentsPage />);
    const badges = await screen.findAllByText("Update available");
    fireEvent.click(badges[0]);
    await waitFor(() => expect(builderUpdateDialogSpy).toHaveBeenCalledTimes(1));
    const openProps = builderUpdateDialogSpy.mock.calls[0][0] as {
      agent: PublicAgent;
      onRefresh?: () => void;
    };
    expect(openProps.agent.builderUpdatePreview?.knowledgeMergeAvailable).toBe(
      true,
    );
    // A refused merge confirm (#470) fires the dialog's onRefresh: the
    // parent refetches WITHOUT the toast. Swap the stub so the refetch
    // answers the fresh row (the merge no longer offered), then fire
    // the captured callback.
    stubPageFetch(liveListing(), [
      installedAgent({ builderUpdatePreview: mergePreview(false) }),
    ]);
    await act(async () => {
      openProps.onRefresh?.();
      // Flush the refetch's promise chain (the fetchRef indirection).
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    // The open dialog renders the CURRENT list's row for its id — the
    // fresh preview reaches the dialog's props, not the stale captured
    // snapshot (the #470 dead-checkbox clear). The latest spy call is
    // the dialog's live render.
    await waitFor(() => {
      const latest =
        builderUpdateDialogSpy.mock.calls[
          builderUpdateDialogSpy.mock.calls.length - 1
        ];
      const props = latest[0] as { agent: PublicAgent };
      expect(props.agent.builderUpdatePreview?.knowledgeMergeAvailable).toBe(
        false,
      );
    });
    // The no-toast half: the sync did NOT land, so the success toast
    // must never appear (a wiring mutant that passes handleSynced here
    // would toast "Your copy is up to date." on a refusal).
    expect(screen.queryByText("Your copy is up to date.")).toBeNull();
  });
});

describe("AgentsPage — the one-shot catalog load's identity discipline (#472)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    // Re-establish the harness's stable singletons (the #470/#471
    // landmine fix): the identity-drift pin below swaps fresh-per-call
    // payloads in, and this reset guarantees the swap never leaks past
    // its test.
    sessionHook.mockImplementation(() => stableSession);
    authConfigHook.mockImplementation(() => stableAuthConfig);
  });

  it("the one-shot catalog load survives a re-render with NEW hook object identities (same values)", async () => {
    // The #472 hardening pin: the catalog-loader effect lists VALUE
    // primitives as deps, so a re-render whose useSession/useAuthConfig
    // return fresh-but-equal objects (same values, new identity on every
    // call — the accident the fix removes the load's dependency on) must
    // NOT re-fire it. Exactly one rerender and a single count-invariance
    // assertion — deliberately not an assertion that the count grew
    // (that would validate the mutant instead of pinning the fix).
    sessionHook.mockImplementation(() => ({
      data: { ...stableSession.data },
      isPending: false,
    }));
    authConfigHook.mockImplementation(() => ({
      config: { ...stableAuthConfig.config },
      loading: false,
    }));
    const fetchMock = stubPageFetch(null, []);
    // rerender comes off render's return (RTL has no standalone export).
    const { rerender } = render(<AgentsPage />);
    // Capture BEFORE any await. render/rerender are synchronous acts —
    // the mount's one-shot load has fired (the sanity check below keeps
    // this pin from passing vacuously if the load ever stops firing),
    // while the loaders' promise continuations are still pending. Awaiting
    // here would let an identity-drift mutant's re-render loop spin inside
    // React's async act drain — which only resolves once React quiesces,
    // and a drift mutant never does — turning this pin into a 30s timeout
    // instead of a clean count-invariance failure.
    const count = catalogFetchCount(fetchMock);
    expect(count).toBeGreaterThan(0);
    rerender(<AgentsPage />);
    expect(catalogFetchCount(fetchMock)).toBe(count);
    // Only reached on the fix path: quiesce the initial load inside act so
    // its setStates don't land outside act (an identity-drift mutant never
    // gets here — the assertion above already failed it).
    await act(async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    expect(catalogFetchCount(fetchMock)).toBe(count);
  });

  it("fires exactly one load when the config lands AFTER the session — the arrival order the one-shot was built for (#472)", async () => {
    // The readiness-flip pin, complementing the drift pin above: render
    // with the session resolved and the config still pending (the exact
    // order the effect's comment documents), assert nothing loaded, then
    // flip the config to ready and assert EXACTLY one load (the four
    // catalog endpoints once). A mutant that drops `configReady` from the
    // deps never re-runs the effect at the flip — the guard is only
    // re-evaluated on a dep change — so the count stays 0 and this fails
    // cleanly; the stable singletons are fine here (drift is not under
    // test), so no override and no spin hazard.
    authConfigHook.mockImplementation(() => ({
      config: null,
      loading: true,
    }));
    const fetchMock = stubPageFetch(null, []);
    const { rerender } = render(<AgentsPage />);
    // Sync assert before any await (the same act-drain reasoning as the
    // drift pin above): phase 1's guard blocks on !configReady — nothing
    // fetched.
    expect(catalogFetchCount(fetchMock)).toBe(0);
    // Phase 2: the config lands (the harness's stable singleton — a new
    // VALUE is what matters here, not a new identity).
    authConfigHook.mockImplementation(() => stableAuthConfig);
    rerender(<AgentsPage />);
    expect(catalogFetchCount(fetchMock)).toBe(4);
    // Only reached on the fix path: quiesce the load's setStates inside
    // act (a dropped-`configReady` mutant never gets here — the assertion
    // above already failed it at 0).
    await act(async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    expect(catalogFetchCount(fetchMock)).toBe(4);
  });
});

describe("AgentsPage — the publish-state fetch gate mirrors the read's widened gate (#502)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    canManageHook.mockImplementation(() => ({ canManage: true, loading: false }));
  });

  it("a plain member's view of a peer's builder row issues no publish-state read (the route would 403 them)", async () => {
    // The widening stops at managers: a member viewer's fetch gate
    // skips peer rows entirely — no request, no leak (the widened route
    // would 403 them anyway; the UI must not even knock).
    canManageHook.mockImplementation(() => ({ canManage: false, loading: false }));
    const fetchMock = stubPageFetch(liveListing(), [memberBuilderAgent()]);
    render(<AgentsPage />);
    await screen.findAllByText("Member Agent");
    // Quiesce the list load + any (wrongly) kicked reads before counting.
    await act(async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    expect(
      fetchMock.mock.calls.filter((c) => String(c[0]).endsWith("/publish")),
    ).toHaveLength(0);
  });

  it("a plain member's OWN builder row still fetches its publish state (the author branch is role-independent)", async () => {
    canManageHook.mockImplementation(() => ({ canManage: false, loading: false }));
    const fetchMock = stubPageFetch(null, [builderAgent()]);
    render(<AgentsPage />);
    await screen.findAllByText("Research Agent");
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some((c) => String(c[0]).endsWith("/publish")),
      ).toBe(true),
    );
  });
});
