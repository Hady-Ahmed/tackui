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
import { FREE_ROUTER_MODEL, FREE_ROUTER_NOTE } from "@/lib/agents/free-router";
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
 * in builder-form.tsx. The pure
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
  default: ({ href, target, children }: { href: string; target?: string; children: ReactNode }) => (
    <a href={href} target={target}>{children}</a>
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
    onOpenChat: () => {},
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

  it("offers the deployment free model and keeps key setup accessible", () => {
    render(<BuilderForm {...builderProps({
      models: [...MODELS, { ...FREE_ROUTER_MODEL, requiresKey: false, platformTier: false, depKey: null }],
    })} />);
    fireEvent.change(providerSelect(), { target: { value: FREE_ROUTER_MODEL.provider } });
    expect(modelSelect().value).toBe(FREE_ROUTER_MODEL.id);
    expect(screen.getByText(FREE_ROUTER_NOTE)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Add API key" }).getAttribute("href")).toBe("/app/credentials");
  });

  it("no keys connected → the default never applies, the select keeps its placeholder", () => {
    render(<BuilderForm {...builderProps()} />);
    expect(providerSelect().value).toBe("");
    expect(modelSelect().value).toBe("");
  });

  it("prefills the starter agent and explains how to set up the only available model", async () => {
    render(<BuilderForm {...builderProps({ startWithPreset: true, models: [MODELS[0]] })} />);
    expect(screen.getByDisplayValue("General Assistant")).toBeTruthy();
    expect(screen.getByLabelText(/^Description/)).toHaveProperty("value", "Helps you plan tasks, draft text, and answer questions.");
    expect(screen.getByLabelText(/^Instructions/)).toHaveProperty("value", expect.stringContaining("Give clear, practical answers."));
    await waitFor(() => expect(modelSelect().value).toBe("gpt-4o-mini"));
    expect(screen.getByText("This model needs your OpenAI API key to chat.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Get an API key from OpenAI" }).getAttribute("href"))
      .toBe("https://platform.openai.com/api-keys");

    fireEvent.click(screen.getByRole("button", { name: "Add OpenAI key" }));
    expect(screen.getByLabelText("OpenAI Api key")).toBeTruthy();
  });

  it("fills blank fields from the preset and lets the user choose among multiple models", () => {
    render(<BuilderForm {...builderProps()} />);
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "My assistant" } });
    fireEvent.click(screen.getByRole("button", { name: "Use starter preset" }));
    expect(screen.getByDisplayValue("My assistant")).toBeTruthy();
    expect(screen.getByLabelText(/^Instructions/)).toHaveProperty("value", expect.stringContaining("Give clear, practical answers."));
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
/* the builder saves edits separately from opening chat.                    */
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

describe("BuilderForm — saving and returning to chat", () => {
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
        const patch = JSON.parse(String(init?.body ?? "{}"));
        patchBodies.push(patch);
        return { ok: true, status: 200, json: async () => ({ ...SAVE_AGENT, ...patch }) };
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

  it("keeps Save changes separate and opens chat without PATCHing an untouched form", async () => {
    const onOpenChat = vi.fn();
    const onSaved = vi.fn();
    const patchBodies = stubEditFetch();
    render(
      <BuilderForm
        {...builderProps({
          mode: "edit",
          agentId: SAVE_AGENT.id,
          credentials: credentialsWith(["openai"]),
          onSaved,
          onOpenChat,
        })}
      />,
    );
    const open = await screen.findByRole<HTMLButtonElement>("button", { name: "Open in chat" });
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save changes" }).disabled).toBe(true);
    fireEvent.click(open);
    expect(onOpenChat).toHaveBeenCalledOnce();
    expect(onSaved).not.toHaveBeenCalled();
    expect(patchBodies).toEqual([]);
  });

  it("offers one Close editor control whether or not the agent has unsaved changes", async () => {
    const onCancel = vi.fn();
    stubEditFetch();
    render(<BuilderForm {...builderProps({ mode: "edit", agentId: SAVE_AGENT.id, onCancel })} />);
    const close = await screen.findByRole("button", { name: "Close editor" });
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "Uncommitted draft" } });
    expect(screen.getByRole("button", { name: "Close editor" })).toBe(close);
    fireEvent.click(close);
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("opens publishing for the saved agent and requires saving draft edits first", async () => {
    const onPublish = vi.fn();
    const patchBodies = stubEditFetch();
    render(<BuilderForm {...builderProps({ mode: "edit", agentId: SAVE_AGENT.id, onPublish })} />);

    const publish = await screen.findByRole<HTMLButtonElement>("button", { name: "Publish to catalog" });
    fireEvent.click(publish);
    expect(onPublish).toHaveBeenCalledOnce();
    expect(patchBodies).toEqual([]);

    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "Uncommitted draft" } });
    expect(publish.disabled).toBe(true);
    fireEvent.click(publish);
    expect(onPublish).toHaveBeenCalledOnce();
  });

  it("saves in place, updates the baseline, and opens chat only on request", async () => {
    const onSaved = vi.fn();
    const onOpenChat = vi.fn();
    const patchBodies = stubEditFetch();
    render(
      <BuilderForm
        {...builderProps({
          mode: "edit",
          agentId: SAVE_AGENT.id,
          credentials: credentialsWith(["openai"]),
          onSaved,
          onOpenChat,
        })}
      />,
    );
    const open = await screen.findByRole<HTMLButtonElement>("button", { name: "Open in chat" });
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "Renamed" } });
    expect(open.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByText("Changes saved");
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ name: "Renamed" }));
    expect(onOpenChat).not.toHaveBeenCalled();
    expect(patchBodies).toEqual([{ name: "Renamed" }]);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save changes" }).disabled).toBe(true);

    fireEvent.change(screen.getByLabelText(/^Description/), { target: { value: "New description" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByText("Changes saved");
    expect(patchBodies).toEqual([{ name: "Renamed" }, { description: "New description" }]);
    fireEvent.click(open);
    expect(onOpenChat).toHaveBeenCalledOnce();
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
    fireEvent.click(screen.getByText("Tools", { selector: "summary span" }));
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
    fireEvent.click(screen.getByText("Tools", { selector: "summary span" }));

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
    fireEvent.click(screen.getByText("Tools", { selector: "summary span" }));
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
    fireEvent.click(screen.getByText("Tools", { selector: "summary span" }));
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
    fireEvent.click(screen.getByText("Tools", { selector: "summary span" }));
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

  it("updates a toolkit's selected tools in bulk, including selections hidden by search", () => {
    render(<BuilderForm {...builderProps({ tools: [
      ...TOOLKIT_TOOLS,
      { ...TOOLKIT_TOOLS[0], name: "tavily_map", label: "Map pages" },
    ] })} />);
    fireEvent.click(screen.getByText("Tools", { selector: "summary span" }));
    fireEvent.click(screen.getByRole("button", { name: "Expand Tavily" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Extract (Tavily)" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Web search (Tavily)" }));
    const bulk = screen.getByRole<HTMLSelectElement>("combobox", { name: "Change permissions for all included Tavily tools" });
    expect(bulk.value).toBe("allow");
    fireEvent.change(screen.getByRole("combobox", { name: "Permission for Extract (Tavily)" }), { target: { value: "ask" } });
    expect(bulk.selectedOptions[0].textContent).toBe("Mixed permissions");

    const search = screen.getByRole("searchbox", { name: "Search tools" });
    fireEvent.change(search, { target: { value: "Extract" } });
    expect(screen.queryByRole("checkbox", { name: "Web search (Tavily)" })).toBeNull();
    expect(bulk.selectedOptions[0].textContent).toBe("Mixed permissions");
    fireEvent.change(bulk, { target: { value: "ask" } });
    expect(bulk.value).toBe("ask");
    fireEvent.change(search, { target: { value: "" } });
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Permission for Web search (Tavily)" }).value).toBe("ask");
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Map pages" }).checked).toBe(false);
  });

  it("keeps the full connector name visible and puts its one bulk permission control inside Tools", async () => {
    const connectorName = "context7-docs-server";
    const connectorUrl = "https://mcp.context7.com/mcp";
    vi.stubGlobal("fetch", vi.fn().mockImplementation((url: string) => Promise.resolve(Response.json(
      url.endsWith("/tools") ? { tools: [{ name: "search_docs" }] } : {},
    ))));
    render(
      <BuilderForm
        {...builderProps({
          connectors: [
            {
              id: "c1",
              name: connectorName,
              url: connectorUrl,
              hasToken: true,
              approvedName: "Context7 docs",
              tokenUndecryptable: false,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        })}
      />,
    );
    const summary = screen.getByText("MCP servers", { selector: "summary span" }).closest("summary")!;
    expect(summary.closest("details")?.open).toBe(false);
    expect(summary.textContent).toContain("0 selected");
    fireEvent.click(summary);
    fireEvent.click(screen.getByRole("checkbox", { name: new RegExp(connectorName) }));
    expect(summary.textContent).toContain("1 selected");
    expect(screen.queryByRole("combobox", { name: `Permission for ${connectorName}` })).toBeNull();
    const disclosure = screen.getByLabelText(`Review ${connectorName} tools`).closest("details")!;
    await act(async () => { disclosure.open = true; });
    const bulk = screen.getByRole<HTMLSelectElement>("combobox", { name: `Change permissions for all included ${connectorName} tools` });
    const toolPermission = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Permission for search_docs" });
    expect(toolPermission.value).toBe("allow");
    expect(bulk.value).toBe("allow");
    fireEvent.change(bulk, { target: { value: "ask" } });
    expect(bulk.value).toBe("ask");
    expect(toolPermission.value).toBe("ask");
    const name = screen.getByText(connectorName);
    const url = screen.getByText(connectorUrl);
    const row = name.closest("label")!;
    expect(row.textContent).toContain("Workspace token saved");
    expect(row.textContent).not.toContain("Approved for catalog");
    // The name sits in a flex line beside its token chip and wraps rather
    // than ellipsizing (a truncated slug is exactly the unreadable state
    // #619 fixes); the URL is a block beneath it.
    expect(name.className).toContain("break-all");
    expect(name.textContent).toBe(connectorName);
    expect(name.parentElement?.className).toContain("flex");
    expect(url.className).toContain("block");
    expect(url.className).toContain("truncate");
    expect(url.textContent).toBe(connectorUrl);

  });
});

/* ---------------------------------------------------------------------- */
/* Knowledge section (#236 → picker + live view) — capability gating,       */
/* attachment lifecycle, document summary, polling, and key badge.        */
/* cases live in builder-config.test.ts; this file covers what a pure       */
/* function can't: the fetch wiring per state, the picker's attach/switch/  */
/* detach calls, the staged create-mode attach, the poll loop's start/stop, */
/* and the confirm gate.                                                    */
/* ------------------------------------------------------------------------ */

const KB_AGENT: PublicAgent = {
  id: "b9",
  name: "Knowledge agent",
  description: "Answers questions from its knowledge base.",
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
   *  patchResults). Absent or exhausted entries fall through to the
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
   *  (consumed per call) — holding one stages the switch
   *  window: the re-read is in flight while the picker still shows the
   *  OLD attachment. */
  attachmentGates?: Array<() => Promise<void>>;
  createResult?: { status: number; body: unknown };
  patchResults?: Array<{ status: number; body: unknown }>;
  /** DELETE /api/agents/builder/b9 — the edit-panel delete-confirm's
   *  canned result (#501: the dialog's confirmed round-trip). */
  agentDeleteResult?: { ok: boolean; status: number; body: unknown };
};

/**
 * A URL-dispatching fetch stub for the knowledge loads: the agent GET,
 * the capability proxies (the per-agent route in edit mode, the
 * deployment-level route in create mode — both end in /knowledge/config),
 * the saved attachment (GET …/knowledge/attachment),
 * the org KB list and document summary GET, the create
 * flow's POST /api/agents/builder, and the edit-panel delete-confirm's
 * DELETE /api/agents/builder/b9 (#501). Unguarded POSTs 500 loudly — only
 * tests that pass the matching results exercise them.
 */
function stubKnowledgeFetch(options: KbFetchOptions) {
  const createCalls: unknown[] = [];
  const patchCalls: unknown[] = [];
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
    if (url.endsWith("/knowledge/attachment") && method === "GET") {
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
    if (url === "/api/kb") {
      if (options.kbListError) {
        return jsonRes(options.kbListError.body, options.kbListError.status);
      }
      return jsonRes(options.kbs?.() ?? []);
    }
    const listRoute = url.match(/^\/api\/kb\/([^/]+)\/content$/);
    if (listRoute && method === "GET") {
      const out = await (options.list?.(decodeURIComponent(listRoute[1]!)) ?? []);
      if (Array.isArray(out)) return jsonRes(out);
      // A {status, body} return stages the raw response verbatim — the
      // stale NON-OK resolution the generation guard must swallow.
      return jsonRes(out.body ?? {}, out.status);
    }
    if (url === "/api/agents/builder" && method === "POST") {
      createCalls.push(JSON.parse(String(init?.body)));
      const result = options.createResult ?? { status: 201, body: CREATED_AGENT };
      return jsonRes(result.body, result.status);
    }
    if (url === `/api/agents/builder/${KB_AGENT.id}` && method === "PATCH") {
      const body = JSON.parse(String(init?.body));
      patchCalls.push(body);
      const result = options.patchResults?.[patchCalls.length - 1];
      if (result) return jsonRes(result.body, result.status);
      return jsonRes({ ...KB_AGENT, name: body.name ?? KB_AGENT.name, description: body.description ?? KB_AGENT.description });
    }
    if (url === `/api/agents/builder/${KB_AGENT.id}` && method === "DELETE") {
      // The edit-panel delete's confirmed round-trip (#501) — the
      // dialog's confirmDelete.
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
  return { fetchMock, patchCalls, createCalls, agentDeleteCalls };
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
 * sleep-based: the picker enables when the list is available.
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

  it("shows a selected base's count and document link before sending one create request", async () => {
    const onSaved = vi.fn();
    const { createCalls, fetchMock } = stubKnowledgeFetch({ kbs: () => [KB_ONE, KB_TWO], list: () => [kbRow()] });
    render(<BuilderForm {...builderProps({ mode: "create", agentId: undefined, onSaved })} />);
    await waitForPickerReady();
    expect(screen.getByRole("link", { name: "Create a knowledge base →" }).getAttribute("href")).toBe("/knowledge");
    fireEvent.change(pickerSelect(), { target: { value: "kb-1" } });

    await screen.findByText("This agent will use the selected knowledge base after you save.");
    await screen.findByText("1 document");
    expect(screen.getByRole("link", { name: "Manage documents" }).getAttribute("href")).toBe("/knowledge?kb=kb-1");
    expect(createCalls).toEqual([]);

    fillRequiredCreateFields();
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(createCalls).toEqual([expect.objectContaining({ name: "New agent", knowledgeBaseId: "kb-1" })]);
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/knowledge/attachment"))).toBe(false);
  });

  it("keeps the selected base and the form draft when creation fails", async () => {
    const onSaved = vi.fn();
    const { createCalls } = stubKnowledgeFetch({
      kbs: () => [KB_ONE, KB_TWO],
      createResult: { status: 404, body: { error: "Knowledge base not found." } },
    });
    render(<BuilderForm {...builderProps({ mode: "create", agentId: undefined, onSaved })} />);
    await waitForPickerReady();
    fireEvent.change(pickerSelect(), { target: { value: "kb-1" } });
    fillRequiredCreateFields();
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    await screen.findByText("Knowledge base not found.");
    expect(pickerSelect().value).toBe("kb-1");
    expect((screen.getByLabelText(/^Name/) as HTMLInputElement).value).toBe("New agent");
    expect(createCalls).toHaveLength(1);
    expect(onSaved).not.toHaveBeenCalled();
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

  it.each([true, false])("shows an attached document count and links directly to its base (curatable: %s)", async (canCurate) => {
    stubKnowledgeFetch({
      kbs: () => [KB_ONE, KB_TWO],
      attached: () => KB_ONE,
      canCurate,
      list: () => [kbRow()],
    });
    render(<BuilderForm {...editProps()} />);
    const documents = await screen.findByRole("link", { name: canCurate ? "Manage documents" : "View documents" });
    await screen.findByText("1 document");
    expect(documents.getAttribute("href")).toBe("/knowledge?kb=kb-1");
    expect(documents.getAttribute("target")).toBe("_blank");
    expect(pickerSelect().value).toBe("kb-1");
    expect(screen.queryByLabelText("Upload files")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Delete$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Detach knowledge base" })).toBeNull();
    expect(screen.getByText(/Needs your OpenAI key/)).toBeTruthy();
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
    expect(screen.queryByText("1 document")).toBeNull();
    expect(screen.queryByLabelText("Upload files")).toBeNull();
    expect(screen.queryByLabelText("Knowledge base")).toBeNull();
  });

  it.each([
    ["attach", null, "kb-1"],
    ["switch", "kb-1", "kb-2"],
    ["detach", "kb-1", ""],
  ])("applies %s with the other form edits on Save changes", async (_, previous, next) => {
    const { patchCalls, fetchMock } = stubKnowledgeFetch({
      kbs: () => [KB_ONE, KB_TWO],
      attached: () => previous ? KB_ONE : null,
    });
    render(<BuilderForm {...editProps()} />);
    await waitForPickerReady();
    fireEvent.change(pickerSelect(), { target: { value: next } });
    expect(patchCalls).toEqual([]);
    fireEvent.change(screen.getByLabelText(/^Description/), { target: { value: "Edited description" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByText("Changes saved");
    expect(patchCalls).toEqual([{
      description: "Edited description",
      knowledgeBase: { id: next || null, expectedId: previous },
    }]);
    expect(pickerSelect().value).toBe(next);
    expect(screen.queryByText(/selected knowledge base after you save|stop using its knowledge base after you save/)).toBeNull();
    expect(fetchMock.mock.calls.filter(([url, request]) =>
      String(url).endsWith("/knowledge/attachment") && request?.method,
    )).toEqual([]);
  });

  it("keeps the pending selection on failure and allows it to be retried", async () => {
    const { patchCalls } = stubKnowledgeFetch({
      kbs: () => [KB_ONE, KB_TWO],
      attached: () => KB_ONE,
      patchResults: [{ status: 503, body: { error: "Please retry the whole save." } }],
    });
    render(<BuilderForm {...editProps()} />);
    await waitForPickerReady();
    fireEvent.change(pickerSelect(), { target: { value: "kb-2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByText("Please retry the whole save.");
    expect(pickerSelect().value).toBe("kb-2");
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByText("Changes saved");
    expect(patchCalls).toEqual(Array(2).fill({ knowledgeBase: { id: "kb-2", expectedId: "kb-1" } }));
  });

  it("requires checking a concurrently changed attachment and keeps the requested selection", async () => {
    let attached: { id: string; name: string } | null = KB_ONE;
    const { patchCalls } = stubKnowledgeFetch({
      kbs: () => [KB_ONE, KB_TWO],
      attached: () => attached,
      patchResults: [{ status: 409, body: { code: "KNOWLEDGE_ATTACHMENT_CHANGED", error: "Attachment changed." } }],
    });
    render(<BuilderForm {...editProps()} />);
    await waitForPickerReady();
    fireEvent.change(pickerSelect(), { target: { value: "kb-2" } });
    attached = null;
    const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save changes" });
    fireEvent.click(save);
    fireEvent.click(await screen.findByRole("button", { name: "Check current attachment" }));
    await screen.findByText(/No knowledge base is currently attached/);
    expect(pickerSelect().value).toBe("kb-2");
    fireEvent.click(save);
    await screen.findByText("Changes saved");
    expect(patchCalls).toEqual([
      { knowledgeBase: { id: "kb-2", expectedId: "kb-1" } },
      { knowledgeBase: { id: "kb-2", expectedId: null } },
    ]);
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
    expect(screen.queryByRole("link", { name: "Manage documents" })).toBeNull();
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
    await screen.findByText("Add OpenAI API key");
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
    await screen.findByText("1 document");
    expect(screen.getByText(/Runs on your OpenAI key/)).toBeTruthy();
    expect(screen.queryByText(/Needs your OpenAI key/)).toBeNull();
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
    expect(afterLoad).toBe(1);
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

  it.each([false, true])("uses the new selection's count and ignores the old response (failed: %s)", async (failure) => {
    let release!: () => void;
    const { patchCalls } = stubKnowledgeFetch({
      kbs: () => [KB_ONE, KB_TWO],
      attached: () => KB_ONE,
      list: (kbId) => kbId === "kb-2"
        ? [kbRow(), kbRow({ id: "additional" })]
        : new Promise((resolve) => {
          release = () => resolve(failure ? { status: 500, body: { error: "Old corpus unavailable" } } : [kbRow()]);
        }),
    });
    render(<BuilderForm {...editProps()} />);
    await waitForPickerReady();
    await waitFor(() => expect(release).toBeTypeOf("function"));
    fireEvent.change(pickerSelect(), { target: { value: "kb-2" } });
    await screen.findByText("2 documents");
    expect(screen.getByRole("link", { name: "Manage documents" }).getAttribute("href")).toBe("/knowledge?kb=kb-2");
    expect(patchCalls).toEqual([]);
    await act(async () => release());
    expect(screen.getByText("2 documents")).toBeTruthy();
    expect(screen.queryByText("1 document")).toBeNull();
    expect(screen.queryByText("Old corpus unavailable")).toBeNull();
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
    await screen.findByRole("link", { name: "Manage documents" });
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
    await screen.findByText("1 document");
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
    await screen.findByText("1 document");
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
    await screen.findByText("1 document");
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
    await screen.findByText("1 document");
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
    await screen.findByText("1 document");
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
