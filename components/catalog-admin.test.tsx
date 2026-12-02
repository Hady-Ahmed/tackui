// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CatalogAdmin } from "./catalog-admin";

/**
 * Component-level wiring of the platform-admin reports queue (#415):
 * the open reports render with reporter, reason/note, the listing link
 * and the two actions; "Takedown listing" calls the SAME
 * DELETE /api/agents/builder/[id]/publish endpoint every takedown
 * affordance uses (addressed by the AGENT id, after a truthful confirm)
 * and refetches the queue; "Dismiss" PATCHes status 'dismissed'; a
 * failed action surfaces the route's error. The templates CRUD surface
 * is stubbed around it (its own logic is out of this suite's scope).
 *
 * Fetch is stubbed per route; window.confirm is stubbed; RTL cleanup
 * runs in afterEach (vitest's `globals: false` disables auto-cleanup).
 * Follows the repo's component-test template
 * (components/publish-dialog.test.tsx).
 */

const TEMPLATES = [
  {
    id: "tpl-1",
    slug: "flight-finder",
    name: "Flight Finder",
    tagline: "Find cheap flights",
    description: "Searches live fares",
    endpoint: "http://backend.example.com/agent",
    authMode: "none",
    hasJwtSecret: false,
    sortOrder: 0,
    isActive: true,
    origin: "platform",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
];

const REPORT = {
  id: "rpt-1",
  listingId: "tpl-b",
  listingName: "Weather Bot",
  listingSlug: "weather-bot",
  sourceAgentId: "agent-9",
  reporterName: "Ada Lovelace",
  reason: "misleading",
  note: "the description lies",
  createdAt: "2026-03-04T10:00:00.000Z",
};

type StubOptions = {
  templates?: unknown[];
  reports?: unknown[];
  takedown?: { status: number; body?: unknown };
  dismiss?: { status: number; body?: unknown };
};

function stubFetch(options: StubOptions) {
  const calls = {
    takedowns: [] as string[],
    dismisses: [] as string[],
    reportGets: 0,
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const json = (body: unknown, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });
    if (url === "/api/catalog?all=1" && method === "GET") {
      return json(options.templates ?? []);
    }
    if (url === "/api/catalog/reports" && method === "GET") {
      calls.reportGets += 1;
      return json(options.reports ?? []);
    }
    const takedown = url.match(/^\/api\/agents\/builder\/([^/]+)\/publish$/);
    if (takedown && method === "DELETE") {
      calls.takedowns.push(takedown[1]!);
      const r = options.takedown ?? { status: 200, body: { ok: true } };
      return json(r.body, r.status);
    }
    const dismiss = url.match(/^\/api\/catalog\/reports\/([^/]+)$/);
    if (dismiss && method === "PATCH") {
      calls.dismisses.push(`${dismiss[1]}:${String(init?.body)}`);
      const r = options.dismiss ?? { status: 200, body: { ok: true } };
      return json(r.body, r.status);
    }
    return json({ error: `unrouted fetch: ${method} ${url}` }, 500);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, calls };
}

function renderAdmin() {
  return render(<CatalogAdmin />);
}

beforeEach(() => {
  vi.stubGlobal("confirm", () => true);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("CatalogAdmin — the open reports queue (#415)", () => {
  it("renders open reports: reporter, reason label + note, listing link, date, both actions", async () => {
    stubFetch({ templates: TEMPLATES, reports: [REPORT] });
    renderAdmin();

    expect(await screen.findByText("Open reports (1)")).toBeTruthy();
    expect(screen.getByText("Ada Lovelace")).toBeTruthy();
    expect(screen.getByText("Misleading")).toBeTruthy();
    expect(screen.getByText("the description lies")).toBeTruthy();
    const link = screen.getByRole("link", { name: "Weather Bot" });
    expect((link as HTMLAnchorElement).getAttribute("href")).toBe("/catalog#weather-bot");
    expect(screen.getByText(/3\/4\/2026|3\/4\/2026,|04\/03\/2026/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Takedown listing" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
  });

  it("an empty queue states so (the list IS the queue — nothing hidden)", async () => {
    stubFetch({ templates: TEMPLATES, reports: [] });
    renderAdmin();

    expect(await screen.findByText("Open reports (0)")).toBeTruthy();
    expect(screen.getByText("No open reports.")).toBeTruthy();
  });

  it("a report without a resolvable listing renders the unknown-listing fallback and only Dismiss", async () => {
    stubFetch({
      templates: TEMPLATES,
      reports: [{ ...REPORT, listingName: null, listingSlug: null, sourceAgentId: null }],
    });
    renderAdmin();

    await screen.findByText("Open reports (1)");
    expect(screen.getByText("Unknown listing")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Takedown listing" })).toBeNull();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
  });

  it("Takedown listing confirms truthfully, calls the publish DELETE by the AGENT id, refetches the queue", async () => {
    const confirmSpy = vi.fn<(prompt?: string) => boolean>(() => true);
    vi.stubGlobal("confirm", confirmSpy);
    const { calls } = stubFetch({ templates: TEMPLATES, reports: [REPORT] });
    renderAdmin();

    fireEvent.click(await screen.findByRole("button", { name: "Takedown listing" }));
    await waitFor(() => expect(calls.takedowns).toEqual(["agent-9"]));
    // The confirm copy is the #414 contract of record.
    expect(confirmSpy.mock.calls[0]![0]).toContain("leaves the catalog");
    expect(confirmSpy.mock.calls[0]![0]).toContain("keep their copy");
    expect(confirmSpy.mock.calls[0]![0]).toContain("Republishing turns it back on");
    // The successful flip auto-resolves the report server-side — one
    // refetch drops the row.
    await waitFor(() => expect(calls.reportGets).toBe(2));
  });

  it("Dismiss PATCHes status dismissed and refetches the queue", async () => {
    const { calls } = stubFetch({ templates: TEMPLATES, reports: [REPORT] });
    renderAdmin();

    fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
    await waitFor(() =>
      expect(calls.dismisses).toEqual(["rpt-1:" + JSON.stringify({ status: "dismissed" })]),
    );
    await waitFor(() => expect(calls.reportGets).toBe(2));
  });

  it("a failed takedown surfaces the route's error in the queue band — never a false success", async () => {
    stubFetch({
      templates: TEMPLATES,
      reports: [REPORT],
      takedown: { status: 500, body: { error: "Couldn't unpublish the listing — please try again." } },
    });
    renderAdmin();

    fireEvent.click(await screen.findByRole("button", { name: "Takedown listing" }));
    await screen.findByText(/couldn't unpublish the listing/i);
    // The report stays on screen (the queue wasn't refetched).
    expect(screen.getByText("Ada Lovelace")).toBeTruthy();
  });

  it("a failed dismiss (already resolved) surfaces the 409 copy", async () => {
    stubFetch({
      templates: TEMPLATES,
      reports: [REPORT],
      dismiss: { status: 409, body: { error: "This report was already resolved." } },
    });
    renderAdmin();

    fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
    await screen.findByText(/this report was already resolved\./i);
  });

  it("one action in flight blocks both actions on EVERY row until it settles", async () => {
    // The handlers' `if (reportBusyId) return` guard makes other rows'
    // buttons silent no-ops while one action runs — the UI disables them
    // so it never offers clicks that do nothing.
    const reportB = {
      ...REPORT,
      id: "rpt-2",
      sourceAgentId: "agent-8",
      reporterName: "Grace Hopper",
    };
    let releaseTakedown: (() => void) | null = null;
    const calls = { reportGets: 0 };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = init?.method ?? "GET";
      const json = (body: unknown, status = 200) => ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
      });
      if (url === "/api/catalog?all=1" && method === "GET") {
        return json(TEMPLATES);
      }
      if (url === "/api/catalog/reports" && method === "GET") {
        calls.reportGets += 1;
        return json([REPORT, reportB]);
      }
      if (url === "/api/agents/builder/agent-9/publish" && method === "DELETE") {
        await new Promise<void>((resolve) => {
          releaseTakedown = resolve;
        });
        return json({ ok: true });
      }
      return json({ error: `unrouted fetch: ${method} ${url}` }, 500);
    });
    vi.stubGlobal("fetch", fetchMock);
    renderAdmin();

    const takedowns = await screen.findAllByRole("button", { name: "Takedown listing" });
    const dismisses = screen.getAllByRole("button", { name: "Dismiss" });
    expect(takedowns).toHaveLength(2);

    fireEvent.click(takedowns[0]!);
    await waitFor(() => {
      expect((takedowns[1] as HTMLButtonElement).disabled).toBe(true);
    });
    expect((dismisses[1] as HTMLButtonElement).disabled).toBe(true);
    expect((takedowns[0] as HTMLButtonElement).disabled).toBe(true);
    expect((dismisses[0] as HTMLButtonElement).disabled).toBe(true);

    releaseTakedown!();
    // Settled: the busy gate lifts and the queue refetches.
    await waitFor(() => expect(calls.reportGets).toBe(2));
    await waitFor(() => {
      const buttons = screen.getAllByRole("button", { name: "Takedown listing" });
      expect(buttons).toHaveLength(2);
      expect((buttons[1] as HTMLButtonElement).disabled).toBe(false);
    });
  });
});
