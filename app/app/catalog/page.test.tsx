// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { PublicAgent } from "@/lib/agents/agents.config";
import type { CatalogSurfaceEntry } from "@/lib/catalog/catalog.config";
import CatalogPage from "./page";

/**
 * Component-level wiring of the in-app catalog's builder-origin cards
 * (#414): the author·org attribution (and its null fallback), the
 * owned-copy framing (CTA + check line), the three-state knowledge
 * preview fetched lazily per card (copied / empty / none — with the
 * fail-closed error+retry and the 400 source-gone silence), and the
 * install() message keying off `installed: false` for the builder
 * already-installed no-op.
 *
 * The page-data hooks (can-manage, billing) are mocked at the module
 * boundary (next/navigation too — the page passes router.push as the
 * report dialog's 401 hook); fetch is stubbed per route. RTL cleanup
 * runs in afterEach
 * (vitest's `globals: false` disables auto-cleanup). Follows the repo's
 * component-test template (components/builder/builder-form.test.tsx).
 */

vi.mock("@/lib/auth/use-can-manage-agents", () => ({
  useCanManageAgents: () => ({ canManage: true, loading: false }),
}));
vi.mock("@/lib/auth/auth-client", () => ({
  authClient: { useSession: () => ({ data: { user: { id: "installer" } } }) },
}));
vi.mock("@/lib/auth/use-auth-config", () => ({
  useAuthConfig: () => ({ config: null }),
}));

vi.mock("@/lib/billing/use-billing", () => ({
  useBilling: () => ({ billing: null, loading: false }),
}));

// The page passes the report dialog's 401 hook as router.push("/login")
// — the router is mocked so the page renders (and the hook is pinnable).
const mockPush = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
}));

const PLATFORM: CatalogSurfaceEntry = {
  id: "tpl-platform",
  slug: "flight-finder",
  name: "Flight Finder",
  tagline: "Find cheap flights",
  description: "Searches live fares",
  category: "Travel",
  endpoint: "http://backend.example.com/agent",
  authMode: "none",
  hasJwtSecret: false,
  sortOrder: 0,
  isActive: true,
  origin: "platform",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function builderEntry(
  overrides: Partial<Extract<CatalogSurfaceEntry, { origin: "builder" }>> = {},
): CatalogSurfaceEntry {
  return {
    id: "tpl-builder",
    slug: "weather-bot",
    name: "Weather Bot",
    tagline: "Live forecasts",
    description: "Forecasts by city",
    origin: "builder",
    authorName: "Ada Lovelace",
    authorOrgName: "Tack UI",
    createdAt: "2026-01-02T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    ...overrides,
  };
}

type StubOptions = {
  /** The GET /api/catalog list answer. */
  catalog?: CatalogSurfaceEntry[];
  agents?: PublicAgent[];
  credentials?: { provider: string; fields: string[] }[];
  /** GET /api/catalog/[id] per builder card (the knowledge preview). */
  detailByListing?: Record<string, { status: number; body: unknown }>;
  /** POST install results, by template id. */
  installResults?: Record<string, { status: number; body: unknown }>;
  installWithMcp?: (body: unknown) => { status: number; body: unknown };
  /** DELETE takedown results (#415), keyed by the AGENT id the route is
   *  addressed by (/api/agents/builder/[id]/publish). */
  takedownResults?: Record<string, { status: number; body: unknown }>;
  /** POST report results (#415), keyed by the listing id. */
  reportResults?: Record<string, { status: number; body: unknown }>;
};

function stubFetch(options: StubOptions) {
  const calls = {
    installs: [] as string[],
    takedowns: [] as string[],
    reports: [] as string[],
    catalogGets: 0,
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const json = (body: unknown, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });
    if (url === "/api/catalog" && method === "GET") {
      calls.catalogGets += 1;
      return json(options.catalog ?? []);
    }
    if (url === "/api/agents" && method === "GET") {
      return json(options.agents ?? []);
    }
    if (url === "/api/credentials" && method === "GET") {
      return json({ credentials: options.credentials ?? [] });
    }
    const detail = url.match(/^\/api\/catalog\/([^/]+)$/);
    if (detail && method === "GET") {
      const r = options.detailByListing?.[detail[1]!];
      if (!r) return json({ error: "unexpected detail in this test" }, 500);
      return json(r.body, r.status);
    }
    const install = url.match(/^\/api\/catalog\/([^/]+)\/install$/);
    if (install && method === "POST") {
      calls.installs.push(install[1]!);
      const r = init?.body && options.installWithMcp
        ? options.installWithMcp(JSON.parse(String(init.body)))
        : options.installResults?.[install[1]!];
      if (!r) return json({ error: "unexpected install in this test" }, 500);
      return json(r.body, r.status);
    }
    const takedown = url.match(/^\/api\/agents\/builder\/([^/]+)\/publish$/);
    if (takedown && method === "DELETE") {
      calls.takedowns.push(takedown[1]!);
      const r = options.takedownResults?.[takedown[1]!];
      if (!r) return json({ error: "unexpected takedown in this test" }, 500);
      return json(r.body, r.status);
    }
    const report = url.match(/^\/api\/catalog\/([^/]+)\/report$/);
    if (report && method === "POST") {
      calls.reports.push(report[1]!);
      const r = options.reportResults?.[report[1]!];
      if (!r) return json({ error: "unexpected report in this test" }, 500);
      return json(r.body, r.status);
    }
    return json({ error: `unrouted fetch: ${method} ${url}` }, 500);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, calls };
}

function renderPage() {
  return render(<CatalogPage />);
}

describe("CatalogPage — builder-origin cards (#414)", () => {
  beforeEach(() => {
    mockPush.mockClear();
    stubFetch({ catalog: [PLATFORM, builderEntry()] });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("renders the attribution line and the owned-copy framing — no plan badge on a builder card", async () => {
    renderPage();

    expect(await screen.findByText("Weather Bot")).toBeTruthy();
    // The byline: who published it, from which workspace.
    expect(screen.getByText("by Ada Lovelace · Tack UI")).toBeTruthy();
    // The owned-copy CTA (not the platform "Add to workspace").
    expect(screen.getByRole("button", { name: "Install your own copy" })).toBeTruthy();
    // The platform card keeps its own framing right next to it.
    expect(screen.getByText("by Flight Finder".replace("by ", ""))).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add to workspace" })).toBeTruthy();
    expect(screen.getByText("Travel")).toBeTruthy();
    // The header defers to the card-level requirement hints (#487) — no
    // blanket "no configuration needed" promise for builder listings
    // (BYOK key, knowledge-base copy) to contradict on first run.
    expect(
      screen.getByText(
        "Add agents to your workspace. Cards show what each agent needs to run.",
      ),
    ).toBeTruthy();
  });

  it("shows what an MCP listing needs and installs after the user chooses a workspace server", async () => {
    const installWithMcp = vi.fn(() => ({ status: 201, body: { installed: true } }));
    const { calls } = stubFetch({
      catalog: [builderEntry({ requiresMcp: true })],
      installResults: { "tpl-builder": { status: 409, body: {
        code: "MCP_SETUP_REQUIRED",
        mcpSetup: {
          requirements: [{ id: "author-server", name: "Docs search", tools: ["find_doc"] }],
          servers: [{ id: "local-server", name: "Workspace docs" }],
        },
      } } },
      installWithMcp,
    });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Set up and install" }));
    const dialog = await screen.findByRole("dialog", { name: "Set up MCP servers" });
    expect(within(dialog).getByText("Docs search")).toBeTruthy();
    expect(within(dialog).getByText("1 required tool")).toBeTruthy();
    const submit = within(dialog).getByRole("button", { name: "Check and install" });
    expect(submit).toHaveProperty("disabled", true);
    expect(calls.installs).toHaveLength(1);
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Workspace server for Docs search" }), { target: { value: "local-server" } });
    fireEvent.click(submit);
    expect(await screen.findByText("Weather Bot was added to your workspace.")).toBeTruthy();
    expect(installWithMcp).toHaveBeenCalledWith({ mcpServers: [{ requiredId: "author-server", serverId: "local-server" }] });
  });

  it("null attribution falls back to the honest collective — never a raw id or an empty by", async () => {
    stubFetch({ catalog: [builderEntry({ authorName: null, authorOrgName: null })] });
    renderPage();
    expect(await screen.findByText("by a workspace member")).toBeTruthy();
  });

  it("the knowledge preview (copied): KB name + doc count + the provider key line", async () => {
    stubFetch({
      catalog: [builderEntry()],
      detailByListing: {
        "tpl-builder": {
          status: 200,
          body: {
            ...builderEntry(),
            knowledge: {
              state: "copied",
              name: "Docs",
              docCount: 3,
              requiresEmbeddingKey: true,
              provider: "openai",
              model: "text-embedding-3-small",
            },
          },
        },
      },
    });
    renderPage();

    await screen.findByText("Weather Bot");
    await screen.findByText(/includes a copy of the knowledge base/i);
    expect(screen.getByText(/3 documents/i)).toBeTruthy();
    expect(screen.getByText(/runs with your own openai key/i)).toBeTruthy();
  });

  it("the knowledge preview (empty): the empty-KB line + the key line", async () => {
    stubFetch({
      catalog: [builderEntry()],
      detailByListing: {
        "tpl-builder": {
          status: 200,
          body: {
            ...builderEntry(),
            knowledge: {
              state: "empty",
              name: "Docs",
              requiresEmbeddingKey: true,
              provider: "openai",
            },
          },
        },
      },
    });
    renderPage();

    await screen.findByText(/includes an empty knowledge base/i);
    expect(screen.getByText(/for your own documents/i)).toBeTruthy();
    expect(screen.getByText(/runs with your own openai key/i)).toBeTruthy();
  });

  it("the knowledge preview (none): NOTHING — no knowledge line at all", async () => {
    stubFetch({
      catalog: [builderEntry()],
      detailByListing: {
        "tpl-builder": {
          status: 200,
          body: { ...builderEntry(), knowledge: { state: "none" } },
        },
      },
    });
    renderPage();

    await screen.findByText("Weather Bot");
    // Settled: no knowledge section rendered for the none state.
    await waitFor(() =>
      expect(screen.queryByText(/knowledge base/i)).toBeNull(),
    );
  });

  it("a failed preview read is a muted retry line — never a silent none", async () => {
    stubFetch({
      catalog: [builderEntry()],
      detailByListing: {
        // The route's own error copy is what surfaces (extractErrorMessage
        // prefers the body's error over the fallback).
        "tpl-builder": {
          status: 500,
          body: { error: "Couldn't load the listing — please try again." },
        },
      },
    });
    renderPage();

    await screen.findByText(/couldn't load the listing — please try again/i);
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("a 400 (source gone) renders no knowledge line", async () => {
    stubFetch({
      catalog: [builderEntry()],
      detailByListing: {
        "tpl-builder": {
          status: 400,
          body: { error: "This listing's source agent is gone — no longer available." },
        },
      },
    });
    renderPage();

    await screen.findByText("Weather Bot");
    await waitFor(() =>
      expect(screen.queryByText(/knowledge base/i)).toBeNull(),
    );
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("the builder install no-op (installed: false) messages the owned copy — never 'up to date'", async () => {
    stubFetch({
      catalog: [builderEntry()],
      detailByListing: {
        "tpl-builder": {
          status: 200,
          body: { ...builderEntry(), knowledge: { state: "none" } },
        },
      },
      installResults: {
        "tpl-builder": {
          status: 200,
          body: { installed: false, updated: false, kbState: "none" },
        },
      },
    });
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Install your own copy" }));
    await screen.findByText(/your workspace already has its own copy of weather bot/i);
  });
});

const INSTALLED_COPY: PublicAgent = {
  id: "installed-agent",
  name: "Weather Bot",
  description: "Forecasts by city",
  orgId: "installing-workspace",
  sourceTemplateId: "tpl-builder",
  authorUserId: "installer",
  origin: "builder",
  authMode: "none",
  hasJwtSecret: false,
  jwtSecretStatus: "none",
  requirements: {
    model: {
      provider: "openai-responses",
      id: "gpt-4.1-mini",
      name: "OpenAIResponses",
      depKey: "openai_api_key",
      platformTier: false,
    },
    tools: [],
    connectors: [],
  },
};

describe("CatalogPage — listing and chat handoffs", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });

  const cardDetail = { "tpl-builder": { status: 200, body: { knowledge: { state: "none" } } } };

  it("opens key setup for the model's vendor after installing a new copy", async () => {
    stubFetch({
      catalog: [builderEntry()],
      detailByListing: cardDetail,
      installResults: { "tpl-builder": { status: 201, body: { installed: true, agent: INSTALLED_COPY } } },
    });
    // The returned agent is usable immediately if the list refresh fails.
    const fetchMock = vi.mocked(fetch);
    const fetchRoute = fetchMock.getMockImplementation()!;
    let installed = false;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === "/api/agents" && installed) return new Response(null, { status: 503 });
      const response = await fetchRoute(input, init);
      if (init?.method === "POST") installed = true;
      return response;
    });
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Install your own copy" }));
    const addKey = await screen.findByRole("link", { name: "Add API key" });
    expect(addKey.getAttribute("href")).toBe("/app/credentials#key-openai");
    expect(screen.getByText("OpenAI API key required")).toBeTruthy();
    expect(screen.getByText("Installed", { exact: true })).toBeTruthy();
  });

  it("focuses the linked listing and opens the workspace's installed agent when its key is saved", async () => {
    window.history.replaceState(null, "", "/app/catalog#weather-bot");
    stubFetch({
      catalog: [builderEntry()],
      agents: [INSTALLED_COPY],
      credentials: [{ provider: "openai", fields: ["api_key"] }],
      detailByListing: cardDetail,
    });
    renderPage();

    const chat = await screen.findByRole("link", { name: "Open in chat" });
    expect(chat.getAttribute("href")).toBe("/app?agent=installed-agent");
    expect(screen.getByRole("link", { name: "Change knowledge base" }).getAttribute("href")).toBe("/agents?knowledge=installed-agent");
    const listing = screen.getByRole("article", { name: "Weather Bot" });
    expect(listing.id).toBe("weather-bot");
    expect(document.activeElement).toBe(listing);
  });
});

/* ------------------------------------------------------------------------ */
/* Moderation affordances (#415)                                            */
/* ------------------------------------------------------------------------ */

describe("CatalogPage — the report + takedown affordances (#415)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    mockPush.mockClear();
  });

  it("builder cards carry Report for every viewer and NO takedown without the server-derived bit", async () => {
    stubFetch({
      catalog: [PLATFORM, builderEntry()],
      detailByListing: {
        "tpl-builder": {
          status: 200,
          body: { ...builderEntry(), knowledge: { state: "none" } },
        },
      },
    });
    renderPage();

    await screen.findByText("Weather Bot");
    // Exactly one Report control — on the builder card only; platform
    // templates are operator-curated and out of moderation scope.
    expect(screen.getAllByRole("button", { name: "Report" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Takedown" })).toBeNull();
  });

  it("the takedown control opens the styled ask and confirming calls the publish DELETE by the AGENT id", async () => {
    const { calls } = stubFetch({
      catalog: [builderEntry({ canTakedown: true, sourceAgentId: "agent-9" })],
      detailByListing: {
        "tpl-builder": {
          status: 200,
          body: { ...builderEntry(), knowledge: { state: "none" } },
        },
      },
      takedownResults: {
        "agent-9": { status: 200, body: { ok: true } },
      },
    });
    renderPage();

    // The card's click only OPENS the ask — no route call yet.
    fireEvent.click(await screen.findByRole("button", { name: "Takedown" }));
    const ask = await screen.findByRole("dialog", { name: 'Take down "Weather Bot"' });
    // The confirm copy is truthful per the #414 contract (leaves the
    // catalog; installed copies keep their copy but pause; republish
    // restores) — single-sourced with the admin queue's ask.
    expect(ask.textContent).toContain("leaves the catalog");
    expect(ask.textContent).toContain("keep their copy");
    expect(ask.textContent).toContain("Republishing turns it back on");
    expect(calls.takedowns).toEqual([]);
    // The dialog's confirmed "Take down" fires the takedown.
    fireEvent.click(within(ask).getByRole("button", { name: "Take down" }));
    await screen.findByText(/"weather bot" is no longer published/i);
    expect(calls.takedowns).toEqual(["agent-9"]);
    // The dialog closes on any outcome.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // The refetch happened (the listing left the catalog).
    expect(calls.catalogGets).toBe(2);
  });

  it("Cancel and Escape on the takedown ask never call the route", async () => {
    const { calls } = stubFetch({
      catalog: [builderEntry({ canTakedown: true, sourceAgentId: "agent-9" })],
      detailByListing: {
        "tpl-builder": {
          status: 200,
          body: { ...builderEntry(), knowledge: { state: "none" } },
        },
      },
    });
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Takedown" }));
    fireEvent.click(
      within(await screen.findByRole("dialog", { name: 'Take down "Weather Bot"' })).getByRole(
        "button",
        { name: "Cancel" },
      ),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls.takedowns).toEqual([]);
    expect(calls.catalogGets).toBe(1);
    // Escape dismisses = cancel too.
    fireEvent.click(await screen.findByRole("button", { name: "Takedown" }));
    await screen.findByRole("dialog", { name: 'Take down "Weather Bot"' });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls.takedowns).toEqual([]);
    expect(calls.catalogGets).toBe(1);
  });

  it("a failed takedown surfaces the route's error, never a false success", async () => {
    stubFetch({
      catalog: [builderEntry({ canTakedown: true, sourceAgentId: "agent-9" })],
      detailByListing: {
        "tpl-builder": {
          status: 200,
          body: { ...builderEntry(), knowledge: { state: "none" } },
        },
      },
      takedownResults: {
        "agent-9": { status: 500, body: { error: "Couldn't unpublish the listing — please try again." } },
      },
    });
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Takedown" }));
    fireEvent.click(
      within(await screen.findByRole("dialog", { name: 'Take down "Weather Bot"' })).getByRole(
        "button",
        { name: "Take down" },
      ),
    );
    await screen.findByText(/couldn't unpublish the listing/i);
    // The dialog closed with the error behind it.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("Report opens the dialog with the listing's name", async () => {
    stubFetch({
      catalog: [builderEntry()],
      detailByListing: {
        "tpl-builder": {
          status: 200,
          body: { ...builderEntry(), knowledge: { state: "none" } },
        },
      },
    });
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Report" }));
    expect(await screen.findByRole("dialog", { name: "Report Weather Bot" })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Spam" })).toBeTruthy();
  });

  it("a 401 submit from the report dialog redirects to /login (the wired onUnauthorized hook)", async () => {
    // The page passes router.push("/login") as the dialog's 401 hook —
    // an expired session mid-report leaves the page entirely, not an
    // open dialog with zero feedback.
    const { calls } = stubFetch({
      catalog: [builderEntry()],
      detailByListing: {
        "tpl-builder": {
          status: 200,
          body: { ...builderEntry(), knowledge: { state: "none" } },
        },
      },
      reportResults: {
        "tpl-builder": { status: 401, body: { error: "Unauthorized" } },
      },
    });
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Report" }));
    fireEvent.click(await screen.findByRole("radio", { name: "Spam" }));
    fireEvent.click(screen.getByRole("button", { name: "Submit report" }));

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/login"));
    // The submit reached the report route (the 401 drove the redirect).
    expect(calls.reports).toEqual(["tpl-builder"]);
  });
});

describe("CatalogPage — load transport failure (#549)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("a rejected list read shows the transport band and leaves the loading pane", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === "/api/catalog" || url === "/api/agents") {
        throw new TypeError("Failed to fetch");
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);
    renderPage();

    expect(
      await screen.findByText("Couldn't reach the server — please try again."),
    ).toBeTruthy();
    // The stuck-spinner is gone: the page shell renders.
    expect(await screen.findByText("Agent catalog")).toBeTruthy();
    expect(screen.queryByText("Loading catalog...")).toBeNull();
  });
});
