// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
 * boundary; fetch is stubbed per route. RTL cleanup runs in afterEach
 * (vitest's `globals: false` disables auto-cleanup). Follows the repo's
 * component-test template (components/builder/builder-form.test.tsx).
 */

vi.mock("@/lib/auth/use-can-manage-agents", () => ({
  useCanManageAgents: () => ({ canManage: true, loading: false }),
}));

vi.mock("@/lib/billing/use-billing", () => ({
  useBilling: () => ({ billing: null, loading: false }),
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
  /** GET /api/catalog/[id] per builder card (the knowledge preview). */
  detailByListing?: Record<string, { status: number; body: unknown }>;
  /** POST install results, by template id. */
  installResults?: Record<string, { status: number; body: unknown }>;
};

function stubFetch(options: StubOptions) {
  const calls = { installs: [] as string[] };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const json = (body: unknown, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });
    if (url === "/api/catalog" && method === "GET") {
      return json(options.catalog ?? []);
    }
    if (url === "/api/agents" && method === "GET") {
      return json([]);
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
      const r = options.installResults?.[install[1]!];
      if (!r) return json({ error: "unexpected install in this test" }, 500);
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
