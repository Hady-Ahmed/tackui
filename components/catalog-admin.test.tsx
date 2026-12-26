// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

/**
 * One stubbed route outcome. `"reject"` simulates a transport failure
 * (fetch itself throws, no Response); an array is consumed one entry per
 * call (the fail-then-retry pins).
 */
type RouteOutcome = { status: number; body?: unknown } | "reject";

type StubOptions = {
  templates?: unknown[];
  /** Override the template-list GET (e.g. `"reject"` for an offline mount;
   *  an array is consumed one entry per call). */
  templateList?: RouteOutcome | RouteOutcome[];
  reports?: unknown[];
  /** The ask-time blast-radius answer (GET /api/catalog/[id]). */
  detail?: { installCount: number };
  /** POST /api/catalog — the create/update form's submit. */
  create?: RouteOutcome | RouteOutcome[];
  /** PATCH /api/catalog/[id] — the create/update form's edit or the row toggle. */
  patch?: RouteOutcome | RouteOutcome[];
  probe?: RouteOutcome;
  templateDelete?: { status: number; body?: unknown };
  takedown?: { status: number; body?: unknown };
  dismiss?: { status: number; body?: unknown };
};

function stubFetch(options: StubOptions) {
  const calls = {
    templateGets: 0,
    detailGets: [] as string[],
    creates: 0,
    patches: [] as { id: string; body: unknown }[],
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
    const respond = (outcome: RouteOutcome) => {
      if (outcome === "reject") throw new TypeError("Failed to fetch");
      return json(outcome.body, outcome.status);
    };
    const pick = (
      outcome: RouteOutcome | RouteOutcome[] | undefined,
      index: number,
    ): RouteOutcome | undefined =>
      Array.isArray(outcome) ? outcome[index] : outcome;
    if (url === "/api/catalog?all=1" && method === "GET") {
      const outcome =
        pick(options.templateList, calls.templateGets) ?? {
          status: 200,
          body: options.templates ?? [],
        };
      calls.templateGets += 1;
      return respond(outcome);
    }
    if (url === "/api/catalog" && method === "POST") {
      const outcome = pick(options.create, calls.creates) ?? { status: 200, body: {} };
      calls.creates += 1;
      return respond(outcome);
    }
    if (url === "/api/catalog/reports" && method === "GET") {
      calls.reportGets += 1;
      return json(options.reports ?? []);
    }
    if (url === "/api/agents/reachability-probe" && method === "POST" && options.probe) {
      return respond(options.probe);
    }
    const catalogId = url.match(/^\/api\/catalog\/([^/]+)$/);
    if (catalogId && method === "GET") {
      calls.detailGets.push(catalogId[1]!);
      return json({ installCount: options.detail?.installCount ?? 0 });
    }
    if (catalogId && method === "PATCH") {
      const outcome =
        pick(options.patch, calls.patches.length) ?? { status: 200, body: {} };
      calls.patches.push({
        id: catalogId[1]!,
        body: JSON.parse(String(init?.body ?? "{}")) as unknown,
      });
      return respond(outcome);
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

function renderReports() {
  renderAdmin();
  fireEvent.click(screen.getByRole("button", { name: /^Reports/ }));
}

/**
 * The desktop templates table. jsdom applies no CSS, so the `md:hidden`
 * mobile card list renders alongside it — row-action queries scope to the
 * table (the agents-page precedent) to keep each affordance singular.
 */
function templateTable() {
  return within(screen.getByRole("table", { name: "Catalog templates" }));
}

function confirmListUnpublish(button = templateTable().getByRole("button", { name: "Unpublish" })) {
  fireEvent.click(button);
  const dialog = screen.getByRole("dialog", { name: /^Unpublish/ });
  fireEvent.click(within(dialog).getByRole("button", { name: "Unpublish" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("CatalogAdmin — the open reports queue (#415)", () => {
  it("renders open reports: reporter, reason label + note, listing link, date, both actions", async () => {
    stubFetch({ templates: TEMPLATES, reports: [REPORT] });
    renderReports();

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
    renderReports();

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
    renderReports();

    await screen.findByText("Open reports (1)");
    expect(screen.getByText("Unknown listing")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Takedown listing" })).toBeNull();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
  });

  it("Takedown listing opens the styled ask with the #414 copy; confirming calls the publish DELETE by the AGENT id and refetches the queue", async () => {
    const { calls } = stubFetch({ templates: TEMPLATES, reports: [REPORT] });
    renderReports();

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
    renderReports();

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
    renderReports();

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
    renderReports();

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
    renderReports();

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
    renderReports();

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
    await screen.findAllByText("Flight Finder");

    const trigger = templateTable().getByRole("button", { name: "Delete" });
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
    await screen.findAllByText("Flight Finder");

    fireEvent.click(templateTable().getByRole("button", { name: "Delete" }));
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
    await screen.findAllByText("Flight Finder");

    fireEvent.click(templateTable().getByRole("button", { name: "Delete" }));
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
    await screen.findAllByText("Flight Finder");

    const trigger = templateTable().getByRole("button", { name: "Delete" });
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
    await screen.findAllByText("Flight Finder");

    fireEvent.click(templateTable().getByRole("button", { name: "Delete" }));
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
    await screen.findAllByText("Flight Finder");

    const triggers = templateTable().getAllByRole("button", { name: "Delete" });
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
    let releaseRefetch: (() => void) | null = null;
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
        // Hold the post-retry refetch so the band assertion below lands
        // while it is still in flight — proving the attempt-start clear
        // did the work, not the successful refetch (#549 finding 4).
        if (templateGets === 2) {
          await new Promise<void>((resolve) => {
            releaseRefetch = resolve;
          });
        }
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
    await screen.findAllByText("Flight Finder");

    const confirmDialog = async () => {
      fireEvent.click(templateTable().getByRole("button", { name: "Delete" }));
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
    // The attempt-start clear wiped the stale band. Assert while the
    // refetch is still held: a successful refetch also clears the band
    // (fetchTemplates), so only the attempt-start clear passes here.
    expect(
      screen.queryByText("Couldn't reach the server — please try again."),
    ).toBeNull();
    await waitFor(() => expect(releaseRefetch).not.toBeNull());
    releaseRefetch!();
    await waitFor(() => expect(templateGets).toBe(2));
  });
});

/**
 * Transport-failure hygiene on the template handlers (#549): a fetch
 * rejection is not a Response — it must land the shared transport copy
 * on the section's band, lift the busy lock, and leave a retry possible.
 * Every test here that stubs a rejection also pins "no unhandled
 * rejection": vitest fails the run if one escapes.
 */
describe("CatalogAdmin — template handler transport failures (#549)", () => {
  // Opening the form scrolls it into view; jsdom has no implementation.
  const originalScrollIntoView = Element.prototype.scrollIntoView;
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
  });
  afterEach(() => {
    Element.prototype.scrollIntoView = originalScrollIntoView;
  });

  function fillNewTemplateForm() {
    fireEvent.change(screen.getByPlaceholderText("Flight Finder"), {
      target: { value: "New Bot" },
    });
    fireEvent.change(
      screen.getByPlaceholderText("Find cheap flights across airlines"),
      { target: { value: "Does new things" } },
    );
    fireEvent.change(
      screen.getByPlaceholderText("What the agent does, what to expect."),
      { target: { value: "A brand new agent." } },
    );
    fireEvent.change(
      screen.getByPlaceholderText("https://agents.example.com/flight-finder"),
      { target: { value: "https://agents.example.com/new-bot" } },
    );
  }

  it("previews the listing live, keeps the editor draft across Reports, and saves it unpublished", async () => {
    const { fetchMock, calls } = stubFetch({ reports: [REPORT] });
    renderAdmin();
    expect(screen.queryByRole("heading", { name: /Open reports/ })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "+ New template" }));
    fillNewTemplateForm();

    const preview = within(screen.getByRole("region", { name: "Catalog card preview" }));
    expect(preview.getByRole("heading", { name: "New Bot" })).toBeTruthy();
    expect(preview.getByText("Does new things")).toBeTruthy();
    expect(preview.getByText("A brand new agent.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^Reports/ }));
    expect(await screen.findByRole("heading", { name: "Open reports (1)" })).toBeTruthy();
    expect(screen.queryByRole("form", { name: "New platform template" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Platform templates" }));
    expect(screen.getByRole("heading", { name: "New Bot" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    await waitFor(() => expect(calls.creates).toBe(1));
    const request = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({ name: "New Bot", isActive: false });
    await waitFor(() => expect(screen.queryByRole("form", { name: "New platform template" })).toBeNull());
  });

  it("shows Endpoint reachable in Connection and keeps the HTTP detail on hover", async () => {
    stubFetch({ probe: { status: 200, body: { ok: true, message: "Server reachable (HTTP 405)" } } });
    renderAdmin();
    fireEvent.click(await screen.findByRole("button", { name: "+ New template" }));
    fillNewTemplateForm();

    const connection = within(screen.getByRole("region", { name: "Connection" }));
    fireEvent.click(connection.getByRole("button", { name: "Test connection" }));
    const result = await connection.findByText(/Endpoint reachable/);
    expect(result.getAttribute("title")).toBe("Server reachable (HTTP 405)");
    expect(screen.getByText("Advanced").closest("details")?.open).toBe(false);
  });

  it("names the template and pauses the row action until unpublish is confirmed", async () => {
    const { calls } = stubFetch({ templates: TEMPLATES });
    renderAdmin();
    await screen.findAllByText("Flight Finder");

    fireEvent.click(templateTable().getByRole("button", { name: "Unpublish" }));
    const ask = screen.getByRole("dialog", { name: 'Unpublish "Flight Finder"' });
    expect(ask.textContent).toContain("their runs pause until you publish the template again");
    expect(calls.patches).toEqual([]);
    fireEvent.click(within(ask).getByRole("button", { name: "Cancel" }));
    expect(calls.patches).toEqual([]);

    confirmListUnpublish();
    await waitFor(() => expect(calls.patches).toEqual([{ id: "tpl-1", body: { isActive: false } }]));
  });

  it("confirms an unpublish from the editor before saving the other edits", async () => {
    const { calls } = stubFetch({ templates: TEMPLATES });
    renderAdmin();
    await screen.findAllByText("Flight Finder");
    fireEvent.click(templateTable().getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByPlaceholderText("Find cheap flights across airlines"), { target: { value: "A revised tagline" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Published in the catalog" }));
    fireEvent.click(screen.getByRole("button", { name: "Unpublish and save" }));
    expect(calls.patches).toEqual([]);

    const ask = screen.getByRole("dialog", { name: 'Unpublish "Flight Finder"' });
    fireEvent.click(within(ask).getByRole("button", { name: "Unpublish and save" }));
    await waitFor(() => expect(calls.patches).toEqual([{
      id: "tpl-1",
      body: expect.objectContaining({ isActive: false, tagline: "A revised tagline" }),
    }]));
  });

  it("a rejected create POST keeps the form open with its values and the transport band — a retry re-fires", async () => {
    const { calls } = stubFetch({
      templates: [],
      reports: [],
      create: ["reject", { status: 200, body: {} }],
    });
    renderAdmin();
    fireEvent.click(await screen.findByRole("button", { name: "+ New template" }));
    fillNewTemplateForm();

    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    await screen.findByText("Couldn't reach the server — please try again.");
    // The write never landed — the form stays open with the typed values.
    expect(
      (screen.getByPlaceholderText("Flight Finder") as HTMLInputElement).value,
    ).toBe("New Bot");
    // The busy lock lifted, so the same button is actionable again.
    const submit = screen.getByRole("button", {
      name: "Save draft",
    }) as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    expect(calls.creates).toBe(1);
    // A transport-failed create must not refetch the list (the write
    // never landed) — the mount fetch is the only template GET so far.
    expect(calls.templateGets).toBe(1);

    fireEvent.click(submit);
    await waitFor(() => expect(calls.creates).toBe(2));
  });

  it("a successful save whose post-save list refresh rejects leaves the refresh's band up (the form reset can't wipe it)", async () => {
    const { calls } = stubFetch({
      templates: TEMPLATES,
      reports: [],
      create: { status: 200, body: {} },
      // Mount loads the list; the save's refetch is offline.
      templateList: [{ status: 200, body: TEMPLATES }, "reject"],
    });
    renderAdmin();
    fireEvent.click(await screen.findByRole("button", { name: "+ New template" }));
    fillNewTemplateForm();

    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    await waitFor(() => expect(calls.creates).toBe(1));
    await waitFor(() => expect(calls.templateGets).toBe(2));
    // The save succeeded — the form closed…
    expect(screen.queryByRole("button", { name: "Save draft" })).toBeNull();
    // …and the failed refresh owns only its own (list) band; the form's
    // action band was reset on success, so nothing competes with it
    // (#582 split).
    expect(
      await screen.findByText("Couldn't reach the server — please try again."),
    ).toBeTruthy();
  });

  it("a rejected toggle PATCH shows the transport band and a retry re-fires", async () => {
    const { calls } = stubFetch({
      templates: TEMPLATES,
      reports: [],
      patch: ["reject", { status: 200, body: {} }],
    });
    renderAdmin();

    await screen.findAllByText("Flight Finder");
    confirmListUnpublish();
    await screen.findByText("Couldn't reach the server — please try again.");
    expect(calls.patches).toEqual([{ id: "tpl-1", body: { isActive: false } }]);

    confirmListUnpublish();
    await waitFor(() => expect(calls.patches).toHaveLength(2));
    // Success refetches the table (the initial mount GET was the first).
    await waitFor(() => expect(calls.templateGets).toBe(2));
  });

  it("a non-ok toggle PATCH surfaces the route's own copy", async () => {
    stubFetch({
      templates: TEMPLATES,
      reports: [],
      patch: [{ status: 500, body: { error: "Publish state is locked." } }],
    });
    renderAdmin();

    await screen.findAllByText("Flight Finder");
    confirmListUnpublish();
    await screen.findByText("Publish state is locked.");
  });

  it("a toggle in flight disables every row's toggle and a second click cannot double-fire", async () => {
    // The handler's `if (togglingId) return` guard makes every other
    // row's toggle a silent no-op while one PATCH runs — so the UI
    // disables them all and labels the in-flight row "Working…", never
    // offering a click that does nothing (#549 finding 3).
    const two = [
      ...TEMPLATES,
      { ...TEMPLATES[0]!, id: "tpl-2", slug: "weather-bot", name: "Weather Bot", sortOrder: 1 },
    ];
    let release: (() => void) | null = null;
    let patchCalls = 0;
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
      if (url === "/api/catalog/tpl-1" && method === "PATCH") {
        patchCalls += 1;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return json({});
      }
      return json({ error: `unrouted fetch: ${method} ${url}` }, 500);
    });
    vi.stubGlobal("fetch", fetchMock);
    renderAdmin();

    await screen.findAllByText("Flight Finder");
    await screen.findAllByText("Weather Bot");
    const toggles = templateTable().getAllByRole("button", { name: "Unpublish" });
    expect(toggles).toHaveLength(2);
    confirmListUnpublish(toggles[0]!);
    await waitFor(() =>
      expect((toggles[0] as HTMLButtonElement).disabled).toBe(true),
    );
    // The in-flight row says so; the OTHER row's toggle is disabled too.
    expect(toggles[0]!.textContent).toBe("Working…");
    expect((toggles[1] as HTMLButtonElement).disabled).toBe(true);
    expect(toggles[1]!.textContent).toBe("Unpublish");
    // The disabled buttons (and the handler's guard) drop the clicks.
    fireEvent.click(toggles[0]!);
    fireEvent.click(toggles[1]!);
    expect(patchCalls).toBe(1);

    release!();
    await waitFor(() => {
      const settled = templateTable().getAllByRole("button", { name: "Unpublish" });
      expect(settled).toHaveLength(2);
      expect(
        settled.every((b) => !(b as HTMLButtonElement).disabled),
      ).toBe(true);
    });
  });

  it("a failed toggle leaves the band and the next successful attempt clears it", async () => {
    const { calls } = stubFetch({
      templates: TEMPLATES,
      reports: [],
      patch: ["reject", { status: 200, body: {} }],
    });
    renderAdmin();

    await screen.findAllByText("Flight Finder");
    confirmListUnpublish();
    expect(
      await screen.findByText("Couldn't reach the server — please try again."),
    ).toBeTruthy();

    confirmListUnpublish();
    await waitFor(() => expect(calls.patches).toHaveLength(2));
    // The attempt-start clear plus a clean success leaves no stale band.
    await waitFor(() =>
      expect(
        screen.queryByText("Couldn't reach the server — please try again."),
      ).toBeNull(),
    );
  });

  it("a rejected template-list fetch on mount shows the transport band and its Retry; a successful retry clears the band and renders the truthful empty state", async () => {
    const { calls } = stubFetch({
      reports: [],
      templateList: ["reject", { status: 200, body: [] }],
    });
    renderAdmin();

    expect(
      await screen.findByText("Couldn't reach the server — please try again."),
    ).toBeTruthy();
    // Loading finished — no stuck spinner…
    expect(screen.queryByText("Loading...")).toBeNull();
    // …and no false "No templates yet" (the templates may exist).
    expect(screen.queryByText(/No templates yet/)).toBeNull();
    // The failure state's one way out: Retry re-runs the list fetch…
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(calls.templateGets).toBe(2));
    // …a successful reload clears the stale band…
    await waitFor(() =>
      expect(
        screen.queryByText("Couldn't reach the server — please try again."),
      ).toBeNull(),
    );
    // …and only then does the empty claim appear (the list is empty).
    expect(await screen.findByText(/No templates yet/)).toBeTruthy();
  });

  it("a failed load keeps its band and Retry through an open/close form sequence — never the false empty claim (#582)", async () => {
    // The list failure is its own surface now: opening or closing the
    // form (which clears form/mutation messages) must not clear it, or
    // the Retry disappears and the close resurrects "No templates yet"
    // for a list that never loaded.
    stubFetch({ reports: [], templateList: "reject" });
    renderAdmin();

    expect(
      await screen.findByText("Couldn't reach the server — please try again."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();

    // Opening the form clears the action band only.
    fireEvent.click(screen.getByRole("button", { name: "+ New template" }));
    expect(
      screen.getByText("Couldn't reach the server — please try again."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    // The empty claim stays hidden while the form is the publish path.
    expect(screen.queryByText(/No templates yet/)).toBeNull();

    // Closing it must not resurrect the false empty claim either.
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(
      screen.getByText("Couldn't reach the server — please try again."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByText(/No templates yet/)).toBeNull();
  });

  it("an open form's validation message survives a successful row toggle's refetch (#582)", async () => {
    const { calls } = stubFetch({
      templates: TEMPLATES,
      reports: [],
      create: { status: 400, body: { error: "slug: template slugs must be unique" } },
    });
    renderAdmin();
    await screen.findAllByText("Flight Finder");

    fireEvent.click(screen.getByRole("button", { name: "+ New template" }));
    fillNewTemplateForm();
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    expect(
      await screen.findByText("slug: template slugs must be unique"),
    ).toBeTruthy();

    // The toggle succeeds and refetches the list. That refetch owns only
    // the list band — the still-open form's rejection reason must stay.
    confirmListUnpublish();
    await waitFor(() => expect(calls.templateGets).toBe(2));
    expect(screen.getByText("slug: template slugs must be unique")).toBeTruthy();
    // Still open with the invalid values, and no list-error band.
    expect(screen.getByRole("button", { name: "Save draft" })).toBeTruthy();
    expect(screen.queryByText("Couldn't load the templates.")).toBeNull();
    expect(
      screen.queryByText("Couldn't reach the server — please try again."),
    ).toBeNull();
  });

  it("a successful retry clears only the list band and renders the loaded table (#582)", async () => {
    const { calls } = stubFetch({
      reports: [],
      templateList: [{ status: 500, body: {} }, { status: 200, body: TEMPLATES }],
    });
    renderAdmin();

    // The non-ok copy (not just the transport one) owns the list band.
    expect(await screen.findByText("Couldn't load the templates.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(calls.templateGets).toBe(2));
    await waitFor(() =>
      expect(screen.queryByText("Couldn't load the templates.")).toBeNull(),
    );
    expect(await screen.findAllByText("Flight Finder")).toBeTruthy();
  });

  it("a list Retry keeps an open form's validation message and clears only the list band (#582)", async () => {
    // The strongest form of the split: the Retry's success must not run
    // the old shared `setError(null)`, or the invalid form would stay
    // open with no explanation. Pre-split the success cleared it.
    const { calls } = stubFetch({
      reports: [],
      templateList: [{ status: 500, body: {} }, { status: 200, body: TEMPLATES }],
      create: { status: 400, body: { error: "slug: template slugs must be unique" } },
    });
    renderAdmin();

    expect(await screen.findByText("Couldn't load the templates.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "+ New template" }));
    fillNewTemplateForm();
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    expect(
      await screen.findByText("slug: template slugs must be unique"),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(calls.templateGets).toBe(2));
    await waitFor(() =>
      expect(screen.queryByText("Couldn't load the templates.")).toBeNull(),
    );
    // Only the list band cleared; the form's rejection reason survives
    // and the newly loaded table renders behind the still-open form.
    expect(screen.getByText("slug: template slugs must be unique")).toBeTruthy();
    expect(await screen.findAllByText("Flight Finder")).toBeTruthy();
  });

  it("a row PATCH that failed while the form was open clears its band on a successful retry (#582)", async () => {
    // `formOpen` is not provenance: the action band may be the row's own
    // error, which its retry must clear. Guarding on `formOpen` alone
    // left this now-false copy up for the rest of the form's lifetime.
    const { calls } = stubFetch({
      templates: TEMPLATES,
      reports: [],
      patch: [
        { status: 500, body: { error: "Publish state is locked." } },
        { status: 200, body: {} },
      ],
    });
    renderAdmin();
    await screen.findAllByText("Flight Finder");

    fireEvent.click(screen.getByRole("button", { name: "+ New template" }));
    confirmListUnpublish();
    expect(await screen.findByText("Publish state is locked.")).toBeTruthy();

    // Retry the same row while the form is still open; the success and
    // refetch must retire the stale failure band.
    confirmListUnpublish();
    await waitFor(() => expect(calls.patches).toHaveLength(2));
    await waitFor(() => expect(calls.templateGets).toBe(2));
    await waitFor(() =>
      expect(screen.queryByText("Publish state is locked.")).toBeNull(),
    );
  });

  it("a failed refetch while a form error is up renders BOTH bands, list band first (#582)", async () => {
    stubFetch({
      templates: TEMPLATES,
      reports: [],
      create: { status: 400, body: { error: "slug: template slugs must be unique" } },
      // Mount loads; the toggle's refetch is offline.
      templateList: [{ status: 200, body: TEMPLATES }, "reject"],
    });
    renderAdmin();
    await screen.findAllByText("Flight Finder");

    fireEvent.click(screen.getByRole("button", { name: "+ New template" }));
    fillNewTemplateForm();
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    expect(
      await screen.findByText("slug: template slugs must be unique"),
    ).toBeTruthy();

    confirmListUnpublish();
    expect(
      await screen.findByText("Couldn't reach the server — please try again."),
    ).toBeTruthy();
    // Neither message erased the other…
    expect(screen.getByText("slug: template slugs must be unique")).toBeTruthy();
    // …and the list-load band (with its Retry) renders above the action one.
    const retry = screen.getByRole("button", { name: "Retry" });
    const formError = screen.getByText("slug: template slugs must be unique");
    expect(
      retry.compareDocumentPosition(formError) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});

describe("CatalogAdmin — templates are cards on mobile, a table on desktop (#633)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("renders each template in both surfaces with the same fields and actions", async () => {
    stubFetch({ templates: TEMPLATES, reports: [] });
    renderAdmin();
    await screen.findAllByText("Flight Finder");

    const table = screen.getByRole("table", { name: "Catalog templates" });
    expect(within(table).getByText("Flight Finder")).toBeTruthy();

    const cards = screen.getByRole("list", { name: "Catalog template cards" });
    const card = within(cards).getByRole("listitem");
    for (const text of [
      "Flight Finder",
      "flight-finder",
      "http://backend.example.com/agent",
      "Gate: —",
      "published",
    ]) {
      expect(within(card).getByText(text)).toBeTruthy();
    }
    // The SAME cluster serves both surfaces — every affordance the table
    // row carries must exist on the card.
    for (const action of ["Edit", "Unpublish", "Test", "Delete"]) {
      expect(within(card).getByRole("button", { name: action })).toBeTruthy();
    }
  });

  it("a card action drives the same PATCH as the table row", async () => {
    const { calls } = stubFetch({ templates: TEMPLATES, reports: [] });
    renderAdmin();
    await screen.findAllByText("Flight Finder");

    const cards = screen.getByRole("list", { name: "Catalog template cards" });
    confirmListUnpublish(within(cards).getByRole("button", { name: "Unpublish" }));

    await waitFor(() =>
      expect(calls.patches).toEqual([{ id: "tpl-1", body: { isActive: false } }]),
    );
  });
});
