// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { BuilderForm } from "./builder-form";
import type {
  BuilderToolOption,
  CredentialCatalog,
  CredentialsState,
  KnowledgeCapability,
  KnowledgeDocRow,
  PlatformModel,
} from "./builder-config";
import type { PublicAgent } from "@/lib/agents/agents.config";
import type { PublicBuilderListing } from "@/lib/catalog/template-store";
import { buildAgentDeleteConfirmMessage } from "@/lib/catalog/delete-confirm";

/**
 * Component-level wiring of the key-aware defaulting effect
 * (builder-form.tsx "The key-aware default (create mode)"). The pure
 * `pickDefaultModel` cases live in builder-config.test.ts — this file
 * exercises what a pure-function call cannot: the effect's actual keying
 * on the (mode, models, credentials) props across rerenders, the
 * `prev.model ? prev` guard that protects user selections, and the
 * edit-mode skip.
 *
 * The component's data hooks (session/auth config/can-manage/billing) are
 * mocked at the module boundary — the effect under test depends only on
 * the (mode, models, credentials) props, and solo mode (`authDisabled`)
 * renders the full form without a session. next/link and the upgrade
 * dialog are stubbed so no Next runtime or billing client is needed.
 *
 * This file doubles as the repo's component-test template: jsdom via the
 * per-file `@vitest-environment` directive (node suites stay untouched),
 * RTL cleanup in afterEach (vitest's `globals: false` disables RTL's
 * auto-cleanup), and module-boundary mocks for the page-data hooks.
 */

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock("@/components/upgrade-dialog", () => ({
  UpgradeDialog: () => null,
}));

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: { useSession: () => ({ data: null, isPending: false }) },
}));

vi.mock("@/lib/auth/use-auth-config", () => ({
  useAuthConfig: () => ({
    config: {
      emailAndPassword: false,
      social: [],
      oidc: false,
      authDisabled: true,
      emailVerification: false,
      user: { id: "user-1", name: "Solo admin", role: "admin" },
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

/**
 * The inline key form scrolls itself into view when it opens (#629);
 * jsdom has no layout implementation. A fresh mock per test; the KeyForm
 * tests assert on it (and every other test that opens the form needs the
 * stub to avoid a TypeError).
 */
const originalScrollIntoView = Element.prototype.scrollIntoView;
const scrollIntoViewMock = vi.fn();
beforeEach(() => {
  scrollIntoViewMock.mockClear();
  Element.prototype.scrollIntoView = scrollIntoViewMock;
});
afterEach(() => {
  Element.prototype.scrollIntoView = originalScrollIntoView;
});

const MODELS: PlatformModel[] = [
  { provider: "openai", id: "gpt-4o-mini", platformTier: false, requiresKey: true, depKey: "openai_api_key" },
  { provider: "anthropic", id: "claude-3-5-sonnet", platformTier: false, requiresKey: true, depKey: "anthropic_api_key" },
  { provider: "openai", id: "gpt-4o", platformTier: false, requiresKey: true, depKey: "openai_api_key" },
];

const CATALOG: CredentialCatalog = {
  openai: {
    kind: "llm",
    keyName: "openai_api_key",
    label: "OpenAI",
    fields: [{ key: "api_key", label: "Api key" }],
  },
  anthropic: {
    kind: "llm",
    keyName: "anthropic_api_key",
    label: "Anthropic",
    fields: [{ key: "api_key", label: "Api key" }],
  },
};

// A fresh object per call — the parent passes a NEW credentials state
// after refreshCredentials, and the effect must re-run on that identity.
const credentialsWith = (providers: string[]): CredentialsState => ({
  hasKey: Object.fromEntries(providers.map((p) => [p, true])),
  catalog: CATALOG,
});

type BuilderFormProps = Parameters<typeof BuilderForm>[0];

function builderProps(
  overrides: Partial<BuilderFormProps> = {},
): BuilderFormProps {
  return {
    mode: "create",
    models: MODELS,
    modelsError: null,
    tools: null,
    toolsError: null,
    retryCatalogs: async () => {},
    credentials: credentialsWith([]),
    refreshCredentials: async () => {},
    connectors: null,
    connectorsError: null,
    retryConnectors: async () => {},
    onSaved: () => {},
    onCancel: () => {},
    ...overrides,
  };
}

const providerSelect = () =>
  screen.getByLabelText(/^Provider/) as HTMLSelectElement;
const modelSelect = () => screen.getByLabelText(/^Model/) as HTMLSelectElement;

describe("BuilderForm — the key-aware defaulting effect (component wiring)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("no keys connected → the default never applies, the select keeps its placeholder", () => {
    render(<BuilderForm {...builderProps()} />);
    expect(providerSelect().value).toBe("");
    expect(modelSelect().value).toBe("");
  });

  it("credentials arrive after the models → the default applies once both exist", async () => {
    const view = render(<BuilderForm {...builderProps()} />);
    expect(providerSelect().value).toBe("");

    view.rerender(
      <BuilderForm
        {...builderProps({ credentials: credentialsWith(["openai"]) })}
      />,
    );
    await waitFor(() => expect(providerSelect().value).toBe("openai"));
    expect(modelSelect().value).toBe("gpt-4o-mini");
  });

  it("models arrive after the credentials → the default applies once both exist", async () => {
    const view = render(
      <BuilderForm
        {...builderProps({
          models: null,
          credentials: credentialsWith(["openai"]),
        })}
      />,
    );
    expect(providerSelect().value).toBe("");

    view.rerender(
      <BuilderForm
        {...builderProps({
          models: MODELS,
          credentials: credentialsWith(["openai"]),
        })}
      />,
    );
    await waitFor(() => expect(providerSelect().value).toBe("openai"));
    expect(modelSelect().value).toBe("gpt-4o-mini");
  });

  it("a user-selected model survives a credentials re-run (prev.model guard)", async () => {
    const view = render(
      <BuilderForm
        {...builderProps({ credentials: credentialsWith(["openai"]) })}
      />,
    );
    await waitFor(() => expect(providerSelect().value).toBe("openai"));

    fireEvent.change(providerSelect(), { target: { value: "anthropic" } });
    expect(modelSelect().value).toBe("claude-3-5-sonnet");

    view.rerender(
      <BuilderForm
        {...builderProps({
          credentials: credentialsWith(["openai", "anthropic"]),
        })}
      />,
    );
    expect(providerSelect().value).toBe("anthropic");
    expect(modelSelect().value).toBe("claude-3-5-sonnet");
  });

  it("edit mode: the snapshot prefill wins and the default never overrides it", async () => {
    const agent: PublicAgent = {
      id: "b1",
      name: "Claude agent",
      description: "",
      orgId: "o1",
      authMode: "jwt",
      hasJwtSecret: false,
      jwtSecretStatus: "none",
      origin: "builder",
      authorUserId: "user-1",
      instructions: "Be helpful.",
      requirements: {
        model: {
          provider: "anthropic",
          id: "claude-3-5-sonnet",
          platformTier: false,
          requiresKey: true,
          depKey: "anthropic_api_key",
          name: "Anthropic",
        },
        tools: [],
        connectors: [],
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, status: 200, json: async () => agent })),
    );

    render(
      <BuilderForm
        {...builderProps({
          mode: "edit",
          agentId: "b1",
          credentials: credentialsWith(["openai"]),
        })}
      />,
    );
    await screen.findByLabelText(/^Provider/);
    expect(providerSelect().value).toBe("anthropic");
    expect(modelSelect().value).toBe("claude-3-5-sonnet");
  });

  it("edit mode: no snapshot (stale) → nothing is defaulted, the placeholder stays", async () => {
    const agent: PublicAgent = {
      id: "b2",
      name: "Stale agent",
      description: "",
      orgId: "o1",
      authMode: "jwt",
      hasJwtSecret: false,
      jwtSecretStatus: "none",
      origin: "builder",
      authorUserId: "user-1",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, status: 200, json: async () => agent })),
    );

    const view = render(
      <BuilderForm
        {...builderProps({
          mode: "edit",
          agentId: "b2",
          credentials: credentialsWith(["openai"]),
        })}
      />,
    );
    await screen.findByText(/saved by an older version of the agent builder/);
    expect(providerSelect().value).toBe("");
    expect(modelSelect().value).toBe("");

    // Connecting a key inside the edit form refreshes the page's
    // credentials state (a new object identity re-runs the effect) —
    // edit mode must still never fill the empty model.
    view.rerender(
      <BuilderForm
        {...builderProps({
          mode: "edit",
          agentId: "b2",
          credentials: credentialsWith(["openai", "anthropic"]),
        })}
      />,
    );
    expect(providerSelect().value).toBe("");
    expect(modelSelect().value).toBe("");
  });
});

/* ---------------------------------------------------------------------- */
/* Zero-diff save (#388): an untouched edit form must not PATCH at all —     */
/* the button says "Open in chat" and the click navigates silently. The      */
/* pure-logic pins live in builder-config.test.ts; this covers the wiring    */
/* they can't: prefill → baseline → label → the no-PATCH submit.             */
/* ------------------------------------------------------------------------ */

const SAVE_AGENT: PublicAgent = {
  id: "b5",
  name: "Prompt agent",
  description: "A prompt agent",
  orgId: "o1",
  authMode: "jwt",
  hasJwtSecret: false,
  jwtSecretStatus: "none",
  origin: "builder",
  authorUserId: "user-1",
  instructions: "Be helpful.",
  requirements: {
    model: {
      provider: "openai",
      id: "gpt-4o-mini",
      platformTier: false,
      requiresKey: true,
      depKey: "openai_api_key",
      name: "OpenAIChat",
    },
    tools: [{ name: "web_search", platformFallback: false }],
    connectors: [],
  },
};

describe("BuilderForm — the zero-diff save (edit mode)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  /** Routes the edit-mode GETs and records any save PATCH body. The
   *  knowledge capability answers disabled so the KB section stays
   *  inert; the attachment GET still fires unconditionally in edit
   *  mode, so it is routed explicitly (an unrouted fetch would be a
   *  loud 500 and a hidden attachment error). */
  function stubEditFetch() {
    const patchBodies: unknown[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = init?.method ?? "GET";
      if (url === `/api/agents/${SAVE_AGENT.id}`) {
        return { ok: true, status: 200, json: async () => SAVE_AGENT };
      }
      if (url === `/api/agents/${SAVE_AGENT.id}/knowledge/config`) {
        return { ok: true, status: 200, json: async () => ({ enabled: false }) };
      }
      if (url === `/api/agents/${SAVE_AGENT.id}/knowledge/attachment`) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ kb: null, canCurate: false }),
        };
      }
      if (url === `/api/agents/builder/${SAVE_AGENT.id}` && method === "PATCH") {
        patchBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return { ok: true, status: 200, json: async () => SAVE_AGENT };
      }
      return {
        ok: false,
        status: 500,
        json: async () => ({ error: `unrouted fetch: ${method} ${url}` }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);
    return patchBodies;
  }

  it("zero edits: the button reads 'Open in chat' and the click navigates without any PATCH", async () => {
    // The live repro: an untouched save still PATCHed (a prefilled,
    // unchanged instructions field rode along) and the service
    // published a content-identical config version. The fix elides
    // same-value instructions in the payload, so the zero-diff save is
    // a true no-op: no PATCH, straight to onSaved.
    const onSaved = vi.fn();
    const patchBodies = stubEditFetch();
    render(
      <BuilderForm
        {...builderProps({
          mode: "edit",
          agentId: SAVE_AGENT.id,
          credentials: credentialsWith(["openai"]),
          onSaved,
        })}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Open in chat" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(SAVE_AGENT));
    expect(patchBodies).toEqual([]);
  });

  it("a genuine change: the button flips to 'Save changes' and the PATCH carries only the changed field", async () => {
    const onSaved = vi.fn();
    const patchBodies = stubEditFetch();
    render(
      <BuilderForm
        {...builderProps({
          mode: "edit",
          agentId: SAVE_AGENT.id,
          credentials: credentialsWith(["openai"]),
          onSaved,
        })}
      />,
    );
    await screen.findByRole("button", { name: "Open in chat" });
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "Renamed" } });
    expect(screen.getByRole("button", { name: "Save changes" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(patchBodies).toEqual([{ name: "Renamed" }]);
  });
});

/* ---------------------------------------------------------------------- */
/* The catalog-error banner (the disabled builder) — when the lifted        */
/* models/tools catalogs fail, the form renders a banner whose Retry        */
/* re-runs the page's loaders (the `retryCatalogs` prop). The three sibling */
/* Retry pins (#401/#405/#408) were each copied from this banner's          */
/* `retryingCatalog` flag — the template itself was never pinned; the       */
/* banner's copy cases live in builder-config.test.ts.                      */
/* ------------------------------------------------------------------------ */

describe("BuilderForm — the catalog-error banner (the disabled builder)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("the catalog Retry disables while its re-fetch is in flight — a double-click fires no duplicate retry (#411)", async () => {
    // The attachment/capability/deployment banners' Retry pins (#401/#405/
    // #408) were each copied from THIS banner's `retryingCatalog` flag —
    // the template was the one retry surface never pinned. While the
    // re-fetch is held the button renders disabled reading "Retrying…",
    // a second click during the hold fires nothing, and once it settles
    // the button re-enables — pinned on the failing arm, the only arm
    // that leaves the banner rendered (a landed re-fetch lifts the banner
    // and unmounts it).
    //
    // Unlike the knowledge banners (form-owned fetches stubbed at fetch),
    // this banner is page-owned: `retryCatalogs` is a PROP, the mount's
    // failure arrives as error props, and success/failure land as re-set
    // props — the stub resolves (the page's loaders swallow fetch failures
    // into state), the failing arm keeps the error props set, and the
    // landed re-fetch rerenders with the loaded catalogs.
    const CATALOG_ERROR = "Models catalog returned 503";
    const retryHeld: Array<() => void> = [];
    const retryGates: Array<() => Promise<void>> = [
      // The Retry's re-fetch — held in flight until the test releases it.
      () => new Promise<void>((resolve) => retryHeld.push(resolve)),
    ];
    const retryCatalogs = vi.fn(async () => {
      const gate = retryGates.shift();
      if (gate) await gate();
    });
    // Knowledge quiet: the capability answers disabled (no section banner
    // competing for the "Retry" role) and the agent is unattached.
    stubKnowledgeFetch({
      capability: { enabled: false, provider: "openai", model: "x" },
      attached: () => null,
    });
    const view = render(
      <BuilderForm
        {...editProps({
          models: null,
          modelsError: CATALOG_ERROR,
          retryCatalogs,
        })}
      />,
    );
    await screen.findByText(CATALOG_ERROR);
    const idle = screen.getByRole("button", {
      name: "Retry",
    }) as HTMLButtonElement;
    expect(idle.disabled).toBe(false);
    // Retry — the re-fetch goes in flight: the button flips to the
    // disabled "Retrying…" posture.
    fireEvent.click(idle);
    const retrying = screen.getByRole("button", {
      name: "Retrying…",
    }) as HTMLButtonElement;
    expect(retrying.disabled).toBe(true);
    expect(retryCatalogs).toHaveBeenCalledTimes(1);
    // The double-click: the disabled button fires no second re-fetch.
    fireEvent.click(retrying);
    expect(retryCatalogs).toHaveBeenCalledTimes(1);
    // The held re-fetch settles with the error props still set (the
    // page's loaders re-set them on failure) — the banner stays up and
    // the button re-enables with its label restored.
    await act(async () => {
      retryHeld.splice(0).forEach((release) => release());
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    const reEnabled = screen.getByRole("button", {
      name: "Retry",
    }) as HTMLButtonElement;
    expect(reEnabled.disabled).toBe(false);
    expect(screen.getByText(CATALOG_ERROR)).toBeTruthy();
    // A further Retry's re-fetch LANDS: the flag re-arms (the held button
    // wasn't wedged) and the page's loaders deliver the loaded catalogs —
    // the banner lifts.
    fireEvent.click(reEnabled);
    expect(
      (screen.getByRole("button", { name: "Retrying…" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(retryCatalogs).toHaveBeenCalledTimes(2);
    view.rerender(
      <BuilderForm
        {...editProps({
          models: MODELS,
          tools: [],
          modelsError: null,
          retryCatalogs,
        })}
      />,
    );
    await waitFor(() => expect(screen.queryByText(CATALOG_ERROR)).toBeNull());
  });
});

/* ---------------------------------------------------------------------- */
/* The Tools palette name spans (#483) — at phone widths the toolkit        */
/* header row's count + key badge + chevron squeeze the label, and          */
/* `break-words` stacked it one glyph per line ("Tavily" read vertically).  */
/* jsdom has no layout engine, so this is the established class-level pin   */
/* (the cookie-notice placement pin from #480): both name spans carry       */
/* `truncate` and never `break-words`, and the DOM text stays full —        */
/* truncation is visual-only, so screen readers lose nothing.               */
/* ------------------------------------------------------------------------ */

/** One keyed toolkit as GET /api/tools returns it — enough to render a
 *  toolkit header (the label "Tavily" via prettySlug) and, expanded, its
 *  individual tool rows. */
const TOOLKIT_TOOLS: BuilderToolOption[] = [
  {
    name: "tavily_extract",
    label: "Extract (Tavily)",
    requiresKey: "tavily_api_key",
    platformFallback: true,
    toolkit: "tavily",
    connection: null,
    credentials: [{ depKey: "tavily_api_key", label: "Tavily api key" }],
  },
  {
    name: "tavily_search",
    label: "Web search (Tavily)",
    requiresKey: "tavily_api_key",
    platformFallback: true,
    toolkit: "tavily",
    connection: null,
    credentials: [{ depKey: "tavily_api_key", label: "Tavily api key" }],
  },
];

describe("BuilderForm — the Tools palette name spans (#483, #619)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("toolkit header and tool-row names truncate instead of stacking per-glyph — the full label stays in the DOM", () => {
    render(<BuilderForm {...builderProps({ tools: TOOLKIT_TOOLS })} />);
    // The collapsed toolkit header: the span whose whole text is the
    // toolkit label (the key badge reads the longer "Needs your Tavily
    // key" phrase, so the exact match lands on the name span).
    const header = screen.getByText("Tavily");
    expect(header.className).toContain("truncate");
    expect(header.className).not.toContain("break-words");
    // #619: truncate alone let the key badge squeeze the name to zero at
    // phone widths. The header row now wraps, the name button keeps a
    // minimum width, and the badge is the last child so it drops to its
    // own line instead of crowding the name out.
    const nameButton = header.closest("button") as HTMLButtonElement;
    expect(nameButton.className).toContain("min-w-[7rem]");
    const headerRow = nameButton.parentElement as HTMLElement;
    expect(headerRow.className).toContain("flex-wrap");
    const badge = screen.getByText(/Needs your Tavily key/).parentElement as HTMLElement;
    expect(badge.className).toContain("ml-auto");
    expect(headerRow.lastElementChild).toBe(badge);
    // The individual tool rows render only once the toolkit is expanded.
    fireEvent.click(screen.getByRole("button", { name: "Expand Tavily" }));
    const row = screen.getByText("Web search (Tavily)");
    expect(row.className).toContain("truncate");
    expect(row.className).not.toContain("break-words");
    // The a11y guarantee: truncation is visual-only — the spans' DOM text
    // is the full label and the row checkbox's accessible name rides the
    // unchanged aria-label.
    expect(header.textContent).toBe("Tavily");
    expect(row.textContent).toBe("Web search (Tavily)");
    expect(
      (
        screen.getByRole("checkbox", {
          name: "Web search (Tavily)",
        }) as HTMLInputElement
      ).getAttribute("aria-label"),
    ).toBe("Web search (Tavily)");
  });

  it("renders a connection requirement badge that links to the Connections page", () => {
    const etsyTools: BuilderToolOption[] = [
      {
        name: "create_draft_listing",
        label: "Create draft listing",
        requiresKey: "etsy_keystring",
        platformFallback: false,
        toolkit: "etsy",
        connection: "etsy",
        credentials: [
          { depKey: "etsy_keystring", label: "Etsy keystring" },
          { depKey: "etsy_shared_secret", label: "Etsy shared secret" },
        ],
      },
    ];
    render(<BuilderForm {...builderProps({ tools: etsyTools })} />);

    expect(screen.getByText(/Requires Etsy connection/)).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Connect" }).getAttribute("href"),
    ).toBe("/app/connections");
    expect(screen.queryByText(/Needs your Etsy key/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Expand Etsy" }));
    // No in-palette key form for a connection toolkit — the badge is the
    // whole affordance.
    expect(screen.queryByLabelText(/Etsy keystring/)).toBeNull();
  });

  it("first expand leaves an empty selection empty — the chevron is pure disclosure (#628)", () => {
    render(<BuilderForm {...builderProps({ tools: TOOLKIT_TOOLS })} />);
    const toolkit = screen.getByRole("checkbox", {
      name: "Select all Tavily tools",
    }) as HTMLInputElement;
    expect(toolkit.checked).toBe(false);

    // The explore path: open the toolkit to see what is inside.
    fireEvent.click(screen.getByRole("button", { name: "Expand Tavily" }));

    // Nothing was selected by looking.
    expect(toolkit.checked).toBe(false);
    for (const label of ["Extract (Tavily)", "Web search (Tavily)"]) {
      expect(
        (screen.getByRole("checkbox", { name: label }) as HTMLInputElement)
          .checked,
      ).toBe(false);
    }
  });

  it("first expand via the toolkit name is also selection-free (#628)", () => {
    render(<BuilderForm {...builderProps({ tools: TOOLKIT_TOOLS })} />);
    const toolkit = screen.getByRole("checkbox", {
      name: "Select all Tavily tools",
    }) as HTMLInputElement;

    fireEvent.click(
      (screen.getByText("Tavily").closest("button") as HTMLButtonElement),
    );

    expect(toolkit.checked).toBe(false);
    expect(
      (
        screen.getByRole("checkbox", {
          name: "Web search (Tavily)",
        }) as HTMLInputElement
      ).checked,
    ).toBe(false);
  });

  it("the toolkit checkbox is still the select-all — checking and unchecking cover every tool (#628)", () => {
    render(<BuilderForm {...builderProps({ tools: TOOLKIT_TOOLS })} />);
    fireEvent.click(screen.getByRole("button", { name: "Expand Tavily" }));
    const toolkit = screen.getByRole("checkbox", {
      name: "Select all Tavily tools",
    }) as HTMLInputElement;
    const toolChecks = () =>
      ["Extract (Tavily)", "Web search (Tavily)"].map(
        (label) =>
          screen.getByRole("checkbox", { name: label }) as HTMLInputElement,
      );

    fireEvent.click(toolkit);
    expect(toolkit.checked).toBe(true);
    expect(toolChecks().every((c) => c.checked)).toBe(true);

    fireEvent.click(toolkit);
    expect(toolkit.checked).toBe(false);
    expect(toolChecks().every((c) => !c.checked)).toBe(true);
  });

  it("connector rows give the name and URL their own lines — the name keeps its full text in the DOM", () => {
    const connectorName = "context7-docs-server";
    const connectorUrl = "https://mcp.context7.com/mcp";
    render(
      <BuilderForm
        {...builderProps({
          connectors: [
            {
              id: "c1",
              name: connectorName,
              url: connectorUrl,
              hasToken: true,
              tokenUndecryptable: false,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        })}
      />,
    );
    const name = screen.getByText(connectorName);
    const url = screen.getByText(connectorUrl);
    // The name sits in a flex line beside its token chip and wraps rather
    // than ellipsizing (a truncated slug is exactly the unreadable state
    // #619 fixes); the URL is a block beneath it.
    expect(name.className).toContain("break-all");
    expect(name.textContent).toBe(connectorName);
    expect(name.parentElement?.className).toContain("flex");
    expect(url.className).toContain("block");
    expect(url.className).toContain("truncate");
    expect(url.textContent).toBe(connectorUrl);
    // The catalog size is legible even before anything is selected.
    expect(
      screen.getByText(/1 available — MCP servers the agent can use at run time/),
    ).toBeTruthy();
  });
});

/* ---------------------------------------------------------------------- */
/* Knowledge section (#236 → picker + live view) — capability gating,       */
/* attachment lifecycle, live-view curation, polling, badge. The pure-logic */
/* cases live in builder-config.test.ts; this file covers what a pure       */
/* function can't: the fetch wiring per state, the picker's attach/switch/  */
/* detach calls, the staged create-mode attach, the poll loop's start/stop, */
/* and the confirm gate.                                                    */
/* ------------------------------------------------------------------------ */

const KB_AGENT: PublicAgent = {
  id: "b9",
  name: "Knowledge agent",
  description: "",
  orgId: "o1",
  authMode: "jwt",
  hasJwtSecret: false,
  jwtSecretStatus: "none",
  origin: "builder",
  authorUserId: "user-1",
  instructions: "Use the corpus.",
  requirements: {
    model: {
      provider: "anthropic",
      id: "claude-3-5-sonnet",
      platformTier: false,
      requiresKey: true,
      depKey: "anthropic_api_key",
      name: "Anthropic",
    },
    tools: [],
    connectors: [],
  },
};

const CREATED_AGENT: PublicAgent = {
  ...KB_AGENT,
  id: "new-1",
  name: "New agent",
  instructions: undefined,
};

/** A LIVE listing as the #414 publish-state read answers it — the
 *  delete-confirm warning's trigger (#432). The form renders it into
 *  the composed confirm message; it never fetches a listing itself. */
const liveListing = (): PublicBuilderListing => ({
  id: "tpl-b9",
  slug: "knowledge-agent",
  name: "Knowledge agent",
  tagline: "",
  description: "",
  origin: "builder",
  isActive: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

const KB_ENABLED: KnowledgeCapability = {
  enabled: true,
  provider: "openai",
  model: "text-embedding-3-small",
};

const KB_POLL_MS = 5000; // mirrors KNOWLEDGE_POLL_MS (the section's poll cadence)

const kbRow = (overrides: Partial<KnowledgeDocRow> = {}): KnowledgeDocRow => ({
  id: "row-1",
  name: "Handbook.pdf",
  status: "completed",
  size: 1536,
  createdAt: 1764000000,
  updatedAt: 1764000000,
  ...overrides,
});

const KB_ONE = { id: "kb-1", name: "Docs" };
const KB_TWO = { id: "kb-2", name: "Wiki" };

type KbFetchOptions = {
  capability?: KnowledgeCapability | { error: string; status?: number };
  /** A raw 2xx capability response — bypasses the typed `capability`
   *  dispatch to pin the corrupted-body posture (#295): `jsonThrows`
   *  makes `.json()` reject (an unparseable body, which the loaders
   *  swallow into `{}`), `body` delivers an arbitrary
   *  valid-JSON-but-wrong-shape payload. */
  capabilityRaw?: { jsonThrows?: true; body?: unknown };
  /** The capability GET's canned results consumed per call — a retry
   *  test can fail the re-read and pass the retry (same shape as
   *  attachmentResults). Absent or exhausted entries fall through to
   *  the `capability`/`capabilityRaw` dispatch below. */
  capabilityResults?: Array<{ ok: boolean; status: number; body: unknown }>;
  /** Awaited per capability GET before the canned body returns
   *  (consumed per call, like attachmentGates) — holding one stages
   *  the capability banner's Retry GET in flight. */
  capabilityGates?: Array<() => Promise<void>>;
  /** GET /api/kb — the org KB list (the picker's options). */
  kbs?: () => Array<{ id: string; name: string }>;
  kbListError?: { status: number; body: unknown };
  /** GET …/attachment — the attached KB row (null = unattached). */
  attached?: () => { id: string; name: string } | null;
  /** The attached viewer's curation bit for the live view (default true —
   *  the curator posture every existing test exercises; the read-only
   *  tests pass false explicitly). */
  canCurate?: boolean;
  /** A raw 2xx attachment response — bypasses the typed dispatch to pin
   *  the loader's malformed-body refusal (e.g. a body missing the
   *  `canCurate` bit). */
  attachmentRaw?: { jsonThrows?: true; body?: unknown };
  attachmentError?: { status: number; body: unknown };
  /** The attachment GET's canned results consumed per call — a retry
   *  test can fail the re-read and pass the retry (same shape as
   *  putAttachResults). Absent or exhausted entries fall through to the
   *  `attachmentError`/`attachmentRaw`/`attached` dispatch below. */
  attachmentResults?: Array<{ ok: boolean; status: number; body: unknown }>;
  /** The content GET per KB id — may return a promise the test holds to
   *  stage an in-flight response (the staleness tests). A `{status, body}`
   *  return stages an arbitrary raw response (the stale NON-OK case). */
  list?:
    | ((
        kbId: string,
      ) =>
        | KnowledgeDocRow[]
        | { status: number; body?: unknown }
        | Promise<KnowledgeDocRow[] | { status: number; body?: unknown }>)
  /** Awaited per attachment GET before the canned `{kb: …}` body returns
   *  (consumed per call, like postGates) — holding one stages the switch
   *  window: the re-read is in flight while the picker still shows the
   *  OLD attachment. */
  attachmentGates?: Array<() => Promise<void>>;
  deleteResult?: { ok: boolean; status: number; body: unknown };
  /** The DELETE rejects after `onDelete` fired — the lost response after
   *  the delete reached the server (a network blip). */
  deleteThrows?: boolean;
  onDelete?: () => void;
  /** POST /kb content results consumed per call (a batch walks the array). */
  postResults?: Array<{ ok: boolean; status: number; body: unknown }>;
  /** Awaited per POST before the canned result returns — holding one
   *  stages a mid-batch in-flight upload. */
  postGates?: Array<() => Promise<void>>;
  /** The attachment lifecycle routes' canned results (default 200 {};
   *  PUT results are consumed per call, so a retry test can fail the
   *  first attempt and pass the second). */
  putAttachResults?: Array<{ ok: boolean; status: number; body: unknown }>;
  deleteAttachResult?: { ok: boolean; status: number; body: unknown };
  /** POST /api/agents/builder — the create flow's canned result. */
  createResult?: { ok: boolean; status: number; body: unknown };
  /** DELETE /api/agents/builder/b9 — the edit-panel delete-confirm's
   *  canned result (#501: the dialog's confirmed round-trip; the KB
   *  routes above own the doc-row deletes). */
  agentDeleteResult?: { ok: boolean; status: number; body: unknown };
};

/**
 * A URL-dispatching fetch stub for the knowledge loads: the agent GET,
 * the capability proxies (the per-agent route in edit mode, the
 * deployment-level route in create mode — both end in /knowledge/config),
 * the attachment lifecycle (GET/PUT/DELETE on …/knowledge/attachment),
 * the org KB list (GET /api/kb), the KB-addressed content routes
 * (GET/POST /api/kb/[id]/content, DELETE …/[contentId]), the create
 * flow's POST /api/agents/builder, and the edit-panel delete-confirm's
 * DELETE /api/agents/builder/b9 (#501). Unguarded POSTs 500 loudly — only
 * tests that pass the matching results exercise them.
 */
function stubKnowledgeFetch(options: KbFetchOptions) {
  const contentDeleteCalls: string[] = [];
  const postContentCalls: string[] = [];
  const putAttachCalls: Array<Record<string, unknown>> = [];
  const deleteAttachCalls: number[] = [];
  const createCalls: number[] = [];
  const agentDeleteCalls: string[] = [];
  let attachmentGetCalls = 0;
  let capabilityGetCalls = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const jsonRes = (body: unknown, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });
    if (url.endsWith("/knowledge/config")) {
      const capabilityGate = options.capabilityGates?.shift();
      if (capabilityGate) await capabilityGate();
      const capCall = (capabilityGetCalls += 1);
      const capResult = options.capabilityResults?.[capCall - 1];
      if (capResult) return jsonRes(capResult.body, capResult.status);
      if (options.capabilityRaw) {
        const raw = options.capabilityRaw;
        return {
          ok: true,
          status: 200,
          json: raw.jsonThrows
            ? async () => {
                throw new SyntaxError("Unexpected end of JSON input");
              }
            : async () => raw.body,
        };
      }
      const cap = options.capability ?? KB_ENABLED;
      return "error" in cap
        ? jsonRes({ error: cap.error }, cap.status ?? 502)
        : jsonRes(cap);
    }
    if (url.endsWith("/knowledge/attachment")) {
      if (method === "GET") {
        const attachmentGate = options.attachmentGates?.shift();
        if (attachmentGate) await attachmentGate();
        const getCall = (attachmentGetCalls += 1);
        const result = options.attachmentResults?.[getCall - 1];
        if (result) return jsonRes(result.body, result.status);
        if (options.attachmentError) {
          return jsonRes(options.attachmentError.body, options.attachmentError.status);
        }
        if (options.attachmentRaw) {
          const raw = options.attachmentRaw;
          return {
            ok: true,
            status: 200,
            json: raw.jsonThrows
              ? async () => {
                  throw new SyntaxError("Unexpected end of JSON input");
                }
              : async () => raw.body,
          };
        }
        return jsonRes({ kb: options.attached?.() ?? null, canCurate: options.canCurate ?? true });
      }
      if (method === "PUT") {
        putAttachCalls.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        const result =
          options.putAttachResults?.[putAttachCalls.length - 1] ?? {
            ok: true,
            status: 200,
            body: {},
          };
        return jsonRes(result.body, result.status);
      }
      if (method === "DELETE") {
        deleteAttachCalls.push(deleteAttachCalls.length);
        const result = options.deleteAttachResult ?? { ok: true, status: 200, body: {} };
        return jsonRes(result.body, result.status);
      }
    }
    if (url === "/api/kb") {
      if (options.kbListError) {
        return jsonRes(options.kbListError.body, options.kbListError.status);
      }
      return jsonRes(options.kbs?.() ?? []);
    }
    if (url.includes("/content/") && method === "DELETE") {
      contentDeleteCalls.push(url);
      options.onDelete?.();
      if (options.deleteThrows) throw new TypeError("network blip after the delete reached the server");
      const result = options.deleteResult ?? { ok: true, status: 200, body: { ok: true } };
      return jsonRes(result.body, result.status);
    }
    const listRoute = url.match(/^\/api\/kb\/([^/]+)\/content$/);
    if (listRoute && method === "GET") {
      const out = await (options.list?.(decodeURIComponent(listRoute[1]!)) ?? []);
      if (Array.isArray(out)) return jsonRes(out);
      // A {status, body} return stages the raw response verbatim — the
      // stale NON-OK resolution the generation guard must swallow.
      return jsonRes(out.body ?? {}, out.status);
    }
    if (url.endsWith("/content") && method === "POST") {
      postContentCalls.push(url);
      const gate = options.postGates?.shift();
      if (gate) await gate();
      const result = options.postResults?.[postContentCalls.length - 1];
      if (result) return jsonRes(result.body, result.status);
      return jsonRes({ error: "unexpected POST in this test" }, 500);
    }
    if (url === "/api/agents/builder" && method === "POST") {
      createCalls.push(createCalls.length);
      const result = options.createResult ?? {
        ok: true,
        status: 201,
        body: CREATED_AGENT,
      };
      return jsonRes(result.body, result.status);
    }
    if (url === `/api/agents/builder/${KB_AGENT.id}` && method === "DELETE") {
      // The edit-panel delete's confirmed round-trip (#501) — the
      // dialog's confirmDelete; the /content route above owns the
      // doc-row deletes.
      agentDeleteCalls.push(url);
      const result = options.agentDeleteResult ?? { ok: true, status: 200, body: {} };
      return jsonRes(result.body, result.status);
    }
    if (url === "/api/agents/b9") {
      return jsonRes(KB_AGENT);
    }
    return jsonRes({ error: `unrouted fetch: ${method} ${url}` }, 500);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, contentDeleteCalls, postContentCalls, putAttachCalls, deleteAttachCalls, createCalls, agentDeleteCalls };
}

function editProps(overrides: Partial<BuilderFormProps> = {}): BuilderFormProps {
  return builderProps({
    mode: "edit",
    agentId: "b9",
    credentials: credentialsWith([]),
    ...overrides,
  });
}

const pickerSelect = () =>
  screen.getByLabelText("Knowledge base") as HTMLSelectElement;

/**
 * The picker is disabled while the KB list is in flight (and renders with
 * only the "No knowledge base" option) — a `fireEvent.change` to a KB id
 * before its option exists coerces to "" (no matching option), so every
 * selecting test waits for the ENABLED select first. Deterministic, not
 * sleep-based: enabled ⇔ the list fetch settled (an error keeps it enabled
 * with the none option alone, which the selecting tests never stub).
 */
async function waitForPickerReady() {
  await waitFor(() => expect(pickerSelect().disabled).toBe(false));
}

/**
 * Create-mode submits are gated on name/description/instructions/model
 * (validateBuilderForm) — fill the minimum before clicking Create agent.
 */
function fillRequiredCreateFields() {
  fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "New agent" } });
  fireEvent.change(screen.getByLabelText(/^Description/), { target: { value: "desc" } });
  fireEvent.change(screen.getByLabelText(/^Instructions/), { target: { value: "Do things." } });
  fireEvent.change(providerSelect(), { target: { value: "anthropic" } });
  fireEvent.change(modelSelect(), { target: { value: "claude-3-5-sonnet" } });
}

describe("BuilderForm — the Knowledge section", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /* --- Create mode: the picker (staged) -------------------------------- */

  it("create mode: the picker renders before saving — select, link-out, and no live view", async () => {
    // The picker supersedes the inert preview (#259): a REAL pre-save
    // affordance — attach an existing org KB now. Curation (upload rows,
    // doc list) does NOT render: the KB-addressed routes curate on the KB
    // page; the edit view takes over after the save.
    stubKnowledgeFetch({ kbs: () => [KB_ONE, KB_TWO] });
    render(<BuilderForm {...builderProps({ mode: "create", agentId: undefined })} />);
    // The section appears once the deployment capability answers (nothing
    // renders while the signal is in flight).
    await screen.findByText("Knowledge");
    // Wait for the LIST to render (a fetch-call check would race — the
    // options appear one batch after the fetch fires).
    await waitFor(() =>
      expect(within(pickerSelect()).getAllByRole("option").map((o) => o.textContent)).toEqual([
        "No knowledge base",
        "Docs",
        "Wiki",
      ]),
    );
    const link = screen.getByText("Create a knowledge base →").closest("a");
    expect(link?.getAttribute("href")).toBe("/knowledge");
    // The staged note rides only a made choice.
    expect(screen.queryByText(/is attached when you save the agent/)).toBeNull();
    // No upload surface in create mode — curation lives on the KB page.
    expect(screen.queryByText("Files")).toBeNull();
    expect(screen.queryByText("Choose files…")).toBeNull();
  });

  it("create mode: picking a KB stages it — the note appears and no attachment call fires pre-save", async () => {
    const { putAttachCalls } = stubKnowledgeFetch({ kbs: () => [KB_ONE, KB_TWO] });
    render(<BuilderForm {...builderProps({ mode: "create", agentId: undefined })} />);
    await waitFor(() => expect(pickerSelect().value).toBe(""));
    await waitForPickerReady();
    fireEvent.change(pickerSelect(), { target: { value: "kb-1" } });
    await screen.findByText(/“Docs” is attached when you save the agent/);
    // Staging is pure local state — the attachment route needs a SAVED
    // agent to author-gate through, so nothing publishes here.
    expect(putAttachCalls).toHaveLength(0);
    // Switching the staged choice updates the note; picking none clears it.
    fireEvent.change(pickerSelect(), { target: { value: "kb-2" } });
    await screen.findByText(/“Wiki” is attached when you save the agent/);
    fireEvent.change(pickerSelect(), { target: { value: "" } });
    await waitFor(() =>
      expect(screen.queryByText(/is attached when you save the agent/)).toBeNull(),
    );
  });

  it("create mode: the save applies the staged KB — one PUT with the picked id, then onSaved", async () => {
    const onSaved = vi.fn();
    const { putAttachCalls, createCalls, fetchMock } = stubKnowledgeFetch({
      kbs: () => [KB_ONE],
    });
    render(
      <BuilderForm
        {...builderProps({ mode: "create", agentId: undefined, onSaved })}
      />,
    );
    await waitFor(() => expect(pickerSelect().value).toBe(""));
    await waitForPickerReady();
    fireEvent.change(pickerSelect(), { target: { value: "kb-1" } });
    fillRequiredCreateFields();
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect((onSaved.mock.calls[0][0] as PublicAgent).id).toBe("new-1");
    expect(createCalls).toHaveLength(1);
    expect(putAttachCalls).toEqual([{ kbId: "kb-1" }]);
    // The PUT addressed the CREATED agent's attachment route.
    const put = fetchMock.mock.calls.find(
      (c) => (c[1]?.method ?? "GET") === "PUT",
    );
    expect(String(put?.[0])).toBe("/api/agents/new-1/knowledge/attachment");
  });

  it("create mode: a failed staged attach keeps the form — Retry re-fires the PUT without re-creating, Skip abandons", async () => {
    const onSaved = vi.fn();
    const { putAttachCalls, createCalls, fetchMock } = stubKnowledgeFetch({
      kbs: () => [KB_ONE],
      putAttachResults: [
        { ok: false, status: 503, body: { error: "Couldn't update this agent's knowledge — please try again." } },
        { ok: true, status: 200, body: {} },
      ],
    });
    render(
      <BuilderForm
        {...builderProps({ mode: "create", agentId: undefined, onSaved })}
      />,
    );
    await waitFor(() => expect(pickerSelect().value).toBe(""));
    await waitForPickerReady();
    fireEvent.change(pickerSelect(), { target: { value: "kb-1" } });
    fillRequiredCreateFields();
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    // The create landed, the attach didn't — the form stays with the
    // amber block, the error inline, and the submit disabled (a second
    // click must never create a duplicate agent).
    await screen.findByText(/only attaching the knowledge base didn't complete/);
    await screen.findByText(/please try again/);
    expect(createCalls).toHaveLength(1);
    expect(putAttachCalls).toHaveLength(1);
    const submit = screen.getByRole("button", { name: "Create agent" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    // Retry re-fires the PUT (the second canned result passes) and the
    // created agent flows to onSaved — no second POST.
    fireEvent.click(screen.getByRole("button", { name: "Retry attach" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect((onSaved.mock.calls[0][0] as PublicAgent).id).toBe("new-1");
    expect(createCalls).toHaveLength(1);
    expect(putAttachCalls).toHaveLength(2);
    expect(String(fetchMock.mock.calls.at(-1)?.[0])).toBe(
      "/api/agents/new-1/knowledge/attachment",
    );
  });

  it("create mode: the failed staged attach suppresses the staged note — the amber block is the truth", async () => {
    const onSaved = vi.fn();
    const { putAttachCalls } = stubKnowledgeFetch({
      kbs: () => [KB_ONE],
      putAttachResults: [
        { ok: false, status: 503, body: { error: "please try again" } },
      ],
    });
    render(
      <BuilderForm
        {...builderProps({ mode: "create", agentId: undefined, onSaved })}
      />,
    );
    await waitFor(() => expect(pickerSelect().value).toBe(""));
    await waitForPickerReady();
    fireEvent.change(pickerSelect(), { target: { value: "kb-1" } });
    fillRequiredCreateFields();
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    await screen.findByText(/only attaching the knowledge base didn't complete/);
    // The pre-save note ("is attached when you save the agent") is FALSE
    // once the agent exists and the attach failed — only the amber block
    // speaks for the state.
    expect(
      screen.queryByText(/is attached when you save the agent/),
    ).toBeNull();
    expect(putAttachCalls).toHaveLength(1);
  });

  it("create mode: clearing the staged pick after a failed attach disables Retry attach — no silent no-op", async () => {
    const onSaved = vi.fn();
    const { putAttachCalls } = stubKnowledgeFetch({
      kbs: () => [KB_ONE],
      putAttachResults: [
        { ok: false, status: 503, body: { error: "please try again" } },
      ],
    });
    render(
      <BuilderForm
        {...builderProps({ mode: "create", agentId: undefined, onSaved })}
      />,
    );
    await waitFor(() => expect(pickerSelect().value).toBe(""));
    await waitForPickerReady();
    fireEvent.change(pickerSelect(), { target: { value: "kb-1" } });
    fillRequiredCreateFields();
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    await screen.findByText(/only attaching the knowledge base didn't complete/);
    const retry = screen.getByRole("button", { name: "Retry attach" }) as HTMLButtonElement;
    expect(retry.disabled).toBe(false);
    // The pick changes to "No knowledge base" — Retry would no-op, so it
    // must disable (Skip stays available).
    fireEvent.change(pickerSelect(), { target: { value: "" } });
    await waitFor(() => expect(retry.disabled).toBe(true));
    expect(putAttachCalls).toHaveLength(1);
  });

  it("create mode: Skip abandons the failed attach — onSaved fires with the created agent, no retry", async () => {
    const onSaved = vi.fn();
    const { putAttachCalls } = stubKnowledgeFetch({
      kbs: () => [KB_ONE],
      putAttachResults: [{ ok: false, status: 404, body: { error: "Knowledge base not found" } }],
    });
    render(
      <BuilderForm
        {...builderProps({ mode: "create", agentId: undefined, onSaved })}
      />,
    );
    await waitFor(() => expect(pickerSelect().value).toBe(""));
    await waitForPickerReady();
    fireEvent.change(pickerSelect(), { target: { value: "kb-1" } });
    fillRequiredCreateFields();
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    await screen.findByText(/only attaching the knowledge base didn't complete/);
    fireEvent.click(screen.getByRole("button", { name: "Skip — open in chat" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect((onSaved.mock.calls[0][0] as PublicAgent).id).toBe("new-1");
    expect(putAttachCalls).toHaveLength(1);
  });

  it("create mode + knowledge disabled on the deployment: the quiet note replaces the picker — no over-promise (#282)", async () => {
    stubKnowledgeFetch({
      capability: { enabled: false, provider: "", model: "" },
    });
    render(<BuilderForm {...builderProps({ mode: "create", agentId: undefined })} />);
    await screen.findByText(/Knowledge isn't offered on this deployment/);
    // The picker is gone — the note replaces, not appends.
    expect(screen.queryByLabelText("Knowledge base")).toBeNull();
    expect(screen.queryByText("Create a knowledge base →")).toBeNull();
    // The header stays so the section keeps its place in the form.
    expect(screen.getByText("Knowledge")).toBeTruthy();
  });

  it("create mode + the deployment predates knowledge: the unsupported explanation replaces the picker", async () => {
    stubKnowledgeFetch({
      capability: { enabled: false, provider: "", model: "", unsupported: true },
    });
    render(<BuilderForm {...builderProps({ mode: "create", agentId: undefined })} />);
    await screen.findByText(/This deployment's agent builder predates knowledge/);
    expect(screen.queryByLabelText("Knowledge base")).toBeNull();
  });

  it("create mode + the deployment signal unreachable: the error banner replaces the picker — a fetch failure never reads as 'knowledge is off' (#282)", async () => {
    stubKnowledgeFetch({
      capability: { error: "The agent builder is unavailable right now." },
    });
    render(<BuilderForm {...builderProps({ mode: "create", agentId: undefined })} />);
    await screen.findByText(/The agent builder is unavailable right now/);
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByLabelText("Knowledge base")).toBeNull();
    expect(screen.queryByText(/Knowledge isn't offered on this deployment/)).toBeNull();
    expect(
      screen.queryByText(/This deployment's agent builder predates knowledge/),
    ).toBeNull();
  });

  it("create mode: the deployment-capability Retry disables while its read is in flight — a double-click fires no duplicate capability GET (#408)", async () => {
    // The create-mode banner's Retry mirrors the edit-mode capability
    // banner's (#405): while the read is held the button renders
    // disabled reading "Retrying…", a second click during the hold
    // fires nothing, and once the read settles the button re-enables —
    // pinned on the failing arm, the only arm that leaves the banner
    // rendered (a landed read re-renders the picker and unmounts it).
    const DEPLOYMENT_ERROR =
      "The agent builder is unreachable — please try again shortly.";
    const readHeld: Array<() => void> = [];
    const { fetchMock } = stubKnowledgeFetch({
      // Create mode's only /knowledge/config caller is the DEPLOYMENT
      // loader (the edit-mode mount's per-agent loads early-return), so
      // the per-call entries below are consumed in deployment order.
      capabilityResults: [
        // The mount's read fails into the banner.
        { ok: false, status: 502, body: { error: DEPLOYMENT_ERROR } },
        // The Retry's read — held in flight via the second gate, and
        // failing once released: the banner stays up, so the re-enabled
        // button is still rendered to observe.
        { ok: false, status: 502, body: { error: DEPLOYMENT_ERROR } },
        // A further Retry's read LANDS: the flag doesn't wedge the
        // button — the picker replaces the banner.
        { ok: true, status: 200, body: KB_ENABLED },
      ],
      capabilityGates: [
        // The mount's read answers immediately; the RETRY's read is
        // the held one.
        async () => {},
        () => new Promise<void>((resolve) => readHeld.push(resolve)),
      ],
    });
    const capabilityGetCalls = () =>
      fetchMock.mock.calls.filter(
        (c) =>
          String(c[0]).endsWith("/knowledge/config") &&
          (c[1]?.method ?? "GET") === "GET",
      ).length;
    render(<BuilderForm {...builderProps({ mode: "create", agentId: undefined })} />);
    await screen.findByText(DEPLOYMENT_ERROR);
    expect(capabilityGetCalls()).toBe(1);
    // Retry — the read goes in flight: the button flips to the
    // disabled "Retrying…" posture.
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    const retrying = screen.getByRole("button", {
      name: "Retrying…",
    }) as HTMLButtonElement;
    expect(retrying.disabled).toBe(true);
    expect(capabilityGetCalls()).toBe(2);
    // The double-click: the disabled button fires no second read.
    fireEvent.click(retrying);
    expect(capabilityGetCalls()).toBe(2);
    // The held read settles (fails again) — the banner stays up and
    // the button re-enables with its label restored.
    await act(async () => {
      readHeld.splice(0).forEach((release) => release());
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    const reEnabled = screen.getByRole("button", {
      name: "Retry",
    }) as HTMLButtonElement;
    expect(reEnabled.disabled).toBe(false);
    expect(screen.getByText(DEPLOYMENT_ERROR)).toBeTruthy();
    // A further Retry's read lands: the picker replaces the banner
    // — the flag re-arms, it doesn't wedge the button.
    fireEvent.click(reEnabled);
    await screen.findByLabelText("Knowledge base");
    expect(screen.queryByText(DEPLOYMENT_ERROR)).toBeNull();
  });

  it("create mode + a 2xx capability body that won't parse: the banner, never the 'off' note (#295)", async () => {
    // The deployment loader parses with `.json().catch(() => ({}))` — an
    // unparseable 2xx body arrives as a "successful" `{}`. It is not a
    // capability answer: unreachable posture (the banner), not off.
    stubKnowledgeFetch({ capabilityRaw: { jsonThrows: true } });
    render(<BuilderForm {...builderProps({ mode: "create", agentId: undefined })} />);
    await screen.findByText(/Couldn't read the knowledge settings/);
    expect(screen.queryByLabelText("Knowledge base")).toBeNull();
    expect(screen.queryByText(/Knowledge isn't offered on this deployment/)).toBeNull();
  });

  it("create mode + a 2xx capability body of the wrong shape: the banner, never the 'off' note (#295)", async () => {
    stubKnowledgeFetch({ capabilityRaw: { body: {} } });
    render(<BuilderForm {...builderProps({ mode: "create", agentId: undefined })} />);
    await screen.findByText(/Couldn't read the knowledge settings/);
    expect(screen.queryByLabelText("Knowledge base")).toBeNull();
  });

  it("create mode + a 2xx capability body of literal null: the banner (the loader refuses the in-flight sentinel) (#310)", async () => {
    // `res.json()` resolves `null` successfully — the loader's catch
    // never fires, and storing the body would write the state's own
    // in-flight sentinel and read "loading" forever. The loader refuses
    // a non-object 2xx body instead, so the banner arrives.
    stubKnowledgeFetch({ capabilityRaw: { body: null } });
    render(<BuilderForm {...builderProps({ mode: "create", agentId: undefined })} />);
    await screen.findByText(/Couldn't read the knowledge settings/);
    expect(screen.queryByLabelText("Knowledge base")).toBeNull();
  });

  it("create mode + the deployment signal still loading: nothing of the section renders yet", async () => {
    // The in-flight window renders nothing (the loading state must not
    // briefly promise OR briefly un-promise — the same posture as edit
    // mode now that the picker replaced the always-on preview).
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Promise<never>(() => {})),
    );
    render(<BuilderForm {...builderProps({ mode: "create", agentId: undefined })} />);
    expect(screen.queryByText("Knowledge")).toBeNull();
    expect(screen.queryByLabelText("Knowledge base")).toBeNull();
    expect(screen.queryByText("Create a knowledge base →")).toBeNull();
    expect(screen.queryByText(/Knowledge isn't offered on this deployment/)).toBeNull();
  });

  /* --- Edit mode: picker + live view ---------------------------------- */

  it("capability available + a KB attached: the picker selects it and the live view renders the doc rows", async () => {
    stubKnowledgeFetch({
      kbs: () => [KB_ONE, KB_TWO],
      attached: () => KB_ONE,
      list: () => [kbRow()],
    });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText("Handbook.pdf");
    // The live view addresses the KB — its header names it.
    expect(screen.getByText(/Documents in Docs/)).toBeTruthy();
    expect(screen.getByText("Ready")).toBeTruthy();
    // The picker's selection tracks the attachment truth; the select and
    // the action button agree, so no button renders. (The value rides the
    // same async resolve as the live view — wait for it, don't race it.)
    await waitFor(() => expect(pickerSelect().value).toBe("kb-1"));
    expect(screen.queryByRole("button", { name: "Attach knowledge base" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Switch knowledge base" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Detach knowledge base" })).toBeNull();
    // Key connected? Not yet — the header shows the demand (no model
    // badge covers OpenAI — the model is Anthropic).
    expect(screen.getByText(/Needs your OpenAI key/)).toBeTruthy();
  });

  it("a non-curatable viewer's live view is read-only — the doc list renders, no upload/delete affordances, the note says why (#384)", async () => {
    // An agent author attaching a COLLEAGUE's KB: reads are member-wide
    // (the doc list renders), but every upload/delete would always 403 —
    // the server-derived canCurate bit gates the controls off and the
    // truthful note takes their place.
    stubKnowledgeFetch({
      kbs: () => [KB_ONE],
      attached: () => KB_ONE,
      canCurate: false,
      list: () => [kbRow()],
    });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText("Handbook.pdf");
    expect(screen.getByText("Ready")).toBeTruthy();
    // The note — the full sentence, pinned.
    expect(
      screen.getByText(
        /You can view this knowledge base but not change it — only its owner and org admins can add or remove documents\./,
      ),
    ).toBeTruthy();
    // No affordance that would always 403.
    expect(screen.queryByLabelText("Upload files")).toBeNull();
    expect(screen.queryByText("Choose files…")).toBeNull();
    expect(screen.queryByText("Paste text")).toBeNull();
    expect(screen.queryByRole("button", { name: "Add text" })).toBeNull();
    expect(screen.queryByText("Web page")).toBeNull();
    expect(screen.queryByRole("button", { name: "Add URL" })).toBeNull();
    expect(screen.queryByText("Advanced — chunk size and overlap")).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    // The picker stays the author's — attach/switch/detach is the agent
    // edit, independent of KB curation.
    expect(screen.getByLabelText("Knowledge base")).toBeTruthy();
  });

  it("a curator's live view keeps the full curation UI — upload rows and per-doc delete, no read-only note", async () => {
    stubKnowledgeFetch({
      kbs: () => [KB_ONE],
      attached: () => KB_ONE,
      canCurate: true,
      list: () => [kbRow()],
    });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText("Handbook.pdf");
    expect(screen.queryByText(/You can view this knowledge base but not change it/)).toBeNull();
    expect(screen.getByLabelText("Upload files")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Delete" })).toBeTruthy();
  });

  it("a 2xx attachment body without the canCurate bit is malformed — the error banner, never a guessed posture", async () => {
    // The response shape is `{kb, canCurate}`; a body missing the bit is
    // not the answer. Guessing (false) would hide a curator's controls,
    // guessing (true) would render controls that always 403 — the
    // fail-closed posture refuses the body instead.
    stubKnowledgeFetch({
      kbs: () => [KB_ONE],
      attachmentRaw: { body: { kb: KB_ONE } },
      list: () => [kbRow()],
    });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText(/Couldn't read the attached knowledge base/);
    expect(screen.queryByText("Handbook.pdf")).toBeNull();
    expect(screen.queryByLabelText("Upload files")).toBeNull();
    expect(screen.queryByLabelText("Knowledge base")).toBeNull();
  });

  it("unattached: selecting a KB raises the Attach button; confirming PUTs the picked id and re-resolves", async () => {
    const { putAttachCalls, fetchMock } = stubKnowledgeFetch({
      kbs: () => [KB_ONE, KB_TWO],
      attached: () => null,
      list: () => [],
    });
    render(<BuilderForm {...editProps()} />);
    await waitFor(() => expect(pickerSelect().value).toBe(""));
    expect(screen.queryByText(/Documents in/)).toBeNull();
    await waitForPickerReady();
    fireEvent.change(pickerSelect(), { target: { value: "kb-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Attach knowledge base" }));
    await waitFor(() => expect(putAttachCalls).toEqual([{ kbId: "kb-1" }]));
    expect(String(fetchMock.mock.calls.at(-1)?.[0])).toBe(
      "/api/agents/b9/knowledge/attachment",
    );
    // Re-resolve succeeded (the stub still answers null) — the picker
    // snaps back to the truth and the button disappears.
    await waitFor(() => expect(pickerSelect().value).toBe(""));
    expect(screen.queryByRole("button", { name: "Attach knowledge base" })).toBeNull();
  });

  it("switching: a different KB selected raises Switch; the PUT carries only the new id", async () => {
    const { putAttachCalls } = stubKnowledgeFetch({
      kbs: () => [KB_ONE, KB_TWO],
      attached: () => KB_ONE,
      list: () => [],
    });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText(/Documents in Docs/);
    await waitForPickerReady();
    fireEvent.change(pickerSelect(), { target: { value: "kb-2" } });
    fireEvent.click(screen.getByRole("button", { name: "Switch knowledge base" }));
    await waitFor(() => expect(putAttachCalls).toEqual([{ kbId: "kb-2" }]));
  });

  it("detaching: 'No knowledge base' selected raises Detach; confirming DELETEs the attachment", async () => {
    const { deleteAttachCalls } = stubKnowledgeFetch({
      kbs: () => [KB_ONE],
      attached: () => KB_ONE,
      list: () => [kbRow()],
    });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText(/Documents in Docs/);
    await waitForPickerReady();
    fireEvent.change(pickerSelect(), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Detach knowledge base" }));
    await waitFor(() => expect(deleteAttachCalls).toHaveLength(1));
    // The stub still answers attached → the picker snaps back to the truth.
    await waitFor(() => expect(pickerSelect().value).toBe("kb-1"));
  });

  it("a 409 (the config changed under you) surfaces the route's copy; the selection stays for a retry", async () => {
    const { putAttachCalls } = stubKnowledgeFetch({
      kbs: () => [KB_ONE, KB_TWO],
      attached: () => KB_ONE,
      list: () => [],
      putAttachResults: [
        {
          ok: false,
          status: 409,
          body: { error: "This agent was just updated by someone else — reload and try again." },
        },
      ],
    });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText(/Documents in Docs/);
    await waitForPickerReady();
    fireEvent.change(pickerSelect(), { target: { value: "kb-2" } });
    fireEvent.click(screen.getByRole("button", { name: "Switch knowledge base" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("just updated by someone else");
    // The failed action's selection is NOT undone (the user can retry the
    // click; the sync only snaps on a re-resolved attachment).
    expect(pickerSelect().value).toBe("kb-2");
    expect(putAttachCalls).toHaveLength(1);
  });

  it("a failed attachment read is fail-closed: an error banner with Retry — never a false 'unattached' picker", async () => {
    const { fetchMock } = stubKnowledgeFetch({
      kbs: () => [KB_ONE],
      attachmentError: { status: 502, body: { error: "The agent builder is unavailable right now — please try again shortly." } },
    });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText(
      /The agent builder is unavailable right now — please try again shortly./,
    );
    expect(screen.queryByLabelText("Knowledge base")).toBeNull();
    expect(screen.queryByText(/Documents in/)).toBeNull();
    // Retry re-resolves (flip the stub's answer through a fresh render
    // would lose the banner — instead assert the retry button exists and
    // re-fires the GET).
    const getsBefore = fetchMock.mock.calls.filter(
      (c) =>
        String(c[0]).endsWith("/knowledge/attachment") &&
        (c[1]?.method ?? "GET") === "GET",
    ).length;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(
          (c) =>
            String(c[0]).endsWith("/knowledge/attachment") &&
            (c[1]?.method ?? "GET") === "GET",
        ).length,
      ).toBeGreaterThan(getsBefore),
    );
  });

  it("a failed KB-list fetch keeps the picker (none option only) under an error banner with Retry", async () => {
    stubKnowledgeFetch({
      attached: () => null,
      kbListError: { status: 500, body: { error: "Couldn't reach the database — please try again." } },
    });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText(/Couldn't reach the database — please try again./);
    expect(pickerSelect()).toBeTruthy();
    expect(
      within(pickerSelect()).getAllByRole("option").map((o) => o.textContent),
    ).toEqual(["No knowledge base"]);
  });

  it("capability hidden: a one-line explanation, no upload surface", async () => {
    stubKnowledgeFetch({
      capability: { enabled: false, provider: "openai", model: "x" },
    });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText(/Knowledge isn't offered on this deployment/);
    expect(screen.queryByLabelText("Upload files")).toBeNull();
  });

  it("capability unreachable: the error banner with Retry, never an 'off' claim", async () => {
    stubKnowledgeFetch({
      capability: { error: "The agent builder is unavailable right now." },
    });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText(/The agent builder is unavailable right now/);
    expect(screen.queryByLabelText("Upload files")).toBeNull();
  });

  it("capability corrupted — a 2xx body that won't parse: the error banner, never an 'off' claim (#295)", async () => {
    // The per-agent loader's `.json().catch(() => ({}))` turns an
    // unparseable 2xx body into a "successful" `{}` — which must classify
    // unreachable (the banner), not hidden ("knowledge is off").
    stubKnowledgeFetch({ capabilityRaw: { jsonThrows: true }, list: () => [] });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText(/Couldn't read the knowledge settings/);
    expect(screen.queryByText(/Knowledge isn't offered on this deployment/)).toBeNull();
    expect(screen.queryByLabelText("Upload files")).toBeNull();
  });

  it("capability corrupted — a 2xx body of the wrong shape: the error banner, never an 'off' claim (#295)", async () => {
    // The wrong-shape flavor: the body parses (no catch) but carries no
    // boolean `enabled` — equally not an answer, equally never "off".
    stubKnowledgeFetch({ capabilityRaw: { body: {} }, list: () => [] });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText(/Couldn't read the knowledge settings/);
    expect(screen.queryByText(/Knowledge isn't offered on this deployment/)).toBeNull();
    expect(screen.queryByLabelText("Upload files")).toBeNull();
  });

  it("capability corrupted — a 2xx body of literal null: the error banner, never an eternal spin (#310)", async () => {
    // The per-agent flavor of the null-body stall: `res.json()` resolves
    // `null` successfully, and the loader storing it would write the
    // state's own in-flight sentinel — the edit section (which renders
    // nothing while loading) would silently never appear. The loader
    // refuses a non-object 2xx body instead, so the banner arrives (the
    // findByText itself rules out the eternal spin), never an "off"
    // claim.
    stubKnowledgeFetch({ capabilityRaw: { body: null }, list: () => [] });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText(/Couldn't read the knowledge settings/);
    expect(screen.queryByText(/Knowledge isn't offered on this deployment/)).toBeNull();
    expect(screen.queryByLabelText("Upload files")).toBeNull();
  });

  it("capability corrupted — an enabled body that names no embedder: the error banner, never undefineds downstream (#310)", async () => {
    // The strict-shape flavor: `enabled: true` without string
    // provider/model — knowledgeConfigSchema's enabled⇒provider/model
    // refine means no legitimate 2xx answer can look like this, so the
    // classifier reads it unreachable (the banner) instead of
    // `available` flowing undefineds into the key badge.
    stubKnowledgeFetch({
      capabilityRaw: { body: { enabled: true } },
      list: () => [],
    });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText(/Couldn't read the knowledge settings/);
    expect(screen.queryByText(/Knowledge isn't offered on this deployment/)).toBeNull();
    expect(screen.queryByLabelText("Upload files")).toBeNull();
  });

  it("the connect shortcut opens the KeyForm (the existing inline pattern)", async () => {
    stubKnowledgeFetch({
      attached: () => KB_ONE,
      list: () => [kbRow()],
    });
    render(<BuilderForm {...editProps()} />);
    // The MODEL badge also offers a connect shortcut (the Anthropic key is
    // missing too) — scope to the knowledge badge's own demand line.
    await screen.findByText(/Needs your OpenAI key/);
    const badge = screen.getByText(/Needs your OpenAI key/);
    fireEvent.click(within(badge).getByText("connect one"));
    await screen.findByText(/Connect a OpenAI key/);
  });

  it("opening the KeyForm scrolls it into view and focuses the first field (#629)", async () => {
    stubKnowledgeFetch({
      attached: () => KB_ONE,
      list: () => [kbRow()],
    });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText(/Needs your OpenAI key/);
    expect(scrollIntoViewMock).not.toHaveBeenCalled();

    fireEvent.click(
      within(screen.getByText(/Needs your OpenAI key/)).getByText(
        "connect one",
      ),
    );

    const input = (await screen.findByLabelText(
      "OpenAI Api key",
    )) as HTMLInputElement;
    // The card renders below the builder's actions — it must be brought
    // into view, not left below the fold, and the caret must be in the
    // first field so the user can type immediately.
    expect(document.activeElement).toBe(input);
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
    expect(scrollIntoViewMock).toHaveBeenCalledWith({
      block: "center",
      behavior: "smooth",
    });
  });

  it("re-clicking Connect re-reveals the open form without clearing the typed key (#629)", async () => {
    stubKnowledgeFetch({
      attached: () => KB_ONE,
      list: () => [kbRow()],
    });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText(/Needs your OpenAI key/);
    const connect = () =>
      within(screen.getByText(/Needs your OpenAI key/)).getByText(
        "connect one",
      );

    fireEvent.click(connect());
    const input = (await screen.findByLabelText(
      "OpenAI Api key",
    )) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "sk-typed" } });
    (document.activeElement as HTMLElement | null)?.blur();
    scrollIntoViewMock.mockClear();

    fireEvent.click(connect());

    // The nonce path re-runs scroll/focus without remounting the form —
    // the half-typed key survives.
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("sk-typed");
  });

  it("key connected + docs: the green chip, no demand line", async () => {
    stubKnowledgeFetch({
      attached: () => KB_ONE,
      list: () => [kbRow()],
    });
    render(<BuilderForm {...editProps({ credentials: credentialsWith(["openai"]) })} />);
    await screen.findByText("Handbook.pdf");
    expect(screen.getByText(/Runs on your OpenAI key/)).toBeTruthy();
    expect(screen.queryByText(/Needs your OpenAI key/)).toBeNull();
  });

  it("document names claim a full row on phones instead of collapsing beside the meta (#622)", async () => {
    stubKnowledgeFetch({
      attached: () => KB_ONE,
      list: () => [kbRow({ name: "Onboarding checklist.md" })],
    });
    render(
      <BuilderForm
        {...editProps({ credentials: credentialsWith(["openai"]) })}
      />,
    );
    const name = await screen.findByText("Onboarding checklist.md");
    // The live view duplicates /knowledge's doc row (#622): below `sm`
    // the name owns the line, at `sm`+ it shares it with the meta.
    expect(name.className).toContain("basis-full");
    expect(name.className).toContain("sm:basis-auto");
    expect(name.className).toContain("break-words");
  });

  it("an unattached agent shows no key badge — uploads need an attached KB first", async () => {
    stubKnowledgeFetch({ kbs: () => [KB_ONE], attached: () => null });
    render(<BuilderForm {...editProps()} />);
    await waitFor(() => expect(pickerSelect().value).toBe(""));
    expect(screen.queryByText(/Needs your OpenAI key/)).toBeNull();
    expect(screen.queryByText(/Runs on your OpenAI key/)).toBeNull();
  });

  it("polls the list while a row is processing and stops once settled", async () => {
    vi.useFakeTimers();
    let listCalls = 0;
    let current: KnowledgeDocRow[] = [kbRow({ status: "processing" })];
    stubKnowledgeFetch({
      attached: () => KB_ONE,
      list: () => {
        listCalls += 1;
        return current;
      },
    });
    render(<BuilderForm {...editProps()} />);
    // Flush the initial load chain (agent + capability + attachment +
    // KB list + doc list + the setState → poll-effect mount → immediate
    // tick): each hop is an await boundary, so several small flushes.
    for (let i = 0; i < 14; i++) await vi.advanceTimersByTimeAsync(1);
    const afterLoad = listCalls;
    expect(afterLoad).toBeGreaterThanOrEqual(2);
    // While processing: the interval keeps polling.
    await vi.advanceTimersByTimeAsync(KB_POLL_MS * 2.2);
    expect(listCalls).toBeGreaterThan(afterLoad);
    // Settled: the next poll observes it, the effect tears the interval
    // down, and nothing polls after.
    current = [kbRow({ status: "completed" })];
    await vi.advanceTimersByTimeAsync(KB_POLL_MS * 1.2);
    for (let i = 0; i < 14; i++) await vi.advanceTimersByTimeAsync(1);
    const afterSettleSeen = listCalls;
    await vi.advanceTimersByTimeAsync(KB_POLL_MS * 2.2);
    expect(listCalls).toBe(afterSettleSeen);
  });

  it("delete: the styled confirm gates the DELETE; confirming deletes and refetches — KB-addressed", async () => {
    const { fetchMock, contentDeleteCalls } = stubKnowledgeFetch({
      attached: () => KB_ONE,
      list: () => [kbRow()],
    });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText("Handbook.pdf");
    // The row's Delete opens the styled confirm (#518) — the ask names
    // the document and states what a DOC delete actually does
    // (docs/knowledge-bases.md): pure corpus curation, attached agents
    // keep working.
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    const ask = await screen.findByRole("dialog", {
      name: 'Delete "Handbook.pdf" from the knowledge base',
    });
    expect(ask.textContent).toContain("This cannot be undone.");
    expect(ask.textContent).toContain(
      "Agents attached to this knowledge base keep working",
    );
    // Cancel = no DELETE.
    fireEvent.click(within(ask).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(contentDeleteCalls).toHaveLength(0);

    // Reopen and confirm: the DELETE lands on the KB-addressed route.
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.click(
      within(
        await screen.findByRole("dialog", {
          name: 'Delete "Handbook.pdf" from the knowledge base',
        }),
      ).getByRole("button", { name: "Delete" }),
    );
    await waitFor(() => expect(contentDeleteCalls).toHaveLength(1));
    expect(contentDeleteCalls[0]).toBe("/api/kb/kb-1/content/row-1");
    // The dialog closes on any outcome; the list re-fetches after the
    // delete (the truth about "last doc").
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(
          (c) => String(c[0]).endsWith("/content") && (c[1]?.method ?? "GET") === "GET",
        ).length,
      ).toBeGreaterThanOrEqual(2),
    );
  });

  it("a failed delete surfaces the route's error and reloads the list (no detach-retry machinery — curation is KB-addressed now)", async () => {
    // The KB-addressed DELETE is pure corpus curation: there is no config
    // half to fail after landing, so a failure is just an error — and the
    // list reload either way is the truth.
    stubKnowledgeFetch({
      attached: () => KB_ONE,
      list: () => [kbRow()],
      deleteResult: {
        ok: false,
        status: 502,
        body: { error: "The agent builder is unavailable right now — please try again shortly." },
      },
    });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText("Handbook.pdf");
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.click(
      within(
        await screen.findByRole("dialog", {
          name: 'Delete "Handbook.pdf" from the knowledge base',
        }),
      ).getByRole("button", { name: "Delete" }),
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("please try again shortly");
    // The row SURVIVED (the stub always returns it) — no amber retry
    // notice exists anywhere to claim otherwise.
    expect(screen.getByText("Handbook.pdf")).toBeTruthy();
    expect(screen.queryByText(/The document was removed/)).toBeNull();
    // The dialog closed with the error behind it.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a lost delete response reloads the list as the truth", async () => {
    // The delete REACHED the server, then the response was lost (network
    // blip): the catch shows the transport error and the reload reflects
    // the vanished row.
    let deleted = false;
    stubKnowledgeFetch({
      attached: () => KB_ONE,
      list: () => (deleted ? [] : [kbRow()]),
      deleteThrows: true,
      onDelete: () => {
        deleted = true;
      },
    });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText("Handbook.pdf");
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.click(
      within(
        await screen.findByRole("dialog", {
          name: 'Delete "Handbook.pdf" from the knowledge base',
        }),
      ).getByRole("button", { name: "Delete" }),
    );
    await screen.findByRole("alert");
    await waitFor(() => expect(screen.queryByText("Handbook.pdf")).toBeNull());
  });

  it("a doc-list fetch in flight across a switch is dropped — the old KB's rows never overwrite the new attachment's list (#385)", async () => {
    // The pre-switch content GET is held so it resolves AFTER the switch
    // has fully landed (PUT → re-resolve → the new KB's list written).
    // The generation guard must drop it: without the guard this response
    // overwrites the new KB's rows with the old KB's.
    const OLD_ROWS = [kbRow({ id: "old-1", name: "Handbook.pdf" })];
    const NEW_ROWS = [kbRow({ id: "new-1", name: "Wiki page.md" })];
    const held: Array<() => void> = [];
    let kb1ListFetched = false;
    let attachedNow: { id: string; name: string } = KB_ONE;
    stubKnowledgeFetch({
      kbs: () => [KB_ONE, KB_TWO],
      attached: () => attachedNow,
      list: (kbId) => {
        if (kbId === "kb-1" && !kb1ListFetched) {
          kb1ListFetched = true;
          return new Promise<KnowledgeDocRow[]>((resolve) =>
            held.push(() => resolve(OLD_ROWS)),
          );
        }
        return kbId === "kb-1" ? OLD_ROWS : NEW_ROWS;
      },
    });
    render(<BuilderForm {...editProps()} />);
    await waitFor(() => expect(pickerSelect().value).toBe("kb-1"));
    await waitForPickerReady();
    // The switch — the attachment GET must answer the NEW KB now.
    attachedNow = KB_TWO;
    fireEvent.change(pickerSelect(), { target: { value: "kb-2" } });
    fireEvent.click(screen.getByRole("button", { name: "Switch knowledge base" }));
    await screen.findByText(/Documents in Wiki/);
    await screen.findByText("Wiki page.md");
    // NOW the stale pre-switch fetch resolves with the OLD KB's rows.
    await act(async () => {
      held.splice(0).forEach((release) => release());
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    expect(screen.queryByText("Handbook.pdf")).toBeNull();
    expect(screen.getByText("Wiki page.md")).toBeTruthy();
  });

  it("a doc-list fetch that STARTS inside the switch window is dropped too — the scheduled refresh reads the old ref before the re-read lands (#385)", async () => {
    // The generation bumps when the attachment actually changes (the
    // re-read's ref write), NOT at re-read entry: between the PUT
    // landing and the re-read resolving, the attachment is still the OLD
    // KB — the scheduled refresh (not cleared by the switch) can fire in
    // that window, read the old ref, and capture whatever generation is
    // current. Only a bump AT the ref write invalidates that fetch; an
    // entry bump ran before it started, so its (slow) old-KB response
    // would pass the guard and overwrite the new attachment's rows.
    vi.useFakeTimers();
    const OLD_ROWS = [kbRow({ id: "old-1", name: "Handbook.pdf" })];
    const NEW_ROWS = [kbRow({ id: "new-1", name: "Wiki page.md" })];
    const attachmentHeld: Array<() => void> = [];
    const staleHeld: Array<() => void> = [];
    let kb1ListCalls = 0;
    let attachedNow: { id: string; name: string } = KB_ONE;
    stubKnowledgeFetch({
      kbs: () => [KB_ONE, KB_TWO],
      attached: () => attachedNow,
      // The mount's GET answers immediately; the SWITCH's re-read is
      // held — that is the window under test.
      attachmentGates: [
        async () => {},
        () => new Promise<void>((resolve) => attachmentHeld.push(resolve)),
      ],
      list: (kbId) => {
        if (kbId !== "kb-1") return NEW_ROWS;
        kb1ListCalls += 1;
        // 1 = the mount's load, 2 = the post-upload refresh — both
        // answer immediately; 3 = the scheduled refresh firing inside
        // the window, held slow.
        if (kb1ListCalls === 3) {
          return new Promise<KnowledgeDocRow[]>((resolve) =>
            staleHeld.push(() => resolve(OLD_ROWS)),
          );
        }
        return OLD_ROWS;
      },
      postResults: [
        { ok: true, status: 202, body: { id: "c1", name: "d", status: "completed" } },
      ],
    });
    render(<BuilderForm {...editProps()} />);
    // Drain the mount: capability → attachment → KB list → doc list.
    // queryByLabelText (never getBy): the picker only renders once the
    // attachment read leaves "loading", and waitFor doesn't tick under
    // fake timers.
    for (let i = 0; i < 30; i++) {
      await vi.advanceTimersByTimeAsync(1);
      const picker = screen.queryByLabelText("Knowledge base") as
        | HTMLSelectElement
        | null;
      if (picker && !picker.disabled) break;
    }
    expect((screen.queryByLabelText("Knowledge base") as HTMLSelectElement).value).toBe("kb-1");
    // One completed upload → exactly one delayed refresh timer (a
    // completed row never engages the processing poll).
    const input = screen.getByLabelText("Upload files") as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File(["x"], "a.md", { type: "text/markdown" })] },
    });
    for (let i = 0; i < 8; i++) await vi.advanceTimersByTimeAsync(1);
    expect(kb1ListCalls).toBe(2);
    expect(pickerSelect().disabled).toBe(false);
    // The switch: the PUT lands, the re-read is HELD — the window is
    // open, the picker still shows the OLD attachment.
    attachedNow = KB_TWO;
    fireEvent.change(pickerSelect(), { target: { value: "kb-2" } });
    fireEvent.click(screen.getByRole("button", { name: "Switch knowledge base" }));
    for (let i = 0; i < 8 && attachmentHeld.length === 0; i++) {
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(attachmentHeld).toHaveLength(1);
    // The window is real: the live view still names the OLD KB (the
    // picker's value is the user's pending target, not the truth).
    expect(screen.queryByText(/Documents in Docs/)).toBeTruthy();
    expect(pickerSelect().disabled).toBe(true);
    // The scheduled refresh fires INSIDE the window: it fetches the OLD
    // KB's list, and that response is held slow.
    await vi.advanceTimersByTimeAsync(KB_POLL_MS);
    expect(kb1ListCalls).toBe(3);
    expect(staleHeld).toHaveLength(1);
    // Complete the switch: the re-read resolves → the ref write bumps
    // the generation → the new KB's list loads.
    attachmentHeld.splice(0).forEach((release) => release());
    for (let i = 0; i < 30 && !screen.queryByText("Wiki page.md"); i++) {
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(screen.queryByText("Wiki page.md")).toBeTruthy();
    // NOW the window's old-KB response resolves — the guard must drop
    // it: the old rows never render under the new attachment.
    await act(async () => {
      staleHeld.splice(0).forEach((release) => release());
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    expect(screen.queryByText("Handbook.pdf")).toBeNull();
    expect(screen.queryByText("Wiki page.md")).toBeTruthy();
  });

  it("a stale doc-list response resolving NON-OK is dropped as well — no stale error under the new attachment (#385)", async () => {
    // The guard precedes the `!res.ok` write too: a pre-switch fetch
    // that resolves with a failure after the switch landed must not
    // paint the OLD KB's load failure over the new attachment's list.
    const NEW_ROWS = [kbRow({ id: "new-1", name: "Wiki page.md" })];
    const held: Array<() => void> = [];
    let kb1ListFetched = false;
    let attachedNow: { id: string; name: string } = KB_ONE;
    stubKnowledgeFetch({
      kbs: () => [KB_ONE, KB_TWO],
      attached: () => attachedNow,
      list: (kbId) => {
        if (kbId === "kb-1" && !kb1ListFetched) {
          kb1ListFetched = true;
          // Held, and answers NON-OK when finally released.
          return new Promise<{ status: number; body: unknown }>((resolve) =>
            held.push(() => resolve({ status: 500, body: { error: "old corpus unavailable" } })),
          );
        }
        return kbId === "kb-1" ? [] : NEW_ROWS;
      },
    });
    render(<BuilderForm {...editProps()} />);
    await waitFor(() => expect(pickerSelect().value).toBe("kb-1"));
    await waitForPickerReady();
    // The switch — the attachment GET must answer the NEW KB now.
    attachedNow = KB_TWO;
    fireEvent.change(pickerSelect(), { target: { value: "kb-2" } });
    fireEvent.click(screen.getByRole("button", { name: "Switch knowledge base" }));
    await screen.findByText(/Documents in Wiki/);
    await screen.findByText("Wiki page.md");
    // NOW the stale pre-switch fetch resolves NON-OK.
    await act(async () => {
      held.splice(0).forEach((release) => release());
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    expect(screen.queryByText(/old corpus unavailable/)).toBeNull();
    expect(screen.queryByText(/Failed to load the document list/)).toBeNull();
    expect(screen.queryByText("Wiki page.md")).toBeTruthy();
  });

  it("the attachment Retry re-syncs the doc list after a landed mutation whose re-read failed — a pre-mutation fetch's parked rows never render under the retried attachment (#390)", async () => {
    // The pinned sequence: the switch's PUT LANDS, but the attachment
    // re-read fails — the live view is replaced by the banner while
    // attachedKbIdRef and the doc-list generation stay pre-mutation (the
    // failure paths bump nothing). The mount's doc-list fetch — started
    // BEFORE the switch, held — resolves inside that window: no bump
    // ever fired, so the guard lets it park the old corpus's rows in the
    // hidden section (the only parker since #402: the failed re-read
    // fires no trailing doc-list reload). The banner's Retry must
    // re-sync the section: the re-read's landed answer wipes the parked
    // state in the same commit that re-renders the live view, then the
    // reload fetches the (possibly new) corpus. Merely firing a competing
    // fetch would let the parked rows flash under the new attachment
    // while it resolves.
    const OLD_ROWS = [kbRow({ id: "old-1", name: "Handbook.pdf" })];
    const NEW_ROWS = [kbRow({ id: "new-1", name: "Wiki page.md" })];
    const staleHeld: Array<() => void> = [];
    const freshHeld: Array<() => void> = [];
    let kb1ListCalls = 0;
    let kb2ListCalls = 0;
    const RE_READ_ERROR =
      "The agent builder is unavailable right now — please try again shortly.";
    stubKnowledgeFetch({
      kbs: () => [KB_ONE, KB_TWO],
      attachmentResults: [
        { ok: true, status: 200, body: { kb: KB_ONE, canCurate: true } },
        // The switch's re-read fails AFTER the PUT landed — the #390
        // window: server truth is kb-2, the client's refs are not.
        { ok: false, status: 502, body: { error: RE_READ_ERROR } },
        // The Retry's re-read lands on the NEW attachment.
        { ok: true, status: 200, body: { kb: KB_TWO, canCurate: true } },
      ],
      list: (kbId) => {
        if (kbId === "kb-2") {
          kb2ListCalls += 1;
          // The retry's reload — held so the assertion observes the
          // reveal commit's loading state before the fresh rows land.
          return new Promise<KnowledgeDocRow[]>((resolve) =>
            freshHeld.push(() => resolve(NEW_ROWS)),
          );
        }
        kb1ListCalls += 1;
        if (kb1ListCalls === 1) {
          // The mount's load — held so it is still in flight when the
          // switch lands: the pre-mutation fetch parking the old rows.
          return new Promise<KnowledgeDocRow[]>((resolve) =>
            staleHeld.push(() => resolve(OLD_ROWS)),
          );
        }
        // Extra kb-1 GETs answered with the old rows — unreachable since
        // #402 (a failed re-read fires no trailing reload), so one here
        // is caught by the counter pin in the retry phase.
        return OLD_ROWS;
      },
    });
    render(<BuilderForm {...editProps()} />);
    await waitFor(() => expect(pickerSelect().value).toBe("kb-1"));
    await waitForPickerReady();
    // The switch — the PUT lands; the re-read fails into the banner.
    fireEvent.change(pickerSelect(), { target: { value: "kb-2" } });
    fireEvent.click(screen.getByRole("button", { name: "Switch knowledge base" }));
    await screen.findByText(RE_READ_ERROR);
    expect(screen.queryByText(/Documents in/)).toBeNull();
    // The pre-mutation fetch resolves INSIDE the failed-re-read window:
    // the guard lets it through (no bump ever happened), and the old
    // rows park in the doc-list state behind the hidden section.
    await act(async () => {
      staleHeld.splice(0).forEach((release) => release());
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    expect(screen.queryByText("Handbook.pdf")).toBeNull();
    // #402: the failed re-read fired no trailing doc-list reload — the
    // kb-1 fetch count already holds at the mount's load (the only
    // parker whose rows the wipe had to cover) right after the failed
    // switch, pinning the skip to this phase rather than the retry's.
    expect(kb1ListCalls).toBe(1);
    // Retry — the re-read lands on the NEW attachment and the section
    // re-renders. The parked rows must not surface with it.
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText(/Documents in Wiki/);
    expect(screen.queryByText("Handbook.pdf")).toBeNull();
    // #402: the failed re-read fired no trailing doc-list reload — the
    // kb-1 fetches hold at the mount's load, the only parker whose rows
    // the wipe had to cover.
    expect(kb1ListCalls).toBe(1);
    // The reload is in flight for the NEW KB (held) — rows and error are
    // both wiped, so the doc list renders nothing under the header,
    // never the old corpus.
    expect(kb2ListCalls).toBe(1);
    expect(screen.queryByText("Wiki page.md")).toBeNull();
    await act(async () => {
      freshHeld.splice(0).forEach((release) => release());
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    expect(screen.getByText("Wiki page.md")).toBeTruthy();
    expect(screen.queryByText("Handbook.pdf")).toBeNull();
  });

  it("a Retry whose re-read fails AGAIN keeps the banner up with the section hidden and fires no doc-list reload (#390)", async () => {
    // The false arm of `retryAttachment`: a re-read that fails again must
    // leave the post-failure posture alone — the banner stays up, the
    // section stays hidden, the parked doc-list state (the mount fetch's
    // answer; the failed switch fires no trailing reload since #402) is
    // untouched, and NO doc-list fetch fires. An unconditional reload
    // here would address the OLD ref — the failure wrote nothing — and
    // refetch the retired corpus behind the banner, so both list
    // counters are the load-bearing pins. A further Retry then succeeding
    // proves the flow still recovers (the #390 assertions follow).
    const OLD_ROWS = [kbRow({ id: "old-1", name: "Handbook.pdf" })];
    const NEW_ROWS = [kbRow({ id: "new-1", name: "Wiki page.md" })];
    const staleHeld: Array<() => void> = [];
    const freshHeld: Array<() => void> = [];
    let kb1ListCalls = 0;
    let kb2ListCalls = 0;
    const RE_READ_ERROR =
      "The agent builder is unavailable right now — please try again shortly.";
    stubKnowledgeFetch({
      kbs: () => [KB_ONE, KB_TWO],
      attachmentResults: [
        { ok: true, status: 200, body: { kb: KB_ONE, canCurate: true } },
        // The switch's re-read fails AFTER the PUT landed — the banner.
        { ok: false, status: 502, body: { error: RE_READ_ERROR } },
        // The FIRST Retry's re-read fails again — the false arm under pin.
        { ok: false, status: 502, body: { error: RE_READ_ERROR } },
        // The SECOND Retry's re-read lands on the NEW attachment.
        { ok: true, status: 200, body: { kb: KB_TWO, canCurate: true } },
      ],
      list: (kbId) => {
        if (kbId === "kb-2") {
          kb2ListCalls += 1;
          // The successful retry's reload — held so the assertion observes
          // the reveal commit's loading state before the fresh rows land.
          return new Promise<KnowledgeDocRow[]>((resolve) =>
            freshHeld.push(() => resolve(NEW_ROWS)),
          );
        }
        kb1ListCalls += 1;
        if (kb1ListCalls === 1) {
          // The mount's load — held so it is still in flight when the
          // switch lands: the pre-mutation fetch parking the old rows.
          return new Promise<KnowledgeDocRow[]>((resolve) =>
            staleHeld.push(() => resolve(OLD_ROWS)),
          );
        }
        // Extra kb-1 GETs answered with the old rows — unreachable since
        // #402 (the failed switch fires no trailing reload), so one here
        // is caught by the counter pins below.
        return OLD_ROWS;
      },
    });
    render(<BuilderForm {...editProps()} />);
    await waitFor(() => expect(pickerSelect().value).toBe("kb-1"));
    await waitForPickerReady();
    // The switch — the PUT lands; the re-read fails into the banner.
    fireEvent.change(pickerSelect(), { target: { value: "kb-2" } });
    fireEvent.click(screen.getByRole("button", { name: "Switch knowledge base" }));
    await screen.findByText(RE_READ_ERROR);
    expect(screen.queryByText(/Documents in/)).toBeNull();
    // The pre-mutation fetch resolves INSIDE the failed-re-read window:
    // the guard lets it through (no bump ever happened), parking the old
    // rows behind the hidden section.
    await act(async () => {
      staleHeld.splice(0).forEach((release) => release());
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    expect(screen.queryByText("Handbook.pdf")).toBeNull();
    // Retry — the re-read FAILS AGAIN. The banner stays up, the section
    // stays hidden, the parked rows stay parked, and no doc-list fetch
    // fires: the kb-1 counter holds at the mount load alone (the failed
    // switch fires no trailing reload since #402), and kb-2 is never
    // addressed.
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await act(async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    expect(screen.getByText(RE_READ_ERROR)).toBeTruthy();
    expect(screen.queryByText(/Documents in/)).toBeNull();
    expect(screen.queryByText("Handbook.pdf")).toBeNull();
    expect(kb1ListCalls).toBe(1);
    expect(kb2ListCalls).toBe(0);
    // Retry again — this re-read LANDS on the new attachment: the section
    // re-syncs exactly as the #390 test pins it.
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText(/Documents in Wiki/);
    expect(screen.queryByText("Handbook.pdf")).toBeNull();
    expect(kb1ListCalls).toBe(1);
    expect(kb2ListCalls).toBe(1);
    expect(screen.queryByText("Wiki page.md")).toBeNull();
    await act(async () => {
      freshHeld.splice(0).forEach((release) => release());
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    expect(screen.getByText("Wiki page.md")).toBeTruthy();
    expect(screen.queryByText("Handbook.pdf")).toBeNull();
  });

  it("the retry's landed re-read wipes the parked doc-list ERROR too — a pre-mutation fetch's stale failure never renders under the retried attachment (#390)", async () => {
    // The rows flavor of the reveal-commit wipe is pinned above; this is
    // the error flavor: the same window, but the pre-mutation fetch
    // resolves NON-OK — the guard lets it through (no bump ever fired)
    // and it parks its failure in the doc-list error state behind the
    // hidden section. The retry's landed re-read resets BOTH writes in
    // the same commit that reveals the live view: no stale error banner
    // may flash under the new attachment while the fresh load is in
    // flight, and the fresh load's own answer then renders.
    const OLD_ROWS = [kbRow({ id: "old-1", name: "Handbook.pdf" })];
    const NEW_ROWS = [kbRow({ id: "new-1", name: "Wiki page.md" })];
    const staleHeld: Array<() => void> = [];
    const freshHeld: Array<() => void> = [];
    let kb1ListCalls = 0;
    let kb2ListCalls = 0;
    const STALE_ERROR = "old corpus unavailable";
    const RE_READ_ERROR =
      "The agent builder is unavailable right now — please try again shortly.";
    stubKnowledgeFetch({
      kbs: () => [KB_ONE, KB_TWO],
      attachmentResults: [
        { ok: true, status: 200, body: { kb: KB_ONE, canCurate: true } },
        // The switch's re-read fails AFTER the PUT landed — the banner.
        { ok: false, status: 502, body: { error: RE_READ_ERROR } },
        // The Retry's re-read lands on the NEW attachment.
        { ok: true, status: 200, body: { kb: KB_TWO, canCurate: true } },
      ],
      list: (kbId) => {
        if (kbId === "kb-2") {
          kb2ListCalls += 1;
          // The retry's reload — held so the assertion observes the reveal
          // commit's loading state before the fresh rows land.
          return new Promise<KnowledgeDocRow[]>((resolve) =>
            freshHeld.push(() => resolve(NEW_ROWS)),
          );
        }
        kb1ListCalls += 1;
        if (kb1ListCalls === 1) {
          // The mount's load — held, and answers NON-OK when finally
          // released: the stale failure parked inside the window.
          return new Promise<{ status: number; body: unknown }>((resolve) =>
            staleHeld.push(() => resolve({ status: 500, body: { error: STALE_ERROR } })),
          );
        }
        // Extra kb-1 GETs answered with the old rows — unreachable since
        // #402 (the failed switch fires no trailing reload), so one here
        // is caught by the counter pin below.
        return OLD_ROWS;
      },
    });
    render(<BuilderForm {...editProps()} />);
    await waitFor(() => expect(pickerSelect().value).toBe("kb-1"));
    await waitForPickerReady();
    // The switch — the PUT lands; the re-read fails into the banner.
    fireEvent.change(pickerSelect(), { target: { value: "kb-2" } });
    fireEvent.click(screen.getByRole("button", { name: "Switch knowledge base" }));
    await screen.findByText(RE_READ_ERROR);
    expect(screen.queryByText(/Documents in/)).toBeNull();
    // NOW the pre-mutation fetch resolves NON-OK inside the window: the
    // guard lets it through, parking its error behind the hidden section
    // — since #402 it is the last write the retry's landed re-read has
    // to wipe.
    await act(async () => {
      staleHeld.splice(0).forEach((release) => release());
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    // Retry — the re-read lands on the NEW attachment and the section
    // re-renders: the wipe covers the parked ERROR the same way it covers
    // the parked rows — no stale error banner under the new attachment.
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText(/Documents in Wiki/);
    expect(screen.queryByText(STALE_ERROR)).toBeNull();
    expect(screen.queryByText(/Failed to load the document list/)).toBeNull();
    expect(screen.queryByText("Handbook.pdf")).toBeNull();
    // The reload is in flight for the NEW KB (held) — rows and error are
    // both wiped, so the doc list renders nothing under the header.
    expect(kb1ListCalls).toBe(1);
    expect(kb2ListCalls).toBe(1);
    expect(screen.queryByText("Wiki page.md")).toBeNull();
    await act(async () => {
      freshHeld.splice(0).forEach((release) => release());
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    expect(screen.getByText("Wiki page.md")).toBeTruthy();
    expect(screen.queryByText(STALE_ERROR)).toBeNull();
  });

  it("the attachment Retry disables while its re-read is in flight — a double-click fires no duplicate re-read (#401)", async () => {
    // The catalog banner's Retry carries an in-flight flag
    // (`retryingCatalog`); the attachment banner's Retry mirrors it:
    // while the re-read is held the button renders disabled reading
    // "Retrying…", a second click during the hold fires nothing, and
    // once the re-read settles the button re-enables — pinned on the
    // failing arm, the only arm that leaves the button rendered (a
    // landed re-read re-renders the live view and unmounts it).
    const RE_READ_ERROR =
      "The agent builder is unavailable right now — please try again shortly.";
    const reReadHeld: Array<() => void> = [];
    const { fetchMock } = stubKnowledgeFetch({
      kbs: () => [KB_ONE],
      attachmentResults: [
        // The mount's read fails into the banner.
        { ok: false, status: 502, body: { error: RE_READ_ERROR } },
        // The Retry's re-read — held in flight via the second gate, and
        // failing once released: the banner stays up, so the re-enabled
        // button is still rendered to observe.
        { ok: false, status: 502, body: { error: RE_READ_ERROR } },
        // A further Retry's re-read LANDS: the flag doesn't wedge the
        // button — the section re-renders and the banner goes away.
        { ok: true, status: 200, body: { kb: KB_ONE, canCurate: true } },
      ],
      attachmentGates: [
        // The mount's read answers immediately; the RETRY's re-read is
        // the held one.
        async () => {},
        () => new Promise<void>((resolve) => reReadHeld.push(resolve)),
      ],
    });
    const attachmentGetCalls = () =>
      fetchMock.mock.calls.filter(
        (c) =>
          String(c[0]).endsWith("/knowledge/attachment") &&
          (c[1]?.method ?? "GET") === "GET",
      ).length;
    render(<BuilderForm {...editProps()} />);
    await screen.findByText(RE_READ_ERROR);
    expect(attachmentGetCalls()).toBe(1);
    // Retry — the re-read goes in flight: the button flips to the
    // disabled "Retrying…" posture.
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    const retrying = screen.getByRole("button", {
      name: "Retrying…",
    }) as HTMLButtonElement;
    expect(retrying.disabled).toBe(true);
    expect(attachmentGetCalls()).toBe(2);
    // The double-click: the disabled button fires no second re-read.
    fireEvent.click(retrying);
    expect(attachmentGetCalls()).toBe(2);
    // The held re-read settles (fails again) — the banner stays up and
    // the button re-enables with its label restored.
    await act(async () => {
      reReadHeld.splice(0).forEach((release) => release());
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    const reEnabled = screen.getByRole("button", {
      name: "Retry",
    }) as HTMLButtonElement;
    expect(reEnabled.disabled).toBe(false);
    expect(screen.getByText(RE_READ_ERROR)).toBeTruthy();
    // A further Retry's re-read lands: the live view replaces the banner
    // — the flag re-arms, it doesn't wedge the button.
    fireEvent.click(reEnabled);
    await screen.findByText(/Documents in Docs/);
    expect(screen.queryByText(RE_READ_ERROR)).toBeNull();
  });

  it("the capability Retry disables while its read is in flight — a double-click fires no duplicate capability GET (#405)", async () => {
    // The attachment banner's Retry carries an in-flight flag
    // (`retryingAttachment`); the capability banner's Retry mirrors it:
    // while the read is held the button renders disabled reading
    // "Retrying…", a second click during the hold fires nothing, and
    // once the read settles the button re-enables — pinned on the
    // failing arm, the only arm that leaves the button rendered (a
    // landed read re-renders the live view and unmounts it).
    const CAPABILITY_ERROR =
      "The agent builder is unavailable right now — please try again shortly.";
    const readHeld: Array<() => void> = [];
    const { fetchMock } = stubKnowledgeFetch({
      kbs: () => [KB_ONE],
      capabilityResults: [
        // The mount's read fails into the banner.
        { ok: false, status: 502, body: { error: CAPABILITY_ERROR } },
        // The Retry's read — held in flight via the second gate, and
        // failing once released: the banner stays up, so the re-enabled
        // button is still rendered to observe.
        { ok: false, status: 502, body: { error: CAPABILITY_ERROR } },
        // A further Retry's read LANDS: the flag doesn't wedge the
        // button — the section re-renders and the banner goes away.
        { ok: true, status: 200, body: KB_ENABLED },
      ],
      capabilityGates: [
        // The mount's read answers immediately; the RETRY's read is
        // the held one.
        async () => {},
        () => new Promise<void>((resolve) => readHeld.push(resolve)),
      ],
    });
    const capabilityGetCalls = () =>
      fetchMock.mock.calls.filter(
        (c) =>
          String(c[0]).endsWith("/knowledge/config") &&
          (c[1]?.method ?? "GET") === "GET",
      ).length;
    render(<BuilderForm {...editProps()} />);
    await screen.findByText(CAPABILITY_ERROR);
    expect(capabilityGetCalls()).toBe(1);
    // Retry — the read goes in flight: the button flips to the
    // disabled "Retrying…" posture.
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    const retrying = screen.getByRole("button", {
      name: "Retrying…",
    }) as HTMLButtonElement;
    expect(retrying.disabled).toBe(true);
    expect(capabilityGetCalls()).toBe(2);
    // The double-click: the disabled button fires no second read.
    fireEvent.click(retrying);
    expect(capabilityGetCalls()).toBe(2);
    // The held read settles (fails again) — the banner stays up and
    // the button re-enables with its label restored.
    await act(async () => {
      readHeld.splice(0).forEach((release) => release());
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    const reEnabled = screen.getByRole("button", {
      name: "Retry",
    }) as HTMLButtonElement;
    expect(reEnabled.disabled).toBe(false);
    expect(screen.getByText(CAPABILITY_ERROR)).toBeTruthy();
    // A further Retry's read lands: the live view replaces the banner
    // — the flag re-arms, it doesn't wedge the button.
    fireEvent.click(reEnabled);
    await screen.findByLabelText("Knowledge base");
    expect(screen.queryByText(CAPABILITY_ERROR)).toBeNull();
  });

  it("a landed upload schedules one delayed re-fetch (the row insert races the 202)", async () => {
    // The service writes the contents row AFTER the 202 — the immediate
    // list load can see no new row, and with no OTHER row processing the
    // poll never engages. The delayed re-fetch closes that gap.
    vi.useFakeTimers();
    let listCalls = 0;
    stubKnowledgeFetch({
      attached: () => KB_ONE,
      list: () => {
        listCalls += 1;
        return [];
      },
      postResults: [{ ok: true, status: 202, body: { id: "c1", name: "d", status: "processing" } }],
    });
    render(<BuilderForm {...editProps()} />);
    for (let i = 0; i < 14; i++) await vi.advanceTimersByTimeAsync(1);
    const afterInitialLoad = listCalls;
    const input = screen.getByLabelText("Upload files") as HTMLInputElement;
    const file = new File(["x"], "a.md", { type: "text/markdown" });
    fireEvent.change(input, { target: { files: [file] } });
    // Upload + the immediate refresh after it.
    for (let i = 0; i < 8; i++) await vi.advanceTimersByTimeAsync(1);
    const afterImmediate = listCalls;
    expect(afterImmediate).toBeGreaterThan(afterInitialLoad);
    // …and exactly ONE delayed re-fetch (replaced-not-stacked: two would
    // mean the rapid-fire scheduling stacked timers), which stops after.
    await vi.advanceTimersByTimeAsync(KB_POLL_MS + 50);
    const afterDelayed = listCalls;
    expect(afterDelayed).toBe(afterImmediate + 1);
    await vi.advanceTimersByTimeAsync(KB_POLL_MS * 2);
    expect(listCalls).toBe(afterDelayed);
  });

  it("a file batch that stops at a failing file still shows the files that landed", async () => {
    let listCalls = 0;
    stubKnowledgeFetch({
      attached: () => KB_ONE,
      list: () => {
        listCalls += 1;
        return [kbRow()];
      },
      postResults: [
        { ok: true, status: 202, body: { id: "c1", name: "d1", status: "processing" } },
        { ok: false, status: 400, body: { error: "Unsupported format" } },
      ],
    });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText("Handbook.pdf");
    const input = screen.getByLabelText("Upload files") as HTMLInputElement;
    const files = [
      new File(["a"], "a.md", { type: "text/markdown" }),
      // Passes the client check (extension+size) — the ROUTE 400s it, the
      // shape the batch-stop path actually covers.
      new File(["b"], "b.pdf", { type: "application/pdf" }),
    ];
    fireEvent.change(input, { target: { files } });
    // The batch stopped at file 2 — but file 1 LANDED, so the list still
    // refreshes (unconditional) instead of leaving file 1 invisible.
    await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(2));
    expect(screen.getByText(/Unsupported format/)).toBeTruthy();
    // A plain route error carries no structured code — no Manage keys
    // link may ride it (#485).
    expect(screen.queryByRole("link", { name: "Manage keys →" })).toBeNull();
  });

  it("a key-gate 400 carries the Manage keys link to /app/credentials; a later client-side failure clears it (#485)", async () => {
    stubKnowledgeFetch({
      attached: () => KB_ONE,
      list: () => [kbRow()],
      postResults: [
        {
          ok: false,
          status: 400,
          body: {
            error: "This knowledge base embeds with your own OpenAI key — connect one in API keys and try again.",
            code: "KB_EMBEDDING_KEY_MISSING",
          },
        },
      ],
    });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText("Handbook.pdf");
    const input = screen.getByLabelText("Upload files") as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File(["a"], "a.md", { type: "text/markdown" })] },
    });
    await waitFor(() =>
      expect(screen.getByText(/embeds with your own OpenAI key/)).toBeTruthy(),
    );
    expect(screen.getByRole("link", { name: "Manage keys →" }).getAttribute("href")).toBe("/app/credentials");

    // A client-side validation failure (a refused extension — no fetch
    // fires) replaces the message — the link must not survive it.
    fireEvent.change(input, { target: { files: [new File(["b"], "b.exe")] } });
    await waitFor(() =>
      expect(screen.getByText(/isn't a supported format/)).toBeTruthy(),
    );
    expect(screen.queryByRole("link", { name: "Manage keys →" })).toBeNull();
  });

  it("create mode's only error-bearing KB flows (no upload surface there) stay link-free: a failed staged attach renders the plain message (#485)", async () => {
    // Create mode has NO upload surface (curation lives on the KB page),
    // so its banner spots can never receive the key-gate code — only the
    // flag-less attach/delete errors. This pins the create-mode spot's
    // suffix staying flag-gated: a plain staged-attach failure shows the
    // message with no Manage keys link.
    const onSaved = vi.fn();
    stubKnowledgeFetch({
      kbs: () => [KB_ONE],
      putAttachResults: [
        { ok: false, status: 503, body: { error: "Couldn't update this agent's knowledge — please try again." } },
      ],
    });
    render(
      <BuilderForm
        {...builderProps({ mode: "create", agentId: undefined, onSaved })}
      />,
    );
    await waitFor(() => expect(pickerSelect().value).toBe(""));
    await waitForPickerReady();
    fireEvent.change(pickerSelect(), { target: { value: "kb-1" } });
    fillRequiredCreateFields();
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    await screen.findByText(/please try again/);
    expect(screen.queryByRole("link", { name: "Manage keys →" })).toBeNull();
  });
  it("the picker disables while an upload batch is in flight — no switch can redirect the remaining files (#385)", async () => {
    // File 1's POST is held mid-batch: the batch is in flight, so the
    // picker must refuse interaction until it drains (the upload helper
    // re-reads the KB id per call — a switch here would send files 2..n
    // to the NEW KB). The released batch completes on the KB it started.
    const held: Array<() => void> = [];
    const { postContentCalls } = stubKnowledgeFetch({
      attached: () => KB_ONE,
      list: () => [],
      postResults: [
        { ok: true, status: 202, body: { id: "c1", name: "d1", status: "processing" } },
        { ok: true, status: 202, body: { id: "c2", name: "d2", status: "processing" } },
      ],
      postGates: [() => new Promise<void>((resolve) => held.push(resolve))],
    });
    render(<BuilderForm {...editProps()} />);
    await waitForPickerReady();
    const input = screen.getByLabelText("Upload files") as HTMLInputElement;
    fireEvent.change(input, {
      target: {
        files: [
          new File(["a"], "a.md", { type: "text/markdown" }),
          new File(["b"], "b.md", { type: "text/markdown" }),
        ],
      },
    });
    await waitFor(() => expect(postContentCalls).toEqual(["/api/kb/kb-1/content"]));
    expect(pickerSelect().disabled).toBe(true);
    held.splice(0).forEach((release) => release());
    await waitFor(() => expect(postContentCalls).toHaveLength(2));
    expect(postContentCalls[1]).toBe("/api/kb/kb-1/content");
    await waitFor(() => expect(pickerSelect().disabled).toBe(false));
  });

  it("a service-rejected upload renders the builder's honest no-retry copy — never refresh/retry advice (#285)", async () => {
    // The copy's selection (form-body 4xx) and the route passthrough are
    // pinned in lib/agents/builder.test.ts and the KB content route's
    // tests; this pins the last hop: the route's error body reaches the
    // author verbatim through the inline alert, so the fallback copy
    // actually surfaces instead of a refresh loop.
    stubKnowledgeFetch({
      attached: () => KB_ONE,
      postResults: [
        {
          ok: false,
          status: 422,
          body: {
            error:
              "The agent builder couldn't accept this upload. Check the file and settings — if they look right, this format may not be supported yet.",
          },
        },
      ],
    });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText("Paste text");
    fireEvent.change(screen.getByLabelText("Pasted text document name"), {
      target: { value: "Notes" },
    });
    fireEvent.change(screen.getByLabelText("Paste text to add as a document"), {
      target: { value: "hello" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add text" }));
    const alert = await screen.findByText(/couldn't accept this upload/);
    expect(alert.textContent).toBe(
      "The agent builder couldn't accept this upload. Check the file and settings — if they look right, this format may not be supported yet.",
    );
    // The decision's negative test at the UI layer: the permanent-
    // rejection message carries no retry advice in any form.
    expect(alert.textContent).not.toMatch(/try again|refresh|retry/i);
  });

  it("a URL upload with Advanced chunk params is refused client-side — inline error, no request (#269)", async () => {
    // The pure check lives in builder-config.test.ts; this pins the
    // URL handler's wiring: the Advanced fields are global state, so a
    // URL row's Add with them set surfaces the inline error BEFORE any
    // request (the fetch stub 500s loudly on POSTs — it must never be hit).
    const { fetchMock } = stubKnowledgeFetch({ attached: () => KB_ONE });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText("Web page");
    fireEvent.click(screen.getByText("Advanced — chunk size and overlap"));
    fireEvent.change(screen.getByLabelText("Chunk size"), { target: { value: "500" } });
    fireEvent.change(screen.getByLabelText("Page URL to add as a document"), {
      target: { value: "https://example.com/doc" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add URL" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("alert").textContent).toContain("URL uploads");
    expect(screen.getByRole("alert").textContent).toContain("Advanced");
    const posts = fetchMock.mock.calls.filter((c) => (c[1]?.method ?? "GET") === "POST");
    expect(posts).toHaveLength(0);
  });

  it("failed rows show the re-upload guidance (no resume)", async () => {
    stubKnowledgeFetch({ attached: () => KB_ONE, list: () => [kbRow({ status: "failed" })] });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText("Failed");
    expect(screen.getByText(/Delete this document and upload it again/)).toBeTruthy();
  });

  it("a failed row shows the captured failure reason (e.g. an expired key)", async () => {
    // The live-demo gap that asked for this: agno stores the classified
    // reason on the row ("authentication (HTTP 401) ... Check the
    // embedder's API key and permissions") and the wire carries it —
    // "Failed" alone left the author guessing.
    stubKnowledgeFetch({
      attached: () => KB_ONE,
      list: () => [
        kbRow({
          status: "failed",
          statusMessage:
            'Embedding failed for "chine" (0 of 1 chunks embedded). Reason: authentication (HTTP 401). Check the embedder\'s API key and permissions.',
        }),
      ],
    });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText("Failed");
    expect(screen.getByText(/authentication \(HTTP 401\)/)).toBeTruthy();
    expect(screen.getByText(/Check the embedder's API key/)).toBeTruthy();
    // The remedy guidance still rides below the reason.
    expect(screen.getByText(/Delete this document and upload it again/)).toBeTruthy();
  });

  it("a partial row shows the captured partial reason (agno's N-of-M status message)", async () => {
    // agno writes a status_message on PARTIAL rows too ("N of M chunks
    // were embedded; Z failed and are not retrievable…") and the wire
    // carries it for every row — "Partial" alone left the author
    // guessing exactly like the failed-row case above.
    stubKnowledgeFetch({
      attached: () => KB_ONE,
      list: () => [
        kbRow({
          status: "partial",
          statusMessage:
            "1 of 3 chunks were embedded; 2 failed and are not retrievable. Re-ingest this content to retry the missing chunks.",
        }),
      ],
    });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText("Partial");
    expect(screen.getByText(/1 of 3 chunks were embedded/)).toBeTruthy();
    expect(screen.getByText(/2 failed and are not retrievable/)).toBeTruthy();
    // The failed remedy never rides a partial row — something was kept
    // (agno's own copy says re-ingest, not delete + re-upload).
    expect(screen.queryByText(/Delete this document and upload it again/)).toBeNull();
  });

  it("a partial row without a captured reason stays the bare chip only", async () => {
    // The wire permits a null statusMessage (agno always writes one on
    // a partial row, but the contract allows absence) — the conditional
    // must not grow an empty block, the same no-empty-line discipline
    // the description second line follows.
    stubKnowledgeFetch({ attached: () => KB_ONE, list: () => [kbRow({ status: "partial" })] });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText("Partial");
    const card = screen.getByText("Handbook.pdf").closest("div.rounded-lg");
    expect(card?.childElementCount).toBe(1);
  });

  it("a doc row renders its description as a second line; a row without one stays single-line", async () => {
    // The #253 wire extension: agno's Content description rides the list
    // payload and renders under the name when a row carries one. The
    // paste-text flow maps name to what the user typed and carries NO
    // description — its row must not grow an empty second line.
    stubKnowledgeFetch({
      attached: () => KB_ONE,
      list: () => [
        kbRow({
          id: "row-desc",
          description: "The team handbook — policies and onboarding.",
        }),
        kbRow({ id: "row-bare", name: "Pasted text" }),
      ],
    });
    render(<BuilderForm {...editProps()} />);
    await screen.findByText("The team handbook — policies and onboarding.");
    // Structural pin: the described row's card holds the name/chip/size/
    // date line PLUS the description line; the bare row's card holds the
    // one line alone.
    const describedCard = screen
      .getByText("Handbook.pdf")
      .closest("div.rounded-lg");
    const bareCard = screen.getByText("Pasted text").closest("div.rounded-lg");
    expect(describedCard?.childElementCount).toBe(2);
    expect(bareCard?.childElementCount).toBe(1);
  });
});

/* ---------------------------------------------------------------------- */
/* The edit-panel delete-confirm dialog (#501) — the styled ask shared      */
/* with the /agents row action's dialog (#484), extracted to                */
/* components/delete-confirm-dialog.tsx. The copy is single-sourced         */
/* (buildAgentDeleteConfirmMessage — asserted via the function itself, so   */
/* a forked render fails); the blast-radius branch rides the parent's       */
/* #414 publishListing prop.                                                */
/* ------------------------------------------------------------------------ */

describe("BuilderForm — the edit-panel delete-confirm dialog (#501)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("a LIVE listing shows the Removed-tombstone warning; the dialog's Delete fires the DELETE once and calls onDeleted", async () => {
    // Deleting a published builder agent auto-unpublishes its listing
    // (#416) and tombstones every installer's copy into the Removed
    // state (#481) — the dialog must say so, from the parent's #414
    // publish-state read (the publishListing prop; the form never
    // fetches a listing itself).
    const { agentDeleteCalls } = stubKnowledgeFetch({
      attached: () => KB_ONE,
      list: () => [kbRow()],
    });
    const onDeleted = vi.fn();
    render(
      <BuilderForm {...editProps({ publishListing: liveListing(), onDeleted })} />,
    );
    await screen.findByText("Handbook.pdf");
    fireEvent.click(screen.getByRole("button", { name: "Delete agent" }));
    const dialog = await screen.findByRole("dialog");
    // The dialog renders the single-sourced message verbatim — with the
    // #481-reconciled blast radius (tombstoned into Removed, not
    // "paused"), exactly the message the old native confirm composed.
    expect(
      within(dialog).getByText(
        buildAgentDeleteConfirmMessage("Knowledge agent", {
          liveCatalogListing: true,
        }),
      ),
    ).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(agentDeleteCalls).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(agentDeleteCalls).toHaveLength(1));
    expect(agentDeleteCalls[0]).toBe("/api/agents/builder/b9");
    expect(onDeleted).toHaveBeenCalledTimes(1);
    // One click, one DELETE — and the dialog closed on the success.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("no listing (null) or an unknown state shows only the base copy; Cancel dismisses without deleting (#432)", async () => {
    // A never-published (or already-unpublished) agent's delete touches
    // no installers, and an unknown state must never claim a live
    // listing — both get the base message alone.
    const { agentDeleteCalls } = stubKnowledgeFetch({
      attached: () => KB_ONE,
      list: () => [kbRow()],
    });
    const view = render(<BuilderForm {...editProps({ publishListing: null })} />);
    await screen.findByText("Handbook.pdf");
    fireEvent.click(screen.getByRole("button", { name: "Delete agent" }));
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText(
        buildAgentDeleteConfirmMessage("Knowledge agent", {
          liveCatalogListing: false,
        }),
      ),
    ).toBeTruthy();
    // ONLY the base line — the blast radius must never render on a
    // no-listing state.
    expect(within(dialog).queryByText(/removed state/)).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(agentDeleteCalls).toHaveLength(0);

    // The unknown state — no prop at all (the read in flight/failed) —
    // composes the same plain ask.
    view.rerender(<BuilderForm {...editProps()} />);
    fireEvent.click(screen.getByRole("button", { name: "Delete agent" }));
    const unknownDialog = await screen.findByRole("dialog");
    expect(
      within(unknownDialog).getByText(
        buildAgentDeleteConfirmMessage("Knowledge agent", {
          liveCatalogListing: false,
        }),
      ),
    ).toBeTruthy();
    expect(within(unknownDialog).queryByText(/removed state/)).toBeNull();
    expect(agentDeleteCalls).toHaveLength(0);
  });

  it("Escape dismisses the confirm without deleting", async () => {
    const { agentDeleteCalls } = stubKnowledgeFetch({
      attached: () => KB_ONE,
      list: () => [kbRow()],
    });
    const onDeleted = vi.fn();
    render(<BuilderForm {...editProps({ onDeleted })} />);
    await screen.findByText("Handbook.pdf");
    fireEvent.click(screen.getByRole("button", { name: "Delete agent" }));
    await screen.findByRole("dialog");
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(agentDeleteCalls).toHaveLength(0);
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it("an in-flight DELETE locks the dialog: no second delete, no mid-flight cancel", async () => {
    const { fetchMock } = stubKnowledgeFetch({
      attached: () => KB_ONE,
      list: () => [kbRow()],
    });
    const onDeleted = vi.fn();
    render(<BuilderForm {...editProps({ publishListing: liveListing(), onDeleted })} />);
    await screen.findByText("Handbook.pdf");
    fireEvent.click(screen.getByRole("button", { name: "Delete agent" }));
    const askDialog = await screen.findByRole("dialog");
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
        url === "/api/agents/builder/b9" &&
        (init?.method ?? "GET") === "DELETE"
      ) {
        return new Promise<typeof okRes>((resolve) => {
          resolveDelete = resolve;
        });
      }
      const base = fetchMock.getMockImplementation();
      return base ? base(input, init) : Promise.resolve(okRes);
    });
    const confirmButton = within(askDialog).getByRole("button", { name: "Delete" });
    fireEvent.click(confirmButton);
    // While the DELETE is in flight: the busy posture — the confirm
    // button flips to "Deleting…" and both buttons disable — and a
    // second click plus an Escape both no-op, so the delete fires
    // exactly once and the dialog cannot be dismissed mid-flight.
    await waitFor(() =>
      expect(
        within(askDialog).getByRole("button", { name: "Deleting…" }),
      ).toBeTruthy(),
    );
    const cancelButton = within(askDialog).getByRole("button", {
      name: "Cancel",
    }) as HTMLButtonElement;
    expect(cancelButton.disabled).toBe(true);
    fireEvent.click(within(askDialog).getByRole("button", { name: "Deleting…" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeTruthy();
    expect(onDeleted).not.toHaveBeenCalled();
    resolveDelete(okRes);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onDeleted).toHaveBeenCalledTimes(1);
  });

  it("a failed delete surfaces the route's error on the form's banner and closes the dialog (the page's close-on-any-outcome posture)", async () => {
    const { agentDeleteCalls } = stubKnowledgeFetch({
      attached: () => KB_ONE,
      list: () => [kbRow()],
      agentDeleteResult: {
        ok: false,
        status: 502,
        body: { error: "The agent builder is unavailable right now — please try again shortly." },
      },
    });
    const onDeleted = vi.fn();
    render(<BuilderForm {...editProps({ onDeleted })} />);
    await screen.findByText("Handbook.pdf");
    fireEvent.click(screen.getByRole("button", { name: "Delete agent" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("please try again shortly");
    // The dialog closed on the failure too — the error is visible on the
    // form's banner behind it, and no success callback fired.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(agentDeleteCalls).toHaveLength(1);
    expect(onDeleted).not.toHaveBeenCalled();
  });
});
