// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { KnowledgeDocRow } from "@/components/builder/builder-config";
import { KnowledgeManager } from "./knowledge-manager";

/**
 * Component-level wiring of the /knowledge page's manager: the lazy
 * per-row counts fill (and its fail-closed degradation), the
 * create/rename/delete flows, the delete-confirm dialog's fresh used-by
 * fetch, per-row authz rendering (owner / admin / plain member / legacy
 * no-owner), and the standalone curation panel's upload + delete
 * against the KB content routes.
 *
 * The component takes the viewer identity (currentUserId, canManage)
 * as props — the page owns the session hooks — so there are no
 * page-data hooks to mock; fetch is stubbed per route, and `confirm`
 * per test. RTL cleanup runs in afterEach (vitest's `globals: false`
 * disables auto-cleanup). This file follows the repo's component-test
 * template (components/builder/builder-form.test.tsx).
 */

const DOC_DONE: KnowledgeDocRow = {
  id: "c1",
  name: "handbook.pdf",
  description: null,
  status: "completed",
  statusMessage: null,
  size: 1234,
  createdAt: 1767225600,
  updatedAt: 1767225600,
};

const DOC_PROCESSING: KnowledgeDocRow = {
  ...DOC_DONE,
  id: "c2",
  name: "intro.md",
  status: "processing",
  size: null,
};

type KbFixture = {
  id: string;
  name: string;
  storageKey: string;
  createdBy?: string;
  shareableOnPublish?: boolean;
  createdAt: string;
  updatedAt: string;
};

const OWN: KbFixture = {
  id: "kb-own",
  name: "Handbook",
  storageKey: "kb-own0000001",
  createdBy: "user-1",
  shareableOnPublish: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const OTHER: KbFixture = {
  id: "kb-other",
  name: "Wiki",
  storageKey: "kb-other00001",
  createdBy: "user-2",
  shareableOnPublish: true,
  createdAt: "2026-01-02T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
};

const LEGACY: KbFixture = {
  // A backfilled row with no recorded owner — admin-curated only.
  id: "kb-legacy",
  name: "Legacy corpus",
  storageKey: "kb-comp-legacy",
  createdAt: "2026-01-03T00:00:00.000Z",
  updatedAt: "2026-01-03T00:00:00.000Z",
};

type Route = { status: number; body: unknown };

/**
 * A fetch call the stub must REJECT instead of resolving — the
 * thrown-fetch path (the request never answered: network down, proxy
 * reset) whose `catch` branches set the component's "Couldn't reach
 * the server" fallback copy. The resolve-only route knobs above can't
 * reach those branches: every one of them returns a Response.
 */
type ThrowSpec = {
  /** The fetch method to match ("GET", "POST", …); omitted matches any. */
  method?: string;
  /** The exact request URL (String(input) equality): "/api/kb" is the
   *  list/create route, "/api/kb/<id>" the detail/PATCH/DELETE route,
   *  "/api/kb/<id>/content" the docs/upload route, and
   *  "/api/kb/<id>/content/<docId>" the doc-delete route. The match is
   *  against the RAW string the component sends — write ids pre-encoded
   *  (e.g. "/api/kb/kb-own/content/c%201"), since the route matcher
   *  decodes them but this check does not. */
  url: string;
};

type StubOptions = {
  kbs?: () => KbFixture[];
  listStatus?: number;
  listBody?: unknown;
  detailBodies?: Record<string, unknown>;
  detailStatuses?: Record<string, number>;
  /** Hold a KB's detail response until the test releases it — the gate
   *  fires per request; release all via the returned list. */
  detailGates?: Record<string, Array<() => void>>;
  docsByKb?: Record<string, KnowledgeDocRow[]>;
  createResult?: Route;
  renameResults?: Record<string, Route>;
  /** The shareable-on-publish toggle's PATCH results (#414). */
  shareableResults?: Record<string, Route>;
  deleteResults?: Record<string, Route>;
  uploadResults?: Route[];
  hasKey?: () => boolean;
  agents?: unknown[];
  agentAttachment?: () => unknown;
  onAttach?: () => void;
  contentDeleteResults?: Route[];
  /**
   * Fetch calls that reject instead of resolving (see ThrowSpec).
   * Every matching call rejects every time — retries included — and no
   * route branch runs for it, so nothing lands in `calls`. Default:
   * nothing throws; existing tests are untouched.
   */
  throwOn?: ThrowSpec[];
};

function stubKbFetch(options: StubOptions) {
  const calls = {
    listGets: 0,
    detailGets: [] as Array<{ id: string; method: string }>,
    createBodies: [] as unknown[],
    renameBodies: [] as Array<{ id: string; body: unknown }>,
    deleteKb: [] as string[],
    uploads: [] as string[],
    attachments: [] as unknown[],
    contentDeletes: [] as string[],
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    // The throw-injection knob fires before route matching: a fetch
    // that rejects never produces a Response, so no route branch (or
    // its `calls` recording) runs — the component's bare `catch {}`
    // branches are the only thing that can observe the rejection.
    const thrown = options.throwOn?.find(
      (t) => (t.method === undefined || t.method === method) && t.url === url,
    );
    if (thrown) {
      throw new Error(`stubKbFetch: injected fetch failure (${method} ${url})`);
    }
    const json = (body: unknown, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });
    if (url === "/api/knowledge/config?includeKey=1") {
      return json({ enabled: true, key: { label: "OpenAI", connected: options.hasKey?.() ?? true } });
    }
    if (url === "/api/agents") return json(options.agents ?? []);
    if (url === "/api/agents/a1/knowledge/attachment") {
      if (method === "GET") return json({ kb: options.agentAttachment?.() ?? null });
      if (method === "PUT") {
        calls.attachments.push(JSON.parse(String(init?.body)));
        options.onAttach?.();
        return json({ id: "a1", name: "Reader" });
      }
    }
    if (url === "/api/kb") {
      if (method === "GET") {
        calls.listGets += 1;
        if (options.listStatus !== undefined) {
          return json(options.listBody ?? { error: "list failed" }, options.listStatus);
        }
        return json(options.kbs?.() ?? []);
      }
      if (method === "POST") {
        calls.createBodies.push(init?.body ? JSON.parse(String(init.body)) : null);
        const r = options.createResult;
        if (!r) return json({ error: "unexpected create in this test" }, 500);
        return json(r.body, r.status);
      }
    }
    const kbRoute = url.match(/^\/api\/kb\/([^/]+)$/);
    if (kbRoute) {
      const id = decodeURIComponent(kbRoute[1]!);
      if (method === "GET") {
        calls.detailGets.push({ id, method });
        const gate = options.detailGates?.[id]?.shift();
        if (gate) await gate();
        if (options.detailStatuses?.[id] !== undefined) {
          return json(options.detailBodies?.[id] ?? { error: "detail failed" }, options.detailStatuses[id]!);
        }
        if (options.detailBodies?.[id] !== undefined) return json(options.detailBodies[id]);
        const row = options.kbs?.().find((k) => k.id === id) ?? null;
        return json({ kb: row, docs: [], usedBy: [] });
      }
      if (method === "PATCH") {
        calls.renameBodies.push({ id, body: init?.body ? JSON.parse(String(init.body)) : null });
        // The shareable toggle rides the same PATCH route; its results
        // are configured separately (renameResults stays the rename
        // tests' knob).
        const r = options.shareableResults?.[id] ?? options.renameResults?.[id];
        if (!r) return json({ error: "unexpected rename in this test" }, 500);
        return json(r.body, r.status);
      }
      if (method === "DELETE") {
        calls.deleteKb.push(id);
        const r = options.deleteResults?.[id];
        if (!r) return json({ error: "unexpected kb delete in this test" }, 500);
        return json(r.body, r.status);
      }
    }
    const contentRoute = url.match(/^\/api\/kb\/([^/]+)\/content\/([^/]+)$/);
    if (contentRoute && method === "DELETE") {
      calls.contentDeletes.push(`${contentRoute[1]}/${contentRoute[2]}`);
      const r = options.contentDeleteResults?.[calls.contentDeletes.length - 1];
      if (!r) return json({ error: "unexpected content delete in this test" }, 500);
      return json(r.body, r.status);
    }
    const docsRoute = url.match(/^\/api\/kb\/([^/]+)\/content$/);
    if (docsRoute) {
      const id = decodeURIComponent(docsRoute[1]!);
      if (method === "GET") return json(options.docsByKb?.[id] ?? []);
      if (method === "POST") {
        calls.uploads.push(id);
        const r = options.uploadResults?.[calls.uploads.length - 1];
        if (!r) return json({ error: "unexpected upload in this test" }, 500);
        return json(r.body, r.status);
      }
    }
    return json({ error: `unrouted fetch: ${method} ${url}` }, 500);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, calls };
}

type ManagerProps = Parameters<typeof KnowledgeManager>[0];

function renderManager(overrides: Partial<ManagerProps> = {}) {
  return render(
    <KnowledgeManager
      currentUserId="user-1"
      canManage={false}
      onUnauthorized={vi.fn()}
      {...overrides}
    />,
  );
}

const rowByName = (name: string) => screen.getByText(name).closest("li")!;

describe("KnowledgeManager — the list + lazy counts", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("renders the org's KBs and fills the doc/used-by counts from the detail endpoint", async () => {
    stubKbFetch({
      kbs: () => [OWN, OTHER],
      detailBodies: {
        "kb-own": { kb: OWN, docs: [DOC_DONE], usedBy: [{ id: "a1", name: "Reader" }] },
      },
      // kb-other uses the default detail answer (no docs, no agents).
    });
    renderManager();

    // The rows render immediately (the list fetch), counts follow.
    expect(await screen.findByText("Handbook")).toBeTruthy();
    await waitFor(() => expect(screen.getByText("1 doc")).toBeTruthy());
    expect(screen.getByText("used by 1 agent")).toBeTruthy();
    // The detail fetch per KB carried the used-by scan.
    await waitFor(() => expect(screen.getByText("used by 0 agents")).toBeTruthy());
    expect(screen.getByText("0 docs")).toBeTruthy();
  });

  it("row actions are one non-wrapping group — Open/Rename/Delete can't split across lines (#623)", async () => {
    stubKbFetch({ kbs: () => [OWN] });
    renderManager();

    const open = await screen.findByRole("button", { name: "Open" });
    const rename = screen.getByRole("button", { name: "Rename" });
    const del = screen.getByRole("button", { name: "Delete" });
    // They share one parent (the action group), not the row's wrapping
    // cluster: a wrapping ancestor used to strand Open while Rename and
    // Delete dropped to the next line.
    const group = open.parentElement as HTMLElement;
    expect(rename.parentElement).toBe(group);
    expect(del.parentElement).toBe(group);
    expect(group.className).toContain("flex");
    expect(group.className).toContain("items-center");
    expect(group.className).not.toContain("flex-wrap");
  });

  it("a count that can't be read renders — with a retry, never 0; retry refills", async () => {
    const detailBodies: Record<string, unknown> = {
      "kb-own": { error: "The agent builder is unavailable right now — please try again shortly." },
    };
    const detailStatuses: Record<string, number> = { "kb-own": 502 };
    stubKbFetch({ kbs: () => [OWN], detailBodies, detailStatuses });
    renderManager();

    await waitFor(() => expect(screen.getAllByRole("button", { name: "retry" })).toHaveLength(2));
    // The failure copy renders VISIBLY under each retry chip — not
    // tooltip-only, which is invisible on touch (#567) — once per
    // counts cell.
    expect(
      screen.getAllByText("The agent builder is unavailable right now — please try again shortly."),
    ).toHaveLength(2);
    // No zero read: an unreadable count must not understate usage.
    expect(screen.queryByText("0 docs")).toBeNull();
    expect(screen.queryByText("used by 0 agents")).toBeNull();

    // The retry re-fires the detail fetch with the CURRENT stub state.
    detailBodies["kb-own"] = { kb: OWN, docs: [DOC_DONE], usedBy: [] };
    delete detailStatuses["kb-own"];
    fireEvent.click(screen.getAllByRole("button", { name: "retry" })[0]!);
    await waitFor(() => expect(screen.getByText("1 doc")).toBeTruthy());
    await waitFor(() => expect(screen.getByText("used by 0 agents")).toBeTruthy());
  });

  it("a failed list fetch renders the error + retry, never the empty state", async () => {
    stubKbFetch({ listStatus: 502, listBody: { error: "The agent builder is unavailable right now — please try again shortly." } });
    renderManager();
    await waitFor(() =>
      expect(screen.getByText("The agent builder is unavailable right now — please try again shortly.")).toBeTruthy(),
    );
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByText(/No knowledge bases yet/)).toBeNull();
  });

  it("a thrown list fetch renders the catch copy + retry, never the empty state", async () => {
    // The thrown-fetch twin of the 502 test above: the request never
    // answered, so the !ok branch's extractErrorMessage fallback is
    // bypassed and the catch's own copy is what renders.
    stubKbFetch({ throwOn: [{ url: "/api/kb", method: "GET" }] });
    renderManager();

    await screen.findByText("Couldn't reach the server — please try again.");
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByText(/No knowledge bases yet/)).toBeNull();
  });

  it("an empty org shows the empty state with a create affordance", async () => {
    stubKbFetch({ kbs: () => [] });
    renderManager();
    await waitFor(() => expect(screen.getByText(/No knowledge bases yet/)).toBeTruthy());
    expect(screen.getByRole("button", { name: "+ New knowledge base" })).toBeTruthy();
  });
});

describe("KnowledgeManager — create / rename", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("validates the name and opens the newly created knowledge base", async () => {
    const { calls } = stubKbFetch({
      kbs: () => calls.createBodies.length ? [OWN] : [],
      createResult: { status: 201, body: { ...OWN, name: "Handbook" } },
    });
    renderManager();

    fireEvent.click(await screen.findByRole("button", { name: "+ New knowledge base" }));
    // A whitespace name passes the input's native `required` check but
    // fails the trim — the manager's own refusal, no POST.
    fireEvent.change(screen.getByLabelText("Knowledge base name"), { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(screen.getByText("Name the knowledge base first.")).toBeTruthy());
    expect(calls.createBodies).toHaveLength(0);

    fireEvent.change(screen.getByLabelText("Knowledge base name"), { target: { value: "Handbook" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(calls.createBodies).toHaveLength(1));
    expect(calls.createBodies[0]).toEqual({ name: "Handbook" });
    const heading = await screen.findByRole("heading", { name: "Handbook" });
    expect(document.activeElement).toBe(heading);
    await screen.findByText("No documents yet.");
    await waitFor(() => expect(calls.listGets).toBeGreaterThanOrEqual(2));
  });

  it("a thrown create fetch surfaces the catch copy and keeps the form open", async () => {
    stubKbFetch({ kbs: () => [], throwOn: [{ url: "/api/kb", method: "POST" }] });
    renderManager();

    fireEvent.click(await screen.findByRole("button", { name: "+ New knowledge base" }));
    fireEvent.change(screen.getByLabelText("Knowledge base name"), { target: { value: "Handbook" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    // The catch branch's fallback copy — the POST never answered — and
    // no false success: the form stays open for another attempt.
    await screen.findByText("Couldn't reach the server — please try again.");
    expect(screen.getByLabelText("Knowledge base name")).toBeTruthy();
  });

  it("rename: the inline input prefills, PATCHes the display name, and the refreshed list shows it", async () => {
    const renamed: KbFixture = { ...OWN, name: "Handbook v2" };
    const kbs: KbFixture[] = [OWN];
    stubKbFetch({
      kbs: () => kbs,
      renameResults: { "kb-own": { status: 200, body: renamed } },
    });
    renderManager();

    const row = await screen.findByText("Handbook");
    fireEvent.click(within(row.closest("li")!).getByRole("button", { name: "Rename" }));
    const input = screen.getByLabelText("Knowledge base name") as HTMLInputElement;
    expect(input.value).toBe("Handbook");
    fireEvent.change(input, { target: { value: "Handbook v2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    // The server applied the rename; the manager's post-rename list
    // refresh reads the stub's array — hand it the renamed row before
    // that refresh consumes it.
    kbs[0] = renamed;

    await waitFor(() => expect(screen.getByText("Handbook v2")).toBeTruthy());
  });

  it("rename: a 403 after a stale render surfaces the error AND re-fetches the list", async () => {
    const kbs: KbFixture[] = [OWN];
    const { calls } = stubKbFetch({
      kbs: () => kbs,
      renameResults: { "kb-own": { status: 403, body: { error: "Only the knowledge base's owner and org admins can manage it — ask the owner or an org admin." } } },
    });
    renderManager();

    fireEvent.click(await screen.findByRole("button", { name: "Rename" }));
    fireEvent.change(screen.getByLabelText("Knowledge base name"), { target: { value: "X" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(screen.getByText("Only the knowledge base's owner and org admins can manage it — ask the owner or an org admin.")).toBeTruthy(),
    );
    // The stale-render heal: the list re-fetched.
    await waitFor(() => expect(calls.listGets).toBeGreaterThanOrEqual(2));
  });
});

describe("KnowledgeManager — the delete dialog", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("lists the attached agents, gates Delete on the fresh used-by fetch, and removes the row on success", async () => {
    const kbs: KbFixture[] = [OWN, OTHER];
    const held: Array<() => void> = [];
    // Two kb-own detail GETs fire in this test — the row's lazy counts
    // fill and the dialog's fresh used-by fetch — and both are held.
    const gate = () => new Promise<void>((resolve) => { held.push(resolve); });
    const { calls } = stubKbFetch({
      kbs: () => kbs,
      detailGates: { "kb-own": [gate, gate] },
      detailBodies: {
        // The dialog's fresh detail fetch: one agent attached now.
        "kb-own": { kb: OWN, docs: [DOC_DONE, DOC_PROCESSING], usedBy: [{ id: "a1", name: "Reader" }] },
        "kb-other": { kb: OTHER, docs: [], usedBy: [] },
      },
      deleteResults: { "kb-own": { status: 200, body: { ok: true } } },
    });
    renderManager();

    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Handbook" });
    // While the fresh fetch is held, Delete is disabled — deleting with
    // the blast radius unknown defeats the confirm's purpose.
    expect((within(dialog).getByRole("button", { name: "Delete knowledge base" }) as HTMLButtonElement).disabled).toBe(true);

    // Release (the row's counts fetch and the dialog's fetch share the
    // gate list) — the cascade copy states what the delete DOES:
    // detach-all, docs gone, KB gone, irreversible. No corpus-survival
    // promise.
    held.splice(0).forEach((release) => release());
    await waitFor(() => expect(within(dialog).getByText("Reader")).toBeTruthy());
    expect(within(dialog).getByText(/detaches every agent using it/)).toBeTruthy();
    expect(within(dialog).getByText(/permanently deletes its 2 documents/)).toBeTruthy();
    expect(within(dialog).getByText("Agents using it now (1)")).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "Delete knowledge base" }));
    // The cascade ran; the manager's post-delete list refresh reads the
    // stub's array — hand it the post-delete org before that refresh
    // consumes it.
    kbs.splice(kbs.indexOf(OWN), 1);
    await waitFor(() => expect(calls.deleteKb).toEqual(["kb-own"]));
    // The dialog closes and the refreshed list no longer has the row.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(screen.queryByText("Handbook")).toBeNull());
    expect(screen.getByText("Wiki")).toBeTruthy();
  });

  it("the confirm's guarantee sentence carries the re-check promise (#396)", async () => {
    stubKbFetch({
      kbs: () => [OWN],
      detailBodies: { "kb-own": { kb: OWN, docs: [DOC_DONE], usedBy: [{ id: "a1", name: "Reader" }] } },
      deleteResults: { "kb-own": { status: 200, body: { ok: true } } },
    });
    renderManager();

    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Handbook" });
    await waitFor(() => expect(within(dialog).getByText("Reader")).toBeTruthy());

    // The honesty mechanism is the re-check promise, framed as a
    // guarantee — the narrowed detail scan can't see every attached
    // state, but incompleteness hedging on a destructive confirm would
    // erode trust in the list instead.
    expect(within(dialog).getByText(/detaches every agent using it/)).toBeTruthy();
    expect(within(dialog).getByText(/re-checked at deletion time/)).toBeTruthy();
    expect(within(dialog).getByText(/nothing that still uses this knowledge base is missed/)).toBeTruthy();
    expect(within(dialog).queryByText(/may not be complete/i)).toBeNull();
    expect(within(dialog).queryByText(/could be more/i)).toBeNull();
  });

  it("an empty used-by list says so and still enables Delete", async () => {
    stubKbFetch({
      kbs: () => [OWN],
      deleteResults: { "kb-own": { status: 200, body: { ok: true } } },
    });
    renderManager();

    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Handbook" });
    await waitFor(() => expect(within(dialog).getByText("No agents are using it.")).toBeTruthy());
    await waitFor(() =>
      expect((within(dialog).getByRole("button", { name: "Delete knowledge base" }) as HTMLButtonElement).disabled).toBe(false),
    );
    expect(within(dialog).getByText(/permanently deletes its 0 documents/)).toBeTruthy();
  });

  it("a failed cascade surfaces the route's copy (503 lock contention) and keeps the dialog open", async () => {
    stubKbFetch({
      kbs: () => [OWN],
      detailBodies: { "kb-own": { kb: OWN, docs: [], usedBy: [] } },
      deleteResults: {
        "kb-own": {
          status: 503,
          body: { error: "Couldn't delete this knowledge base right now — please try again." },
        },
      },
    });
    renderManager();

    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Handbook" });
    await waitFor(() =>
      expect((within(dialog).getByRole("button", { name: "Delete knowledge base" }) as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete knowledge base" }));
    await waitFor(() =>
      expect(within(dialog).getByText("Couldn't delete this knowledge base right now — please try again.")).toBeTruthy(),
    );
    expect(screen.getByRole("dialog", { name: "Delete Handbook" })).toBeTruthy();
  });

  it("a failed delete re-checks the used-by list in place — the displayed blast radius can't drift between attempts (#385)", async () => {
    // Three kb-own detail GETs fire: the row's lazy counts, the dialog's
    // fresh fetch, and the re-check after the failed DELETE. The re-check
    // is held so the stub's answer can change underneath it (an agent
    // detached elsewhere between the attempt and the re-check).
    const held: Array<() => void> = [];
    const gate = () => new Promise<void>((resolve) => held.push(resolve));
    const detailBodies: Record<string, unknown> = {
      "kb-own": { kb: OWN, docs: [], usedBy: [{ id: "a1", name: "Reader" }] },
    };
    const { calls } = stubKbFetch({
      kbs: () => [OWN],
      detailGates: { "kb-own": [gate, gate, gate] },
      detailBodies,
      deleteResults: {
        "kb-own": {
          status: 503,
          body: { error: "Couldn't delete this knowledge base right now — please try again." },
        },
      },
    });
    renderManager();

    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Handbook" });
    held.splice(0).forEach((release) => release());
    await waitFor(() => expect(within(dialog).getByText("Reader")).toBeTruthy());
    const detailGetsBefore = calls.detailGets.length;

    fireEvent.click(within(dialog).getByRole("button", { name: "Delete knowledge base" }));
    await waitFor(() =>
      expect(within(dialog).getByText("Couldn't delete this knowledge base right now — please try again.")).toBeTruthy(),
    );
    // The failed attempt fired a fresh used-by fetch and Delete re-gates
    // on it (the blast radius is unknown until the re-check lands).
    await waitFor(() => expect(calls.detailGets.length).toBeGreaterThan(detailGetsBefore));
    expect(
      (within(dialog).getByRole("button", { name: "Delete knowledge base" }) as HTMLButtonElement).disabled,
    ).toBe(true);

    // The re-check's answer differs from the open-time list — the dialog
    // shows the CURRENT usage, error still on screen, Delete re-enabled.
    detailBodies["kb-own"] = { kb: OWN, docs: [], usedBy: [] };
    held.splice(0).forEach((release) => release());
    await waitFor(() => expect(within(dialog).getByText("No agents are using it.")).toBeTruthy());
    expect(within(dialog).getByText("Agents using it now (0)")).toBeTruthy();
    expect(
      within(dialog).getByText("Couldn't delete this knowledge base right now — please try again."),
    ).toBeTruthy();
    expect(
      (within(dialog).getByRole("button", { name: "Delete knowledge base" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("a failed used-by fetch renders the load-error pane — its fetch-failure copy, a Retry, and one Cancel (#561)", async () => {
    // The dialog's only pane with no unit coverage through #545's edit
    // of it. The 500 carries an empty body, so the pane renders the
    // component's own fetch-failure fallback — no route message to lean
    // on — and Retry offers the re-fetch. The footer Cancel is this
    // pane's ONLY Cancel: it renders pane-invariantly (the #526 focus
    // target) and #545 made it the single close affordance here, so a
    // duplicate close control re-added anywhere in the dialog breaks
    // the length pin.
    stubKbFetch({
      kbs: () => [OWN],
      detailStatuses: { "kb-own": 500 },
      detailBodies: { "kb-own": {} },
    });
    renderManager();

    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Handbook" });
    await waitFor(() =>
      expect(within(dialog).getByText("Failed to load the usage (500)")).toBeTruthy(),
    );
    expect(within(dialog).getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(within(dialog).getAllByRole("button", { name: "Cancel" })).toHaveLength(1);
  });

  it("a thrown used-by fetch renders the same load-error pane — the catch copy, a Retry, and one Cancel", async () => {
    // The throw twin of the #561 pin above: the fetch REJECTS (network
    // failure) instead of answering 500, so the pane's copy is the
    // catch branch's own fallback — no route message to lean on. The
    // same URL also serves the row's lazy counts fill, whose catch
    // renders its own (different) fallback behind the dialog.
    stubKbFetch({ kbs: () => [OWN], throwOn: [{ url: "/api/kb/kb-own", method: "GET" }] });
    renderManager();

    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Handbook" });
    await waitFor(() =>
      expect(within(dialog).getByText("Couldn't reach the server — please try again.")).toBeTruthy(),
    );
    expect(within(dialog).getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(within(dialog).getAllByRole("button", { name: "Cancel" })).toHaveLength(1);
    // The shared throw also landed on the row's lazy counts fill — the
    // counts catch's per-row fallback renders as VISIBLE text under
    // each retry chip (ShareableCell's hint-line idiom: tooltip-only
    // text is invisible on touch, #567), once per counts cell.
    const countRetries = await screen.findAllByRole("button", { name: "retry" });
    expect(countRetries).toHaveLength(2);
    expect(screen.getAllByText("Couldn't reach the server — try again shortly.")).toHaveLength(2);
  });
});

describe("KnowledgeManager — the delete dialog's focus (#503, adopted #526)", () => {
  const mountedBackgrounds: HTMLButtonElement[] = [];
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    // cleanup() unmounts React trees but not manually-appended nodes —
    // without this a background button leaks into the next test's DOM.
    for (const el of mountedBackgrounds.splice(0)) el.remove();
  });

  /** A focusable element OUTSIDE the dialog — the background page Tab
   *  must never reach while the dialog claims aria-modal. */
  function mountBackground(): HTMLButtonElement {
    const background = document.createElement("button");
    background.type = "button";
    background.textContent = "background row action";
    document.body.appendChild(background);
    mountedBackgrounds.push(background);
    return background;
  }

  it("opens on Cancel — the safe action — through the fresh used-by load", async () => {
    stubKbFetch({
      kbs: () => [OWN],
      detailBodies: { "kb-own": { kb: OWN, docs: [], usedBy: [] } },
    });
    renderManager();

    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Handbook" });
    // The footer Cancel renders in every pane, so the confirm convention
    // ("opens on Cancel") holds from the first paint — while the used-by
    // fetch is still resolving and after it lands.
    expect(document.activeElement).toBe(
      within(dialog).getByRole("button", { name: "Cancel" }),
    );
    await waitFor(() =>
      expect(within(dialog).getByText("No agents are using it.")).toBeTruthy(),
    );
    expect(document.activeElement).toBe(
      within(dialog).getByRole("button", { name: "Cancel" }),
    );
  });

  it("Tab cycles within the dialog and never reaches a background control", async () => {
    const background = mountBackground();
    stubKbFetch({
      kbs: () => [OWN],
      detailBodies: { "kb-own": { kb: OWN, docs: [], usedBy: [] } },
    });
    renderManager();

    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Handbook" });
    await waitFor(() =>
      expect(within(dialog).getByText("No agents are using it.")).toBeTruthy(),
    );
    // The loaded pane's focusables run Cancel → Delete knowledge base;
    // forward Tab from the last wraps to the first, Shift+Tab from the
    // first wraps to the last — the background page stays unreachable.
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    const del = within(dialog).getByRole("button", { name: "Delete knowledge base" });
    fireEvent.keyDown(del, { key: "Tab" });
    expect(document.activeElement).toBe(cancel);
    fireEvent.keyDown(cancel, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(del);
    expect(document.activeElement).not.toBe(background);
  });

  it("closing returns focus to the control that opened the dialog", async () => {
    stubKbFetch({
      kbs: () => [OWN],
      detailBodies: { "kb-own": { kb: OWN, docs: [], usedBy: [] } },
    });
    renderManager();

    // The row's Delete button is the trigger; jsdom doesn't focus on
    // click, so focus it first the way a real browser's click would.
    await screen.findByText("Handbook");
    const rowDelete = within(rowByName("Handbook")).getByRole("button", { name: "Delete" });
    (rowDelete as HTMLButtonElement).focus();
    fireEvent.click(rowDelete);
    const dialog = await screen.findByRole("dialog", { name: "Delete Handbook" });

    // Cancel closes the dialog — the manager (and the trigger) stay
    // mounted, and focus returns to the control that opened it.
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(rowDelete);
  });

  it("backdrop dismissal stays intact: the overlay closes, a click on the panel never does", async () => {
    stubKbFetch({
      kbs: () => [OWN],
      detailBodies: { "kb-own": { kb: OWN, docs: [], usedBy: [] } },
    });
    renderManager();

    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await screen.findByRole("dialog", { name: "Delete Handbook" });
    fireEvent.click(screen.getByRole("dialog"));
    expect(screen.queryByRole("dialog", { name: "Delete Handbook" })).toBeTruthy();
    // The overlay is the dialog panel's parent (the manager renders
    // more than the dialog, so the container's first child is the page
    // div, not the backdrop).
    fireEvent.click(screen.getByRole("dialog", { name: "Delete Handbook" }).parentElement as HTMLElement);
    expect(screen.queryByRole("dialog", { name: "Delete Handbook" })).toBeNull();
  });

  it("Escape stays this dialog's own business — the focus hook adds no dismissal", async () => {
    stubKbFetch({
      kbs: () => [OWN],
      detailBodies: { "kb-own": { kb: OWN, docs: [], usedBy: [] } },
    });
    renderManager();

    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await screen.findByRole("dialog", { name: "Delete Handbook" });
    fireEvent.keyDown(document.body, { key: "Escape" });
    // Pinned as-is: Escape is a no-op — this confirm keeps its
    // backdrop/Cancel dismissal contract (adjudicated in #527; the
    // publish and builder-update dialogs are the Escape-enabled ones).
    expect(screen.queryByRole("dialog", { name: "Delete Handbook" })).toBeTruthy();
  });
});

describe("KnowledgeManager — per-row authz rendering", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("a plain member curates only their own KB — others' and legacy rows hide Rename/Delete", async () => {
    stubKbFetch({ kbs: () => [OWN, OTHER, LEGACY] });
    renderManager({ currentUserId: "user-1", canManage: false });

    await screen.findByText("Legacy corpus");
    expect(within(rowByName("Handbook")).getByRole("button", { name: "Rename" })).toBeTruthy();
    expect(within(rowByName("Handbook")).getByRole("button", { name: "Delete" })).toBeTruthy();
    expect(within(rowByName("Wiki")).queryByRole("button", { name: "Rename" })).toBeNull();
    expect(within(rowByName("Wiki")).queryByRole("button", { name: "Delete" })).toBeNull();
    expect(within(rowByName("Legacy corpus")).queryByRole("button", { name: "Rename" })).toBeNull();
    expect(within(rowByName("Legacy corpus")).queryByRole("button", { name: "Delete" })).toBeNull();
    // Every row stays openable — reads are any org member.
    expect(within(rowByName("Wiki")).getByRole("button", { name: "Open" })).toBeTruthy();
    // The owner relation is honest about what the client can see.
    expect(within(rowByName("Handbook")).getByText(/Owned by you/)).toBeTruthy();
    expect(within(rowByName("Wiki")).getByText(/Owned by another member/)).toBeTruthy();
    expect(within(rowByName("Legacy corpus")).getByText(/No recorded owner/)).toBeTruthy();
  });

  it("an org admin curates every row, including legacy no-owner rows", async () => {
    stubKbFetch({ kbs: () => [OWN, OTHER, LEGACY] });
    renderManager({ currentUserId: "user-1", canManage: true });

    await screen.findByText("Legacy corpus");
    for (const name of ["Handbook", "Wiki", "Legacy corpus"]) {
      expect(within(rowByName(name)).getByRole("button", { name: "Rename" })).toBeTruthy();
      expect(within(rowByName(name)).getByRole("button", { name: "Delete" })).toBeTruthy();
    }
  });

  it("a member opening a colleague's KB gets the read-only panel with an explanation", async () => {
    stubKbFetch({
      kbs: () => [OTHER],
      docsByKb: { "kb-other": [DOC_DONE] },
    });
    renderManager({ currentUserId: "user-1", canManage: false });

    fireEvent.click(await screen.findByRole("button", { name: "Open" }));
    await waitFor(() => expect(screen.getByText("handbook.pdf")).toBeTruthy());
    // Read-only: no upload rows, no doc delete buttons, explanation shown.
    expect(screen.queryByText("Files")).toBeNull();
    expect(screen.queryByText("Choose files…")).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    expect(screen.getByText(/viewing it read-only/)).toBeTruthy();
    // The status chip still renders for the reader.
    expect(screen.getByText("Ready")).toBeTruthy();
  });
});

async function openAddDocuments(source?: "Paste text" | "Web page") {
  const button = await screen.findByRole<HTMLButtonElement>("button", { name: "Add documents" });
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
  if (source) fireEvent.click(screen.getByRole("button", { name: source }));
  return button;
}

describe("KnowledgeManager — the curation panel", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/knowledge");
  });

  it("opens the base named by the builder's document link", async () => {
    window.history.replaceState(null, "", "/knowledge?kb=kb-own");
    stubKbFetch({ kbs: () => [OWN, OTHER], docsByKb: { "kb-own": [DOC_DONE] } });
    renderManager();
    await screen.findByRole("heading", { name: "Handbook" });
    expect(await screen.findByText("handbook.pdf")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Wiki" })).toBeNull();
  });

  it("opens one upload source at a time below the document list", async () => {
    stubKbFetch({ kbs: () => [OWN], docsByKb: { "kb-own": [] } });
    renderManager({ currentUserId: "user-1", canManage: false });

    fireEvent.click(await screen.findByRole("button", { name: "Open" }));
    const emptyList = await screen.findByText("No documents yet.");
    expect(screen.queryByLabelText("Upload files")).toBeNull();
    const add = await openAddDocuments();
    expect(add.getAttribute("aria-expanded")).toBe("true");
    const picker = screen.getByLabelText("Upload files");
    expect(emptyList.compareDocumentPosition(picker) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText("Advanced — chunk size and overlap")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Paste text" }));
    expect(screen.queryByLabelText("Upload files")).toBeNull();
    expect(screen.getByRole("button", { name: "Add text" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Web page" }));
    expect(screen.queryByRole("button", { name: "Add text" })).toBeNull();
    expect(screen.getByRole("button", { name: "Add URL" })).toBeTruthy();
    expect(screen.queryByText("Advanced — chunk size and overlap")).toBeNull();
  });

  it("labels the add form and the existing-doc list, with the live count (#624)", async () => {
    stubKbFetch({
      kbs: () => [OWN],
      docsByKb: { "kb-own": [DOC_DONE, DOC_PROCESSING] },
    });
    renderManager({ currentUserId: "user-1", canManage: false });

    fireEvent.click(await screen.findByRole("button", { name: "Open" }));
    expect(
      screen.getByRole("button", { name: "Add documents" }),
    ).toBeTruthy();
    await waitFor(() =>
      expect(
        screen.getByRole("heading", { name: "Existing documents (2)" }),
      ).toBeTruthy(),
    );
  });

  it("a read-only viewer sees Existing documents but no Add documents section (#624)", async () => {
    stubKbFetch({
      kbs: () => [OTHER],
      docsByKb: { "kb-other": [DOC_DONE] },
    });
    renderManager({ currentUserId: "user-1", canManage: false });

    fireEvent.click(await screen.findByRole("button", { name: "Open" }));
    await waitFor(() =>
      expect(
        screen.getByRole("heading", { name: "Existing documents (1)" }),
      ).toBeTruthy(),
    );
    expect(screen.queryByRole("button", { name: "Add documents" })).toBeNull();
  });

  it("document names claim a full row on phones instead of collapsing beside the meta (#622)", async () => {
    stubKbFetch({ kbs: () => [OWN], docsByKb: { "kb-own": [DOC_DONE] } });
    renderManager({ currentUserId: "user-1", canManage: false });

    fireEvent.click(await screen.findByRole("button", { name: "Open" }));
    const name = await screen.findByText("handbook.pdf");
    // Below `sm` the name spans the row and the chip/size/date/Delete
    // wrap beneath it; `sm:basis-auto` restores the inline layout on
    // desktop. Without the basis pin, four `shrink-0` siblings squeezed
    // the name to ~68px and `break-words` stacked it per fragment.
    expect(name.className).toContain("basis-full");
    expect(name.className).toContain("sm:basis-auto");
    expect(name.className).toContain("break-words");
    // The meta items survived the wrap instead of being crowded out
    // (the KB list row above also carries a Delete — scope to the doc).
    expect(screen.getByText("Ready")).toBeTruthy();
    const docRow = name.closest("div")!;
    expect(within(docRow).getByRole("button", { name: "Delete" })).toBeTruthy();
  });

  it("the panel header shows the created date + a labeled Storage-key tooltip, never the raw key (#486)", async () => {
    stubKbFetch({ kbs: () => [OWN] });
    renderManager({ currentUserId: "user-1", canManage: false });

    fireEvent.click(await screen.findByRole("button", { name: "Open" }));
    const label = await screen.findByText("Storage key");
    // The raw key left the subtitle — it renders nowhere as text, only
    // rides the labeled hover tooltip for support copy-paste.
    expect(screen.queryByText("kb-own0000001")).toBeNull();
    expect(label.getAttribute("title")).toBe("kb-own0000001");
    // The subtitle carries the created date, rendered exactly as the
    // list rows render theirs (both computed in this environment, so
    // the locale/timezone agrees).
    expect(
      screen.getByText(`Created ${new Date(OWN.createdAt).toLocaleDateString()}`),
    ).toBeTruthy();
  });

  it("a text upload POSTs the KB-addressed route, reloads the list, and invalidates the row's counts", async () => {
    const docs: KnowledgeDocRow[] = [];
    const { calls } = stubKbFetch({
      kbs: () => [OWN],
      docsByKb: { "kb-own": docs },
      uploadResults: [{ status: 202, body: { id: "c9", name: "Intro", status: "processing" } }],
    });
    renderManager({ currentUserId: "user-1", canManage: false });

    fireEvent.click(await screen.findByRole("button", { name: "Open" }));
    await waitFor(() => expect(screen.getByText("No documents yet.")).toBeTruthy());
    const detailsBefore = calls.detailGets.filter((d) => d.id === "kb-own").length;
    const add = await openAddDocuments("Paste text");

    fireEvent.change(screen.getByLabelText("Pasted text document name"), { target: { value: "Intro" } });
    fireEvent.change(screen.getByLabelText("Paste text to add as a document"), { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Add text" }));
    // The upload's 202 lands and the manager reloads the list — the
    // stub's docs array must carry the new row before that reload
    // consumes it (the service writes the row after its 202; here the
    // stub plays the service).
    docs.push(DOC_PROCESSING);
    await waitFor(() => expect(calls.uploads).toEqual(["kb-own"]));

    await waitFor(() => expect(screen.getByText("intro.md")).toBeTruthy());
    expect(screen.getByText("Processing")).toBeTruthy();
    expect(add.getAttribute("aria-expanded")).toBe("false");
    // The counts were invalidated and the detail fetch re-fired.
    await waitFor(() =>
      expect(calls.detailGets.filter((d) => d.id === "kb-own").length).toBeGreaterThan(detailsBefore),
    );
  });

  it("a 403 upload surfaces the route's error and re-fetches the list (stale render heals)", async () => {
    const docs: KnowledgeDocRow[] = [];
    const { calls } = stubKbFetch({
      kbs: () => [OWN],
      docsByKb: { "kb-own": docs },
      uploadResults: [{ status: 403, body: { error: "Only the knowledge base's owner and org admins can manage it — ask the owner or an org admin." } }],
    });
    renderManager({ currentUserId: "user-1", canManage: false });

    fireEvent.click(await screen.findByRole("button", { name: "Open" }));
    await openAddDocuments("Paste text");

    fireEvent.change(screen.getByLabelText("Pasted text document name"), { target: { value: "X" } });
    fireEvent.change(screen.getByLabelText("Paste text to add as a document"), { target: { value: "text" } });
    fireEvent.click(screen.getByRole("button", { name: "Add text" }));

    await waitFor(() =>
      expect(screen.getByText("Only the knowledge base's owner and org admins can manage it — ask the owner or an org admin.")).toBeTruthy(),
    );
    await waitFor(() => expect(calls.listGets).toBeGreaterThanOrEqual(2));
    // A plain route error carries no structured code — no Manage keys
    // link may ride it (#485).
    expect(screen.queryByRole("link", { name: "Manage keys →" })).toBeNull();
  });

  it("shows the missing key before upload and enables Add documents when rechecked", async () => {
    let connected = false;
    stubKbFetch({ kbs: () => [OWN], hasKey: () => connected });
    renderManager();
    fireEvent.click(await screen.findByRole("button", { name: "Open" }));

    await screen.findByText("Connect your OpenAI API key to add documents.");
    const manage = screen.getByRole("link", { name: "Manage keys" });
    expect(manage.getAttribute("href")).toBe("/app/credentials");
    expect(manage.getAttribute("target")).toBe("_blank");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add documents" }).disabled).toBe(true);

    connected = true;
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await openAddDocuments();
    expect(screen.getByLabelText("Upload files")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Manage keys" })).toBeNull();
  });

  it("lets a reader explicitly switch a builder agent they own and then open chat", async () => {
    const usedBy: Array<{ id: string; name: string }> = [];
    const { calls } = stubKbFetch({
      kbs: () => [OTHER],
      detailBodies: { "kb-other": { kb: OTHER, docs: [], usedBy } },
      agents: [
        { id: "a1", name: "Reader", origin: "builder", authorUserId: "user-1" },
        { id: "a2", name: "Other user’s agent", origin: "builder", authorUserId: "user-2" },
        { id: "a3", name: "Custom agent", origin: "manual", authorUserId: "user-1" },
      ],
      agentAttachment: () => OWN,
      onAttach: () => usedBy.push({ id: "a1", name: "Reader" }),
    });
    renderManager();
    fireEvent.click(await screen.findByRole("button", { name: "Open" }));
    fireEvent.click(screen.getByRole("button", { name: "Attach to agent" }));

    const picker = await screen.findByRole("combobox", { name: "Choose a builder agent" });
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["Select an agent", "Reader"]);
    fireEvent.change(picker, { target: { value: "a1" } });
    await screen.findByText(/This agent currently uses/);
    expect(calls.attachments).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Switch knowledge base" }));
    const tryLink = await screen.findByRole("link", { name: "Try in chat with Reader" });
    expect(tryLink.getAttribute("href")).toBe("/app?agent=a1");
    expect(calls.attachments).toEqual([{ kbId: OTHER.id, expectedKbId: OWN.id }]);
  });

  it("a key-gate 400 (the route's structured code) pairs the copy with the Manage keys link to /app/credentials (#485)", async () => {
    stubKbFetch({
      kbs: () => [OWN],
      docsByKb: { "kb-own": [] },
      uploadResults: [{
        status: 400,
        body: {
          error: "This knowledge base embeds with your own OpenAI key — connect one in API keys and try again.",
          code: "KB_EMBEDDING_KEY_MISSING",
        },
      }],
    });
    renderManager({ currentUserId: "user-1", canManage: false });

    fireEvent.click(await screen.findByRole("button", { name: "Open" }));
    await openAddDocuments("Paste text");

    fireEvent.change(screen.getByLabelText("Pasted text document name"), { target: { value: "X" } });
    fireEvent.change(screen.getByLabelText("Paste text to add as a document"), { target: { value: "text" } });
    fireEvent.click(screen.getByRole("button", { name: "Add text" }));

    await waitFor(() =>
      expect(screen.getByText(/embeds with your own OpenAI key/)).toBeTruthy(),
    );
    expect(screen.getByRole("link", { name: "Manage keys →" }).getAttribute("href")).toBe("/app/credentials");
  });

  it("a later plain error clears the Manage keys link — it only rides the key-gate error (#485)", async () => {
    stubKbFetch({
      kbs: () => [OWN],
      docsByKb: { "kb-own": [] },
      uploadResults: [{
        status: 400,
        body: {
          error: "This knowledge base embeds with your own OpenAI key — connect one in API keys and try again.",
          code: "KB_EMBEDDING_KEY_MISSING",
        },
      }],
    });
    renderManager({ currentUserId: "user-1", canManage: false });

    fireEvent.click(await screen.findByRole("button", { name: "Open" }));
    await openAddDocuments("Paste text");
    fireEvent.change(screen.getByLabelText("Pasted text document name"), { target: { value: "X" } });
    fireEvent.change(screen.getByLabelText("Paste text to add as a document"), { target: { value: "text" } });
    fireEvent.click(screen.getByRole("button", { name: "Add text" }));
    await screen.findByRole("link", { name: "Manage keys →" });

    // A client-side validation failure (no fetch fires) replaces the
    // message — the link must not survive it.
    fireEvent.change(screen.getByLabelText("Pasted text document name"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Add text" }));
    await waitFor(() =>
      expect(screen.getByText("Name the document so it's findable in the list.")).toBeTruthy(),
    );
    expect(screen.queryByRole("link", { name: "Manage keys →" })).toBeNull();
  });

  it("a thrown docs fetch renders the panel's catch copy with a Retry", async () => {
    // The docs-load catch branch — its copy differs from the manager's
    // other catch sites ("try again shortly", no "please"), so it is a
    // distinct string to pin.
    stubKbFetch({ kbs: () => [OWN], throwOn: [{ url: "/api/kb/kb-own/content", method: "GET" }] });
    renderManager({ currentUserId: "user-1", canManage: false });

    fireEvent.click(await screen.findByRole("button", { name: "Open" }));
    await screen.findByText("Couldn't reach the server — try again shortly.");
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("doc delete opens the styled confirm naming the document; confirming DELETEs the KB-addressed route, and the reload is the truth", async () => {
    const docs: KnowledgeDocRow[] = [DOC_DONE];
    const { calls } = stubKbFetch({
      kbs: () => [OWN],
      docsByKb: { "kb-own": docs },
      contentDeleteResults: [{ status: 200, body: { ok: true } }],
    });
    renderManager({ currentUserId: "user-1", canManage: false });

    fireEvent.click(await screen.findByRole("button", { name: "Open" }));
    await waitFor(() => expect(screen.getByText("handbook.pdf")).toBeTruthy());

    // Scope to the DOC row — the owner's list row carries a Delete too.
    const docRow = screen.getByText("handbook.pdf").closest("div")!;
    fireEvent.click(within(docRow).getByRole("button", { name: "Delete" }));
    // The styled confirm (#518) names the victim and states what a DOC
    // delete actually does (docs/knowledge-bases.md): pure corpus
    // curation — attached agents keep working; the KB-cascade copy
    // (detach every agent, delete the KB) is a different operation's ask.
    const ask = await screen.findByRole("dialog", {
      name: 'Delete "handbook.pdf" from the knowledge base',
    });
    expect(ask.textContent).toContain("This cannot be undone.");
    expect(ask.textContent).toContain(
      "Agents attached to this knowledge base keep working",
    );
    // The confirm passed; the stub records the DELETE synchronously and
    // the manager's post-delete reload reads the array — hand it the
    // post-delete corpus before that reload consumes it.
    docs.pop();
    fireEvent.click(within(ask).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(calls.contentDeletes).toEqual(["kb-own/c1"]));
    // The dialog closes on any outcome.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(screen.queryByText("handbook.pdf")).toBeNull());
    await waitFor(() => expect(screen.getByText("No documents yet.")).toBeTruthy());
  });

  it("Cancel and Escape never fire the doc DELETE", async () => {
    const docs: KnowledgeDocRow[] = [DOC_DONE];
    const { calls } = stubKbFetch({
      kbs: () => [OWN],
      docsByKb: { "kb-own": docs },
      contentDeleteResults: [{ status: 200, body: { ok: true } }],
    });
    renderManager({ currentUserId: "user-1", canManage: false });

    fireEvent.click(await screen.findByRole("button", { name: "Open" }));
    await waitFor(() => expect(screen.getByText("handbook.pdf")).toBeTruthy());
    const docRow = screen.getByText("handbook.pdf").closest("div")!;
    // Cancel = no DELETE…
    fireEvent.click(within(docRow).getByRole("button", { name: "Delete" }));
    fireEvent.click(
      within(
        await screen.findByRole("dialog", {
          name: 'Delete "handbook.pdf" from the knowledge base',
        }),
      ).getByRole("button", { name: "Cancel" }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls.contentDeletes).toEqual([]);
    // …and neither does Escape.
    fireEvent.click(within(docRow).getByRole("button", { name: "Delete" }));
    await screen.findByRole("dialog", {
      name: 'Delete "handbook.pdf" from the knowledge base',
    });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls.contentDeletes).toEqual([]);
    expect(screen.getByText("handbook.pdf")).toBeTruthy();
  });

  it("a 401 anywhere hands off to onUnauthorized", async () => {
    const onUnauthorized = vi.fn();
    stubKbFetch({ listStatus: 401, listBody: { error: "Unauthorized" } });
    renderManager({ onUnauthorized });
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });
});

describe("KnowledgeManager — the shareable-on-publish toggle (#414)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("turning shareable ON asks first; Cancel and Escape leave it off and send no PATCH (#627)", async () => {
    const { calls } = stubKbFetch({ kbs: () => [OWN] });
    renderManager({ currentUserId: "user-1", canManage: false });

    const toggle = await screen.findByRole("switch", {
      name: /shareable on publish — handbook/i,
    });
    fireEvent.click(toggle);

    // The ask names the KB and explains the consequence. The switch
    // stays OFF (controlled by the stored state) and nothing fires yet.
    const dialog = await screen.findByRole("dialog", {
      name: 'Make "Handbook" shareable on publish?',
    });
    // The visible copy names the KB — the accessible name is not drawn,
    // and the page shows several rows.
    expect(
      within(dialog).getByText(/Make "Handbook" shareable on publish\?/),
    ).toBeTruthy();
    expect(
      within(dialog).getByText(/future installers .* will get a copy/i),
    ).toBeTruthy();
    expect((toggle as HTMLInputElement).checked).toBe(false);
    expect(calls.renameBodies).toHaveLength(0);

    // Cancel dismisses: no request, still off.
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls.renameBodies).toHaveLength(0);
    expect((toggle as HTMLInputElement).checked).toBe(false);

    // Escape does the same.
    fireEvent.click(toggle);
    await screen.findByRole("dialog", {
      name: 'Make "Handbook" shareable on publish?',
    });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls.renameBodies).toHaveLength(0);
  });

  it("confirming the ask flips optimistically, PATCHes the new value, and reverts on failure", async () => {
    const { calls } = stubKbFetch({
      kbs: () => [OWN],
      shareableResults: {
        "kb-own": { status: 500, body: { error: "Rate limit exceeded. Try again in 5 seconds." } },
      },
    });
    renderManager({ currentUserId: "user-1", canManage: false });

    // The owner gets the toggle (a switch, not read-only text).
    const toggle = await screen.findByRole("switch", {
      name: /shareable on publish — handbook/i,
    });
    expect((toggle as HTMLInputElement).checked).toBe(false);
    // The explanation is visible text (not tooltip-only — invisible on
    // touch) and wired to the switch via aria-describedby.
    expect(screen.getByText(/installers get a copy of these documents/i)).toBeTruthy();
    expect(toggle.getAttribute("aria-describedby")).toBe("shareable-hint-kb-own");

    fireEvent.click(toggle);
    const dialog = await screen.findByRole("dialog", {
      name: 'Make "Handbook" shareable on publish?',
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Share on publish" }),
    );

    // The flip is optimistic: the checkbox flips BEFORE the PATCH lands.
    expect((toggle as HTMLInputElement).checked).toBe(true);

    // The PATCH carries only the shareable field.
    await waitFor(() => expect(calls.renameBodies).toHaveLength(1));
    expect(calls.renameBodies[0]).toEqual({
      id: "kb-own",
      body: { shareableOnPublish: true },
    });

    // The failure reverts the flip and surfaces the retryable error; the
    // dialog has closed either way.
    await waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(false));
    await screen.findByText(/rate limit exceeded/i);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a thrown toggle PATCH reverts the optimistic flip and surfaces the catch copy", async () => {
    stubKbFetch({ kbs: () => [OWN], throwOn: [{ url: "/api/kb/kb-own", method: "PATCH" }] });
    renderManager({ currentUserId: "user-1", canManage: false });

    const toggle = await screen.findByRole("switch", {
      name: /shareable on publish — handbook/i,
    });
    fireEvent.click(toggle);
    fireEvent.click(
      within(
        await screen.findByRole("dialog", {
          name: 'Make "Handbook" shareable on publish?',
        }),
      ).getByRole("button", { name: "Share on publish" }),
    );
    expect((toggle as HTMLInputElement).checked).toBe(true);
    // The catch branch keeps the same promise the !ok branch does — the
    // optimistic flip reverts when the request never answers — before
    // surfacing its fallback copy.
    await waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(false));
    await screen.findByText("Couldn't reach the server — please try again.");
  });

  it("an org admin can flip a KB they don't own — the PATCH succeeds and the row keeps the new state", async () => {
    const { calls } = stubKbFetch({
      kbs: () => [OTHER],
      shareableResults: {
        "kb-other": { status: 200, body: { ...OTHER, shareableOnPublish: false } },
      },
    });
    renderManager({ currentUserId: "user-1", canManage: true });

    const toggle = await screen.findByRole("switch", {
      name: /shareable on publish — wiki/i,
    });
    expect((toggle as HTMLInputElement).checked).toBe(true);
    // Turning OFF is the privacy-safe direction — no ask (#627).
    fireEvent.click(toggle);
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(calls.renameBodies).toHaveLength(1));
    expect(calls.renameBodies[0]).toEqual({
      id: "kb-other",
      body: { shareableOnPublish: false },
    });
    // No revert: the optimistic state stands (the PATCH succeeded).
    await waitFor(() =>
      expect((screen.getByRole("switch") as HTMLInputElement).checked).toBe(false),
    );
    expect(screen.queryByText(/rate limit/i)).toBeNull();
  });

  it("a plain member (not the owner, no admin role) sees the read-only state — no control", async () => {
    stubKbFetch({ kbs: () => [OTHER] });
    renderManager({ currentUserId: "user-1", canManage: false });

    await screen.findByText("Wiki");
    expect(screen.getByText("Shareable on publish: On")).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("a 403 after a stale render reverts the flip and re-fetches the list to heal", async () => {
    const { calls } = stubKbFetch({
      kbs: () => [OTHER],
      shareableResults: {
        "kb-other": { status: 403, body: { error: "Forbidden" } },
      },
    });
    renderManager({ currentUserId: "user-1", canManage: true });

    const toggle = await screen.findByRole("switch", {
      name: /shareable on publish — wiki/i,
    });
    fireEvent.click(toggle);
    await waitFor(() => expect(calls.renameBodies).toHaveLength(1));
    // Revert...
    await waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(true));
    // ...error surfaced, and the list re-fetched (the heal).
    await screen.findByText(/forbidden/i);
    await waitFor(() => expect(calls.listGets).toBe(2));
  });
});
