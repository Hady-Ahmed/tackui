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

  it("renders the new tools' credential demands with a Manage keys link", () => {
    render(
      <BuilderUpdateDialog
        agent={{
          ...baseAgent(),
          builderUpdatePreview: {
            instructionsUpdated: false,
            toolsAdded: [],
            toolsRemoved: [],
            knowledgeContractChanged: false,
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
    const link = screen.getByRole("link", { name: "Manage keys" });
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
    render(
      <BuilderUpdateDialog
        agent={baseAgent()}
        onClose={onClose}
        onSynced={onSynced}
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
