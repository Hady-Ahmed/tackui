// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
 * Fetch is stubbed per route; RTL cleanup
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
  /** The ask-time blast-radius answer (GET /api/catalog/[id]). */
  detail?: { installCount: number };
  templateDelete?: { status: number; body?: unknown };
  takedown?: { status: number; body?: unknown };
  dismiss?: { status: number; body?: unknown };
};

function stubFetch(options: StubOptions) {
  const calls = {
    templateGets: 0,
    detailGets: [] as string[],
    templateDeletes: [] as string[],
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
      calls.templateGets += 1;
      return json(options.templates ?? []);
    }
    if (url === "/api/catalog/reports" && method === "GET") {
      calls.reportGets += 1;
      return json(options.reports ?? []);
    }
    const catalogId = url.match(/^\/api\/catalog\/([^/]+)$/);
    if (catalogId && method === "GET") {
      calls.detailGets.push(catalogId[1]!);
      return json({ installCount: options.detail?.installCount ?? 0 });
    }
    if (catalogId && method === "DELETE") {
      calls.templateDeletes.push(catalogId[1]!);
      const r = options.templateDelete ?? { status: 200, body: {} };
      return json(r.body, r.status);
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

    // The header reads "Open reports (0)" even while the fetch is in
    // flight (the array starts empty), so it can't be the awaited
    // milestone — under load the poll can resolve on the loading state
    // and the bare assert then races the loading→done commit. The empty
    // copy only exists once loading has finished (#543-adjacent race,
    // fixed in #555's cycle).
    expect(await screen.findByText("No open reports.")).toBeTruthy();
    expect(screen.getByText("Open reports (0)")).toBeTruthy();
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

  it("Takedown listing opens the styled ask with the #414 copy; confirming calls the publish DELETE by the AGENT id and refetches the queue", async () => {
    const { calls } = stubFetch({ templates: TEMPLATES, reports: [REPORT] });
    renderAdmin();

    // The row's click only OPENS the ask — no route call yet.
    fireEvent.click(await screen.findByRole("button", { name: "Takedown listing" }));
    const ask = await screen.findByRole("dialog", { name: 'Take down "Weather Bot"' });
    // The confirm copy is the #414 contract of record.
    expect(ask.textContent).toContain("leaves the catalog");
    expect(ask.textContent).toContain("keep their copy");
    expect(ask.textContent).toContain("Republishing turns it back on");
    expect(calls.takedowns).toEqual([]);
    // The dialog's confirmed "Take down" fires the takedown.
    fireEvent.click(within(ask).getByRole("button", { name: "Take down" }));
    await waitFor(() => expect(calls.takedowns).toEqual(["agent-9"]));
    // The successful flip auto-resolves the report server-side — one
    // refetch drops the row.
    await waitFor(() => expect(calls.reportGets).toBe(2));
    // The dialog closes on any outcome.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("Cancel and Escape on the takedown ask never call the route", async () => {
    const { calls } = stubFetch({ templates: TEMPLATES, reports: [REPORT] });
    renderAdmin();

    fireEvent.click(await screen.findByRole("button", { name: "Takedown listing" }));
    fireEvent.click(
      within(await screen.findByRole("dialog", { name: 'Take down "Weather Bot"' })).getByRole(
        "button",
        { name: "Cancel" },
      ),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls.takedowns).toEqual([]);
    // Escape dismisses = cancel too.
    fireEvent.click(await screen.findByRole("button", { name: "Takedown listing" }));
    await screen.findByRole("dialog", { name: 'Take down "Weather Bot"' });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls.takedowns).toEqual([]);
    expect(calls.reportGets).toBe(1);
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
    fireEvent.click(
      within(await screen.findByRole("dialog", { name: 'Take down "Weather Bot"' })).getByRole(
        "button",
        { name: "Take down" },
      ),
    );
    await screen.findByText(/couldn't unpublish the listing/i);
    // The report stays on screen (the queue wasn't refetched).
    expect(screen.getByText("Ada Lovelace")).toBeTruthy();
    // The dialog closed with the error behind it.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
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

    // The ask opens first; the confirmed "Take down" starts the flight.
    fireEvent.click(takedowns[0]!);
    const ask = await screen.findByRole("dialog", { name: 'Take down "Weather Bot"' });
    fireEvent.click(within(ask).getByRole("button", { name: "Take down" }));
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

describe("CatalogAdmin — the template delete confirm (#518)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("the row's Delete opens the styled ask carrying the documented blast-radius line; Cancel and Escape never fire the DELETE", async () => {
    // One workspace (the e2e's install) has the template installed — the
    // ask must say so, verbatim (docs/catalog.md "Lifecycle rules").
    const { calls } = stubFetch({
      templates: TEMPLATES,
      reports: [],
      detail: { installCount: 1 },
    });
    renderAdmin();
    await screen.findByText("Flight Finder");

    const trigger = screen.getByRole("button", { name: "Delete" });
    fireEvent.click(trigger);
    // The ask-time count fetch resolved BEFORE the dialog opened — the
    // copy the admin reads can't flip under them.
    expect(calls.detailGets).toEqual(["tpl-1"]);
    const ask = await screen.findByRole("dialog", {
      name: 'Delete catalog template "Flight Finder"',
    });
    // The paragraph carries the ask verbatim — the e2e asserts this
    // exact sentence (the dialog's textContent also carries the button
    // labels, hence contains, not equals).
    expect(ask.textContent).toContain(
      'Delete catalog template "Flight Finder"? 1 workspace has installed it — their installed copies will be removed from those workspaces (past chats stay viewable).',
    );
    // Focus lands on Cancel — the safe action on a destructive ask.
    // The dialog is in the DOM before the hook's placement effect
    // lands (parallel load can let the poll win that race), so wait
    // for placement instead of assuming findByRole implies it (#543).
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(ask).getByRole("button", { name: "Cancel" }),
      ),
    );

    // Escape dismisses = cancel…
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    // …and the dialog's own Cancel.
    fireEvent.click(trigger);
    fireEvent.click(
      within(
        await screen.findByRole("dialog", {
          name: 'Delete catalog template "Flight Finder"',
        }),
      ).getByRole("button", { name: "Cancel" }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls.templateDeletes).toEqual([]);
  });

  it("no installs: the ask stays generic — no blast-radius line is invented", async () => {
    const { calls } = stubFetch({ templates: TEMPLATES, reports: [], detail: { installCount: 0 } });
    renderAdmin();
    await screen.findByText("Flight Finder");

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    const ask = await screen.findByRole("dialog", {
      name: 'Delete catalog template "Flight Finder"',
    });
    expect(ask.textContent).toContain('Delete catalog template "Flight Finder"?');
    // No installs seen — no blast-radius line is invented.
    expect(ask.textContent).not.toContain("installed it");
    fireEvent.click(within(ask).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls.templateDeletes).toEqual([]);
  });

  it("confirming deletes: the DELETE fires exactly once and the table refetches", async () => {
    const { calls } = stubFetch({
      templates: TEMPLATES,
      reports: [],
      detail: { installCount: 1 },
    });
    renderAdmin();
    await screen.findByText("Flight Finder");

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.click(
      within(
        await screen.findByRole("dialog", {
          name: 'Delete catalog template "Flight Finder"',
        }),
      ).getByRole("button", { name: "Delete" }),
    );
    await waitFor(() => expect(calls.templateDeletes).toEqual(["tpl-1"]));
    expect(calls.templateDeletes).toHaveLength(1);
    // The dialog closes on any outcome; the table refetched.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(calls.templateGets).toBe(2));
  });

  it("closing the confirm returns focus to the row's Delete trigger", async () => {
    stubFetch({ templates: TEMPLATES, reports: [], detail: { installCount: 0 } });
    renderAdmin();
    await screen.findByText("Flight Finder");

    const trigger = screen.getByRole("button", { name: "Delete" });
    trigger.focus();
    fireEvent.click(trigger);
    const ask = await screen.findByRole("dialog", {
      name: 'Delete catalog template "Flight Finder"',
    });
    // The dialog is in the DOM before the hook's placement effect
    // lands (parallel load can let the poll win that race), so wait
    // for the placement explicitly instead of assuming findByRole
    // implies it — the old "await it, then placement has happened"
    // assumption is the #543-class race CI hit twice.
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(ask).getByRole("button", { name: "Cancel" }),
      ),
    );
    fireEvent.click(within(ask).getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(trigger);
  });

  it("a failed count fetch still opens the ask — the generic confirm, no invented blast radius", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = init?.method ?? "GET";
      const json = (body: unknown, status = 200) => ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
      });
      if (url === "/api/catalog?all=1" && method === "GET") return json(TEMPLATES);
      if (url === "/api/catalog/reports" && method === "GET") return json([]);
      // The ask-time count fetch fails — the catch degrades to the
      // generic ask (the same posture the native confirm had).
      if (url === "/api/catalog/tpl-1" && method === "GET") throw new TypeError("network down");
      return json({ error: `unrouted fetch: ${method} ${url}` }, 500);
    });
    vi.stubGlobal("fetch", fetchMock);
    renderAdmin();
    await screen.findByText("Flight Finder");

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    const ask = await screen.findByRole("dialog", {
      name: 'Delete catalog template "Flight Finder"',
    });
    expect(ask.textContent).toContain('Delete catalog template "Flight Finder"?');
    // A failed count never invents a blast-radius line.
    expect(ask.textContent).not.toContain("installed it");
    fireEvent.click(within(ask).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a second row's Delete click while the first ask's count fetch is in flight cannot steal the pending slot", async () => {
    // The ask is async (the count fetch), so two clicks inside the fetch
    // window would race for the pendingDelete slot (last writer wins —
    // the first ask silently never appears). The native modal this
    // replaces serialized asks; the in-flight guard keeps that.
    const two = [
      ...TEMPLATES,
      { ...TEMPLATES[0]!, id: "tpl-2", slug: "weather-bot", name: "Weather Bot", sortOrder: 1 },
    ];
    let resolveFirst: (value: Response) => void = () => {};
    const firstDetail = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = init?.method ?? "GET";
      const json = (body: unknown, status = 200) => ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
      });
      if (url === "/api/catalog?all=1" && method === "GET") return json(two);
      if (url === "/api/catalog/reports" && method === "GET") return json([]);
      if (url === "/api/catalog/tpl-1" && method === "GET") return firstDetail;
      if (url === "/api/catalog/tpl-2" && method === "GET") return json({ installCount: 3 });
      return json({ error: `unrouted fetch: ${method} ${url}` }, 500);
    });
    vi.stubGlobal("fetch", fetchMock);
    renderAdmin();
    await screen.findByText("Flight Finder");

    const triggers = screen.getAllByRole("button", { name: "Delete" });
    expect(triggers).toHaveLength(2);
    fireEvent.click(triggers[0]!); // tpl-1's count fetch hangs
    fireEvent.click(triggers[1]!); // in-flight ask → no-op
    // The guard means the second row never even fetched its count.
    expect(
      fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.includes("tpl-2")),
    ).toEqual([]);
    resolveFirst({ ok: true, status: 200, json: async () => ({ installCount: 0 }) } as Response);
    // The FIRST row's ask opens — not the second's.
    const ask = await screen.findByRole("dialog", {
      name: 'Delete catalog template "Flight Finder"',
    });
    expect(ask.textContent).toContain('Delete catalog template "Flight Finder"?');
    expect(
      screen.queryByRole("dialog", { name: 'Delete catalog template "Weather Bot"' }),
    ).toBeNull();
    fireEvent.click(within(ask).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a REJECTED DELETE (offline) closes the dialog with the transport copy on the error band, and the delete can be retried (#529)", async () => {
    // The confirmed DELETE's fetch rejects with no Response at all (the
    // transport failed, not the route): without a catch the rejection
    // escaped the handler unhandled (vitest fails the run on one — this
    // passing test is the pin) and the dialog merely re-enabled, the
    // template un-deleted with no signal why. The catch must land the
    // transport copy on the section's error band behind the dismissed
    // dialog — and release everything so the delete can be retried.
    let deleteCalls = 0;
    let templateGets = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = init?.method ?? "GET";
      const json = (body: unknown, status = 200) => ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
      });
      if (url === "/api/catalog?all=1" && method === "GET") {
        templateGets += 1;
        return json(TEMPLATES);
      }
      if (url === "/api/catalog/reports" && method === "GET") return json([]);
      if (url === "/api/catalog/tpl-1" && method === "GET") return json({ installCount: 0 });
      if (url === "/api/catalog/tpl-1" && method === "DELETE") {
        deleteCalls += 1;
        // First attempt: the transport itself fails — reject, don't 500.
        if (deleteCalls === 1) throw new TypeError("Failed to fetch");
        return json({});
      }
      return json({ error: `unrouted fetch: ${method} ${url}` }, 500);
    });
    vi.stubGlobal("fetch", fetchMock);
    renderAdmin();
    await screen.findByText("Flight Finder");

    const confirmDialog = async () => {
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
      fireEvent.click(
        within(
          await screen.findByRole("dialog", {
            name: 'Delete catalog template "Flight Finder"',
          }),
        ).getByRole("button", { name: "Delete" }),
      );
    };

    await confirmDialog();
    await waitFor(() => expect(deleteCalls).toBe(1));
    // The dialog closed on the transport failure; the section's error
    // band carries the failure copy.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(
      screen.getByText("Couldn't reach the server — please try again."),
    ).toBeTruthy();
    // No false success: the table wasn't refetched.
    expect(templateGets).toBe(1);

    // The guards released — the delete can be retried; the second
    // attempt succeeds and refetches the table.
    await confirmDialog();
    await waitFor(() => expect(deleteCalls).toBe(2));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(templateGets).toBe(2));
  });
});
