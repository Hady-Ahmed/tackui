// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { PublicAgent } from "@/lib/agents/agents.config";
import { BuilderUpdateDialog } from "./builder-update-dialog";

/**
 * The sync-confirm dialog (#435): the structural facts render, the seal
 * holds (no instruction/config content — the sealed-copy guarantee,
 * pinned), the credential-needs line links to credentials, and the
 * confirm wires to the sync route — the coded-conflict 409 gets the
 * race copy, state-block 409s surface their route copy verbatim — plus
 * the success-close behavior. RTL cleanup in afterEach (vitest's
 * `globals: false` disables auto-cleanup); fetch is stubbed with
 * vi.stubGlobal, the module-boundary seam this dialog reads through.
 * Follows components/builder/builder-form.test.tsx.
 *
 * The #463 confirm-time re-check: a checked confirm re-reads the
 * agent's own row (GET /api/agents/[id]) first — a fresh row that no
 * longer offers the merge refuses the flagged POST locally (nothing
 * sent, box unchecked, dialog open), a still-available row rides the
 * unchanged flagged wire, and a re-check whose own fetch fails opens
 * into the POST (the route's fail-closed 409 is the backstop). A
 * state-block 409 that reaches the route with the flag set unchecks the
 * box so the retry converges; the coded race 409 keeps it (retry the
 * same flagged request); the unchecked path never re-fetches. The #470
 * parent refresh: a refused merge confirm (local refusal or state-block
 * 409) fires `onRefresh` exactly once so the parent's stale row — and
 * any checkbox it no longer offers — re-renders fresh; the success and
 * race-409 paths never fire it.
 */

function baseAgent(): PublicAgent {
  return {
    id: "a1",
    name: "Weather Pro",
    description: "Forecasts by city",
    orgId: "o1",
    authMode: "jwt",
    hasJwtSecret: true,
    jwtSecretStatus: "set",
    origin: "builder",
    sourceTemplateId: "tpl-1",
    authorUserId: "user-1",
    builderUpdateAvailable: true,
  };
}

/** A preview whose only fact is the instructions flag — everything else
 *  (the copy's own config, rendered nowhere) comes from `requirements`. */
function sealedPreviewAgent(): PublicAgent {
  return {
    ...baseAgent(),
    builderUpdatePreview: {
      instructionsUpdated: true,
      toolsAdded: [],
      toolsRemoved: [],
      knowledgeContractChanged: false,
      knowledgeMergeAvailable: false,
      newCredentialNeeds: [],
    },
    // The installer's own snapshot — config content the dialog must
    // never render (it renders the preview only).
    requirements: {
      model: {
        provider: "openai",
        id: "gpt-4o-mini",
        platformTier: true,
        requiresKey: true,
        depKey: "openai_api_key",
        name: "OpenAIChat",
      },
      tools: [
        {
          name: "tavily_search",
          requiresKey: "tavily_api_key",
          provider: "tavily",
          platformFallback: false,
        },
      ],
      connectors: [{ id: "conn-1", name: "Search" }],
    },
  };
}

describe("BuilderUpdateDialog — structural facts (#435)", () => {
  afterEach(cleanup);

  it("renders the preview's structural facts", () => {
    render(
      <BuilderUpdateDialog
        agent={{
          ...baseAgent(),
          builderUpdatePreview: {
            instructionsUpdated: true,
            modelFrom: "gpt-4o-mini",
            modelTo: "gpt-5",
            toolsAdded: ["slate_search"],
            toolsRemoved: ["web_fetch"],
            knowledgeContractChanged: true,
            knowledgeMergeAvailable: true,
            newCredentialNeeds: [],
          },
        }}
        onClose={() => {}}
        onSynced={() => {}}
        onUnauthorized={() => {}}
      />,
    );
    expect(screen.getByText("The author updated this agent")).toBeTruthy();
    expect(screen.getByText("Instructions updated")).toBeTruthy();
    expect(screen.getByText("Model updated: gpt-4o-mini → gpt-5")).toBeTruthy();
    expect(screen.getByText("Adds tools: slate_search")).toBeTruthy();
    expect(screen.getByText("Removes tools: web_fetch")).toBeTruthy();
    expect(
      screen.getByText(
        "The author's agent uses a different knowledge setup — your copy keeps its own knowledge base and embedder.",
      ),
    ).toBeTruthy();
    // The trust line, verbatim.
    expect(
      screen.getByText("Your conversations and knowledge base stay yours."),
    ).toBeTruthy();
  });

  it("renders only what the preview carries — no facts, no lines", () => {
    render(
      <BuilderUpdateDialog
        agent={sealedPreviewAgent()}
        onClose={() => {}}
        onSynced={() => {}}
        onUnauthorized={() => {}}
      />,
    );
    expect(screen.getByText("Instructions updated")).toBeTruthy();
    expect(screen.queryByText(/Model updated:/)).toBeNull();
    expect(screen.queryByText(/Adds tools:/)).toBeNull();
    expect(screen.queryByText(/Removes tools:/)).toBeNull();
    expect(screen.queryByText(/knowledge setup/)).toBeNull();
  });

  it("THE SEAL: no instruction or config content renders anywhere", () => {
    const { container } = render(
      <BuilderUpdateDialog
        agent={sealedPreviewAgent()}
        onClose={() => {}}
        onSynced={() => {}}
        onUnauthorized={() => {}}
      />,
    );
    const text = container.textContent ?? "";
    // No config content from the copy's own snapshot (the sealed
    // recipe): the dialog renders the preview only, never
    // `agent.requirements` — tool names, model ids and dep keys all stay
    // out.
    expect(text).not.toContain("tavily_search");
    expect(text).not.toContain("gpt-4o-mini");
    expect(text).not.toContain("openai_api_key");
    expect(text).not.toContain("Search connector");
    // And no instruction text: the only instruction fact the dialog can
    // render is the boolean flag, as exactly "Instructions updated".
    const instructionNodes = screen.queryAllByText(/instructions/i);
    expect(instructionNodes).toHaveLength(1);
    expect(instructionNodes[0].textContent).toBe("Instructions updated");
  });
});

describe("BuilderUpdateDialog — credential needs (#435)", () => {
  afterEach(cleanup);

  it("renders the new tools' credential demands with a Manage API keys & tokens link", () => {
    render(
      <BuilderUpdateDialog
        agent={{
          ...baseAgent(),
          builderUpdatePreview: {
            instructionsUpdated: false,
            toolsAdded: [],
            toolsRemoved: [],
            knowledgeContractChanged: false,
            knowledgeMergeAvailable: false,
            newCredentialNeeds: [
              {
                tool: "slate_search",
                providerLabel: "Slate",
                credentials: [{ depKey: "slate_api_key", label: "API key" }],
              },
            ],
          },
        }}
        onClose={() => {}}
        onSynced={() => {}}
        onUnauthorized={() => {}}
      />,
    );
    expect(
      screen.getByText(
        (t) => t.startsWith("Adds slate_search, which needs a Slate key"),
      ),
    ).toBeTruthy();
    const link = screen.getByRole("link", { name: "Manage API keys & tokens" });
    expect(link.getAttribute("href")).toBe("/app/credentials");
  });

  it("a keyless new tool brings no credential line", () => {
    render(
      <BuilderUpdateDialog
        agent={{
          ...baseAgent(),
          builderUpdatePreview: {
            instructionsUpdated: false,
            toolsAdded: ["web_fetch"],
            toolsRemoved: [],
            knowledgeContractChanged: false,
            knowledgeMergeAvailable: false,
            newCredentialNeeds: [],
          },
        }}
        onClose={() => {}}
        onSynced={() => {}}
        onUnauthorized={() => {}}
      />,
    );
    expect(screen.getByText("Adds tools: web_fetch")).toBeTruthy();
    expect(screen.queryByText(/needs a/)).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
  });
});

describe("BuilderUpdateDialog — the author-documents merge checkbox (#436)", () => {
  afterEach(cleanup);

  const mergePreviewAgent = (
    mergeAvailable: boolean,
  ): PublicAgent => ({
    ...baseAgent(),
    builderUpdatePreview: {
      instructionsUpdated: false,
      toolsAdded: [],
      toolsRemoved: [],
      knowledgeContractChanged: false,
      knowledgeMergeAvailable: mergeAvailable,
      newCredentialNeeds: [],
    },
  });

  it("shows the checkbox only when both sides carry knowledge contracts", () => {
    const { unmount } = render(
      <BuilderUpdateDialog
        agent={mergePreviewAgent(true)}
        onClose={() => {}}
        onSynced={() => {}}
        onUnauthorized={() => {}}
      />,
    );
    expect(screen.getByRole("checkbox")).toBeTruthy();
    unmount();
    // False — or the field absent (a legacy/edge preview) — shows none.
    render(
      <BuilderUpdateDialog
        agent={mergePreviewAgent(false)}
        onClose={() => {}}
        onSynced={() => {}}
        onUnauthorized={() => {}}
      />,
    );
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("the checkbox is UNCHECKED by default and carries the exact label", () => {
    render(
      <BuilderUpdateDialog
        agent={mergePreviewAgent(true)}
        onClose={() => {}}
        onSynced={() => {}}
        onUnauthorized={() => {}}
      />,
    );
    const box = screen.getByRole("checkbox") as HTMLInputElement;
    expect(box.checked).toBe(false);
    // The issue's exact label, verbatim.
    expect(
      screen.getByText(
        "Also add the author's new knowledge-base documents (adds only — never removes yours.)",
      ),
    ).toBeTruthy();
  });

  it("the facts list does not change with the merge — the checkbox is an action, not a preview fact", () => {
    render(
      <BuilderUpdateDialog
        agent={mergePreviewAgent(true)}
        onClose={() => {}}
        onSynced={() => {}}
        onUnauthorized={() => {}}
      />,
    );
    // No knowledge line renders (the contracts match here), and no
    // merge status text — only the checkbox's own label.
    expect(screen.queryByText(/knowledge setup/)).toBeNull();
    expect(
      screen.getByText("Your conversations and knowledge base stay yours."),
    ).toBeTruthy();
  });
});

describe("BuilderUpdateDialog — merge flag wire (#436)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const mergeAgent = (): PublicAgent => ({
    ...baseAgent(),
    builderUpdatePreview: {
      instructionsUpdated: false,
      toolsAdded: [],
      toolsRemoved: [],
      knowledgeContractChanged: false,
      knowledgeMergeAvailable: true,
      newCredentialNeeds: [],
    },
  });

  function stubSync(
    res: { ok: boolean; status: number; body: unknown },
  ): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn(async () => ({
      ok: res.ok,
      status: res.status,
      json: async () => res.body,
    }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  /** #463 — the re-check's row fixture: the fresh GET /api/agents/[id]
   *  body — the dialog's agent's own row, its preview reporting the
   *  merge as available or not. */
  const freshRow = (mergeAvailable: boolean): unknown => ({
    ...baseAgent(),
    builderUpdatePreview: {
      instructionsUpdated: false,
      toolsAdded: [],
      toolsRemoved: [],
      knowledgeContractChanged: false,
      knowledgeMergeAvailable: mergeAvailable,
      newCredentialNeeds: [],
    },
  });

  /** #463 — route-aware fetch stub: the flagged path now fetches the
   *  agent's own row BEFORE the sync, so the mock answers each leg —
   *  the GET /api/agents/a1 re-check with `row`, everything else (the
   *  sync POST) with `res`. Follows builder-form.test.tsx's stubEditFetch. */
  function stubListingAndSync(
    row: { ok: boolean; status: number; body: unknown },
    res: { ok: boolean; status: number; body: unknown },
  ): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        const method = init?.method ?? "GET";
        if (url === "/api/agents/a1" && method === "GET") {
          return {
            ok: row.ok,
            status: row.status,
            json: async () => row.body,
          };
        }
        return { ok: res.ok, status: res.status, json: async () => res.body };
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("checked → the confirm re-checks the listing first, then POSTs the flag unchanged (#463)", async () => {
    const onRefresh = vi.fn();
    const fetchMock = stubListingAndSync(
      { ok: true, status: 200, body: freshRow(true) },
      { ok: true, status: 200, body: { updated: true, agent: {} } },
    );
    render(
      <BuilderUpdateDialog
        agent={mergeAgent()}
        onClose={() => {}}
        onSynced={() => {}}
        onRefresh={onRefresh}
        onUnauthorized={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Update now" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    // Two legs, in order: the per-agent re-check, then the flagged sync
    // POST — the re-check adds no wire drift (body + JSON header pinned).
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("/api/agents/a1");
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe("/api/agents/builder/a1/sync");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe(
      "application/json",
    );
    expect(JSON.parse(init.body as string)).toEqual({ mergeDocuments: true });
    // The flagged SUCCESS path never refreshes the parent — onSynced
    // owns that (a narrow "refresh on flagged success only" mutant
    // would surface here).
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it("unchecked → the POST stays body-less — #434's wire shape, absent not false", async () => {
    const fetchMock = stubSync({
      ok: true,
      status: 200,
      body: { updated: true, agent: {} },
    });
    render(
      <BuilderUpdateDialog
        agent={mergeAgent()}
        onClose={() => {}}
        onSynced={() => {}}
        onUnauthorized={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Update now" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.body).toBeUndefined();
    expect(init.headers).toBeUndefined();
    // #463: the confirm-time re-check is the FLAGGED path's alone — an
    // unchecked confirm never re-fetches the row (#434's single-POST
    // shape, one fetch total, addressed at the sync route).
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      "/api/agents/builder/a1/sync",
    );
  });

  it("the embedder-mismatch refusal 409 surfaces the route's copy verbatim with the button re-enabled", async () => {
    stubListingAndSync(
      { ok: true, status: 200, body: freshRow(true) },
      {
        ok: false,
        status: 409,
        body: {
          error: "The author switched embedding models — your copy keeps its own.",
        },
      },
    );
    render(
      <BuilderUpdateDialog
        agent={mergeAgent()}
        onClose={() => {}}
        onSynced={() => {}}
        onUnauthorized={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Update now" }));
    await waitFor(() =>
      expect(
        screen.getByText(
          "The author switched embedding models — your copy keeps its own.",
        ),
      ).toBeTruthy(),
    );
    expect(
      (screen.getByRole("button", { name: "Update now" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  it("a fresh row that no longer offers the merge refuses the flagged POST locally — nothing sent, box unchecked, dialog open (#463)", async () => {
    const onClose = vi.fn();
    const onSynced = vi.fn();
    const onRefresh = vi.fn();
    const fetchMock = stubListingAndSync(
      { ok: true, status: 200, body: freshRow(false) },
      { ok: true, status: 200, body: { updated: true, agent: {} } },
    );
    render(
      <BuilderUpdateDialog
        agent={mergeAgent()}
        onClose={onClose}
        onSynced={onSynced}
        onRefresh={onRefresh}
        onUnauthorized={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Update now" }));
    await waitFor(() =>
      expect(
        screen.getByText(
          "The author's documents can no longer be merged into this update — nothing was changed. Confirm again to sync without them.",
        ),
      ).toBeTruthy(),
    );
    // The sync POST never fired — the flagged request went nowhere
    // (the re-check's row GET was the only call).
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("/api/agents/a1");
    // The box is unchecked for the retry, the dialog stays open, and
    // nothing synced.
    expect(
      (screen.getByRole("checkbox") as HTMLInputElement).checked,
    ).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(onSynced).not.toHaveBeenCalled();
    // #470 — the parent is asked to refresh its stale rows exactly once
    // (fire-and-forget), so the dead checkbox clears on the re-render.
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("a re-check that itself fails opens into the flagged POST — the route's fail-closed 409 remains the backstop (#463)", async () => {
    const refusal =
      "The author's documents couldn't be added — it couldn't be verified that both knowledge bases use the same embedding model. Nothing was changed.";
    const fetchMock = stubListingAndSync(
      { ok: false, status: 500, body: { error: "listing exploded" } },
      { ok: false, status: 409, body: { error: refusal } },
    );
    render(
      <BuilderUpdateDialog
        agent={mergeAgent()}
        onClose={() => {}}
        onSynced={() => {}}
        onUnauthorized={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Update now" }));
    await waitFor(() => expect(screen.getByText(refusal)).toBeTruthy());
    // Both legs ran: the failed listing re-check did not block the
    // confirmed sync (fail-open by design), which rode the flag
    // unchanged into the route's refusal.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const post = fetchMock.mock.calls.find(
      (c) => (c[1]?.method ?? "GET") === "POST",
    );
    expect(JSON.parse(String(post?.[1]?.body ?? "null"))).toEqual({
      mergeDocuments: true,
    });
  });

  it("a state-block 409 reached with the flag set unchecks the box so the retry converges (#463)", async () => {
    const refusal =
      "The author's documents couldn't be added — it couldn't be verified that both knowledge bases use the same embedding model. Nothing was changed.";
    const onRefresh = vi.fn();
    stubListingAndSync(
      { ok: true, status: 200, body: freshRow(true) },
      { ok: false, status: 409, body: { error: refusal } },
    );
    render(
      <BuilderUpdateDialog
        agent={mergeAgent()}
        onClose={() => {}}
        onSynced={() => {}}
        onRefresh={onRefresh}
        onUnauthorized={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Update now" }));
    await waitFor(() => expect(screen.getByText(refusal)).toBeTruthy());
    // The route's copy surfaced verbatim AND the box is unchecked — the
    // retry is one confirm away from syncing WITHOUT the merge instead
    // of re-failing identically, with the button re-enabled.
    expect(
      (screen.getByRole("checkbox") as HTMLInputElement).checked,
    ).toBe(false);
    expect(
      (screen.getByRole("button", { name: "Update now" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
    // #470 — the parent refreshes its stale rows here too, exactly once.
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("a coded race 409 keeps the box checked — that copy's contract is retrying the same flagged request (#463)", async () => {
    const onRefresh = vi.fn();
    stubListingAndSync(
      { ok: true, status: 200, body: freshRow(true) },
      {
        ok: false,
        status: 409,
        body: { error: "raced", code: "AGENT_SYNC_CONFLICT" },
      },
    );
    render(
      <BuilderUpdateDialog
        agent={mergeAgent()}
        onClose={() => {}}
        onSynced={() => {}}
        onRefresh={onRefresh}
        onUnauthorized={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Update now" }));
    await waitFor(() =>
      expect(
        screen.getByText(
          "The author's agent changed since you opened this — review and try again.",
        ),
      ).toBeTruthy(),
    );
    // The kept arm of the 409 discrimination: the race copy asks the
    // user to retry the SAME request, so the box STAYS checked — only
    // state-block 409s (no conflict code) uncheck. A regression that
    // unchecks on every 409 would silently drop the merge the user
    // asked for on the retry.
    expect(
      (screen.getByRole("checkbox") as HTMLInputElement).checked,
    ).toBe(true);
    // #470 — no parent refresh: the race copy's contract is retrying the
    // SAME flagged request, so the box stays checked and the row behind
    // the dialog still matches the checkbox's offer.
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it("a re-render with the parent's FRESH row drops a no-longer-offered checkbox (#470)", () => {
    // The parent-side half of #470: the /agents page resolves the open
    // dialog's row against its refetched list and re-renders this
    // component with the FRESH agent (the same JSX, a new `agent` prop
    // — the page's own derivation is pinned in app/agents/page.test.tsx
    // through the dialog spy). This pins the consuming side: the swap
    // must not crash, must drop the checkbox the fresh row no longer
    // offers, and must keep the dialog's remaining affordances intact.
    const { rerender } = render(
      <BuilderUpdateDialog
        agent={mergeAgent()}
        onClose={() => {}}
        onSynced={() => {}}
        onUnauthorized={() => {}}
      />,
    );
    expect(screen.getByRole("checkbox")).toBeTruthy();
    rerender(
      <BuilderUpdateDialog
        agent={{
          ...mergeAgent(),
          builderUpdatePreview: {
            instructionsUpdated: false,
            toolsAdded: [],
            toolsRemoved: [],
            knowledgeContractChanged: false,
            knowledgeMergeAvailable: false,
            newCredentialNeeds: [],
          },
        }}
        onClose={() => {}}
        onSynced={() => {}}
        onUnauthorized={() => {}}
      />,
    );
    // The dead checkbox is gone, the dialog is still open for business.
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByRole("button", { name: "Update now" })).toBeTruthy();
  });
});

describe("BuilderUpdateDialog — confirm wiring (#435)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function stubSync(
    res: { ok: boolean; status: number; body: unknown },
  ): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn(async () => ({
      ok: res.ok,
      status: res.status,
      json: async () => res.body,
    }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("confirms into the sync route and closes with the success toast hook", async () => {
    const fetchMock = stubSync({
      ok: true,
      status: 200,
      body: { updated: true, agent: {} },
    });
    const onClose = vi.fn();
    const onSynced = vi.fn();
    const onRefresh = vi.fn();
    render(
      <BuilderUpdateDialog
        agent={baseAgent()}
        onClose={onClose}
        onSynced={onSynced}
        onRefresh={onRefresh}
        onUnauthorized={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Update now" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/agents/builder/a1/sync");
    expect(init.method).toBe("POST");
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onSynced).toHaveBeenCalledTimes(1);
    expect(onClose.mock.calls.length).toBeGreaterThanOrEqual(1);
    // #470 — the success path does NOT ask for a parent refresh: the
    // parent already refetches (and toasts) through onSynced.
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it("the mid-air conflict 409 (coded) surfaces the race copy and re-enables the button", async () => {
    stubSync({
      ok: false,
      status: 409,
      body: {
        error: "This agent was just updated by someone else — reload and try again.",
        code: "AGENT_SYNC_CONFLICT",
      },
    });
    const onClose = vi.fn();
    render(
      <BuilderUpdateDialog
        agent={baseAgent()}
        onClose={onClose}
        onSynced={() => {}}
        onUnauthorized={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Update now" }));
    await waitFor(() =>
      expect(
        screen.getByText(
          "The author's agent changed since you opened this — review and try again.",
        ),
      ).toBeTruthy(),
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(
      (screen.getByRole("button", { name: "Update now" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  it("a state-block 409 without the conflict code surfaces the route's own copy verbatim (the model-gone pin)", async () => {
    stubSync({
      ok: false,
      status: 409,
      body: {
        error:
          "The author's latest version uses a model that's no longer available — ask the author to update the listing.",
      },
    });
    const onClose = vi.fn();
    render(
      <BuilderUpdateDialog
        agent={baseAgent()}
        onClose={onClose}
        onSynced={() => {}}
        onUnauthorized={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Update now" }));
    await waitFor(() =>
      expect(
        screen.getByText(
          "The author's latest version uses a model that's no longer available — ask the author to update the listing.",
        ),
      ).toBeTruthy(),
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(
      (screen.getByRole("button", { name: "Update now" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  it("other errors surface the route's copy in-dialog with the button re-enabled", async () => {
    stubSync({
      ok: false,
      status: 429,
      body: { error: "You're doing that too much — try again shortly." },
    });
    render(
      <BuilderUpdateDialog
        agent={baseAgent()}
        onClose={() => {}}
        onSynced={() => {}}
        onUnauthorized={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Update now" }));
    await waitFor(() =>
      expect(
        screen.getByText("You're doing that too much — try again shortly."),
      ).toBeTruthy(),
    );
    expect(
      (screen.getByRole("button", { name: "Update now" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });
});

describe("BuilderUpdateDialog — dialog focus management (#503)", () => {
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

  it("opens with focus on Cancel — the safe action (Enter can't start the sync by accident)", () => {
    render(
      <BuilderUpdateDialog
        agent={baseAgent()}
        onClose={() => {}}
        onSynced={() => {}}
        onUnauthorized={() => {}}
      />,
    );
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Cancel" }),
    );
  });

  it("Tab cycles within the dialog and never reaches a background control", () => {
    const background = mountBackground();
    render(
      <BuilderUpdateDialog
        agent={baseAgent()}
        onClose={() => {}}
        onSynced={() => {}}
        onUnauthorized={() => {}}
      />,
    );
    const cancel = screen.getByRole("button", { name: "Cancel" });
    const update = screen.getByRole("button", { name: "Update now" });
    // Forward from the last (Update now) wraps to the first (Cancel);
    // Shift+Tab from the first wraps to the last. The background page is
    // unreachable either way.
    fireEvent.keyDown(update, { key: "Tab" });
    expect(document.activeElement).toBe(cancel);
    fireEvent.keyDown(cancel, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(update);
    expect(document.activeElement).not.toBe(background);
  });

  it("closing returns focus to the row control that opened the dialog", () => {
    const trigger = document.createElement("button");
    trigger.type = "button";
    document.body.appendChild(trigger);
    trigger.focus();
    const view = render(
      <BuilderUpdateDialog
        agent={baseAgent()}
        onClose={() => {}}
        onSynced={() => {}}
        onUnauthorized={() => {}}
      />,
    );
    expect(document.activeElement).not.toBe(trigger);
    view.unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it("backdrop dismissal stays intact: the overlay closes, a click on the panel never does", () => {
    const onClose = vi.fn();
    const view = render(
      <BuilderUpdateDialog
        agent={baseAgent()}
        onClose={onClose}
        onSynced={() => {}}
        onUnauthorized={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("dialog"));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(view.container.firstElementChild as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Escape dismisses the dialog (#527) — the same close the backdrop performs", () => {
    const onClose = vi.fn();
    render(
      <BuilderUpdateDialog
        agent={baseAgent()}
        onClose={onClose}
        onSynced={() => {}}
        onUnauthorized={() => {}}
      />,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    // #527 flipped this suite's deliberate no-op pin: Escape now
    // dismisses the dialog exactly like the backdrop click (same
    // onClose).
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Escape while the sync POST is in flight is inert — the dismissals lock with the buttons", async () => {
    // The sync POST never resolves, so `submitting` — the flag the
    // overlay's onClick and the Escape listener both gate on — stays
    // true for the whole assertion.
    vi.stubGlobal("fetch", vi.fn(() => new Promise<never>(() => {})));
    const onClose = vi.fn();
    const view = render(
      <BuilderUpdateDialog
        agent={baseAgent()}
        onClose={onClose}
        onSynced={() => {}}
        onUnauthorized={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Update now" }));
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Updating…" }) as HTMLButtonElement)
          .disabled,
      ).toBe(true),
    );
    fireEvent.click(view.container.firstElementChild as HTMLElement);
    fireEvent.keyDown(window, { key: "Escape" });
    // Mirrors the overlay's busy suppression: neither dismissal lands
    // while the round-trip is in flight.
    expect(onClose).not.toHaveBeenCalled();
  });
});
