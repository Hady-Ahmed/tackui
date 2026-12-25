// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { PlatformAdmin } from "./platform-admin";

/**
 * The Models & tools page's save-feedback visibility (#631). The Save
 * button sits in a bar that is sticky at the bottom of the viewport while
 * the outcome banners (green notice, amber notes, red error) render at the
 * top of the page — so a save from deep in the catalog has to bring its
 * outcome into view, or the click reads as dead and the 8s notice can
 * expire before the admin scrolls up.
 *
 * fetch is the only boundary: GET returns the catalog, PUT the save reply.
 * jsdom has no layout, so scrollIntoView is stubbed; the assertions pin
 * the call shape (nearest + smooth), not pixels.
 */

const catalog = {
  providers: [
    {
      slug: "openai",
      available: true,
      enabled: true,
      class_name: "OpenAI",
      requires_key: true,
      platform_env_key: "OPENAI_API_KEY",
      env_key_set: true,
      models: [{ id: "gpt-5", attrs: {}, tier: false }],
    },
  ],
  tools: [
    {
      slug: "tavily",
      available: true,
      enabled: false,
      class_name: "TavilyTools",
      label: "Tavily tools",
      functions: ["web_search_using_tavily"],
      credentials: [{ arg: "api_key", dep_key: "tavily_api_key", env: "TAVILY_API_KEY", label: "Api key" }],
      deliverable: true,
    },
    {
      slug: "web",
      available: true,
      enabled: true,
      class_name: "WebTools",
      label: "Web",
      functions: ["search_web"],
      credentials: [],
      deliverable: true,
    },
    {
      slug: "etsy",
      available: true,
      enabled: false,
      class_name: "EtsyTools",
      label: "Etsy",
      functions: ["get_shop"],
      credentials: [{ arg: "keystring", dep_key: "etsy_keystring", env: "ETSY_KEYSTRING", label: "Keystring" }],
      deliverable: true,
      connection: "etsy",
    },
  ],
};

/** Stub the two calls `save()` makes: the PUT, then the post-save GET. */
function stubCatalogFetch(put: { ok: boolean; status?: number; body?: unknown }) {
  const fetchMock = vi.fn(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") {
        return {
          ok: put.ok,
          status: put.status ?? (put.ok ? 200 : 500),
          json: async () => put.body ?? {},
        };
      }
      return { ok: true, status: 200, json: async () => catalog };
    },
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function renderLoaded(section: "models" | "tools" = "tools") {
  render(<PlatformAdmin section={section} />);
  // The first toolkit checkbox only exists once the GET has landed.
  await screen.findByLabelText("Enable Tavily");
}

/** The card that owns a toolkit checkbox — the ToolRow root. */
function toolRow(checkbox: HTMLElement): HTMLElement {
  const row = checkbox.closest("div.rounded-xl");
  if (!row) throw new Error("toolkit row not found");
  return row as HTMLElement;
}

// jsdom has no layout, so scrollIntoView is stubbed for every test — the
// save-feedback suite asserts on it, and the rest would hit a TypeError if
// any banner ever appeared. Never leave it unstubbed for a save test.
const originalScrollIntoView = Element.prototype.scrollIntoView;
const scrollIntoViewMock = vi.fn();
beforeEach(() => {
  scrollIntoViewMock.mockClear();
  Element.prototype.scrollIntoView = scrollIntoViewMock;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Element.prototype.scrollIntoView = originalScrollIntoView;
});

describe("PlatformAdmin — save feedback is brought into view (#631)", () => {
  it("does not scroll on a clean load — there is no feedback to reveal", async () => {
    stubCatalogFetch({ ok: true });
    await renderLoaded();

    expect(scrollIntoViewMock).not.toHaveBeenCalled();
  });

  it("brings the green save confirmation into view after a save (#631)", async () => {
    stubCatalogFetch({ ok: true, body: { warnings: [] } });
    await renderLoaded();
    expect(scrollIntoViewMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText("Enable Tavily"));
    fireEvent.click(screen.getByRole("button", { name: "Save 1 change" }));

    await screen.findByText("Catalog saved.");
    // `nearest` is load-bearing: a notice already on screen must not jerk
    // the page, so only an off-screen outcome scrolls (and then smoothly).
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
    expect(scrollIntoViewMock).toHaveBeenCalledWith({
      block: "nearest",
      behavior: "smooth",
    });
  });

  it("also reveals a failed save's error from deep in the catalog (#631)", async () => {
    stubCatalogFetch({
      ok: false,
      status: 500,
      body: { error: "The platform rejected the catalog." },
    });
    await renderLoaded();

    fireEvent.click(screen.getByLabelText("Enable Tavily"));
    fireEvent.click(screen.getByRole("button", { name: "Save 1 change" }));

    await screen.findByText("The platform rejected the catalog.");
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
    expect(scrollIntoViewMock).toHaveBeenCalledWith({
      block: "nearest",
      behavior: "smooth",
    });
  });
});

const DISABLE_NOTE = "After you save, agents that use Web will lose access to its tools.";

describe("PlatformAdmin — the toolkit disable warning follows the saved state (#632)", () => {
  it("does not warn when a saved-off toolkit is ticked", async () => {
    stubCatalogFetch({ ok: true });
    await renderLoaded();
    const toggle = screen.getByLabelText("Enable Tavily");
    const row = toolRow(toggle);
    expect(within(row).queryByText(DISABLE_NOTE)).toBeNull();

    fireEvent.click(toggle);

    expect((toggle as HTMLInputElement).checked).toBe(true);
    expect(within(row).getByText("Will enable on save")).toBeTruthy();
    // Enabling stops nothing — the warning belongs to the saved-on state.
    expect(within(row).queryByText(DISABLE_NOTE)).toBeNull();
  });

  it("warns only while a saved-on toolkit is unticked, before Save", async () => {
    stubCatalogFetch({ ok: true });
    await renderLoaded();
    const toggle = screen.getByLabelText("Enable Web");
    const row = toolRow(toggle);
    // An enabled row at rest is quiet — the note belongs to the pending
    // disable, not to the enabled state.
    expect(within(row).queryByText(DISABLE_NOTE)).toBeNull();

    fireEvent.click(toggle);

    expect((toggle as HTMLInputElement).checked).toBe(false);
    expect(within(row).getByText("Will disable on save")).toBeTruthy();
    // The pending disable is exactly when the consequence matters, so the
    // note appears until the save lands and the row refreshes as off.
    expect(within(row).getByText(DISABLE_NOTE)).toBeTruthy();

    // Backing out removes the pending change — and the warning with it.
    fireEvent.click(toggle);

    expect((toggle as HTMLInputElement).checked).toBe(true);
    expect(within(row).queryByText(DISABLE_NOTE)).toBeNull();
    expect(within(row).queryByText("Will disable on save")).toBeNull();
  });
});

describe("PlatformAdmin — toolkit browsing and setup", () => {
  it("matches plain-language searches against toolkit functions in either word order", async () => {
    stubCatalogFetch({ ok: true });
    await renderLoaded();

    fireEvent.change(screen.getByRole("searchbox", { name: "Search toolkits" }), { target: { value: "Web search" } });

    expect(screen.getByRole("checkbox", { name: "Enable Tavily" })).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "Enable Web" })).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: "Enable Etsy" })).toBeNull();
    expect(screen.getByText("web_search_using_tavily").closest("details")?.open).toBe(false);
    expect(screen.queryByText("Web search", { exact: true })).toBeNull();
  });

  it("keeps the enabled count and filter tied to the saved state while editing", async () => {
    stubCatalogFetch({ ok: true });
    await renderLoaded();
    fireEvent.click(screen.getByRole("checkbox", { name: "Enable Tavily" }));
    fireEvent.click(screen.getByRole("button", { name: "Enabled" }));

    expect(screen.queryByRole("checkbox", { name: "Enable Tavily" })).toBeNull();
    const web = screen.getByRole("checkbox", { name: "Enable Web" });
    fireEvent.click(web);

    expect(screen.getByRole("heading", { name: /1 of 3 enabled/ })).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "Enable Web" })).toBe(web);
    expect(within(toolRow(web)).getByText("Will disable on save")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(screen.getByText("Will enable on save")).toBeTruthy();
  });

  it("explains keys and connected accounts and keeps raw fields in Details", async () => {
    stubCatalogFetch({ ok: true });
    await renderLoaded();
    expect(screen.getByText("Requires Tavily API key")).toBeTruthy();
    expect(screen.getByText("Requires Etsy connection")).toBeTruthy();
    expect(screen.getByText("TAVILY_API_KEY").closest("details")?.open).toBe(false);
    expect(screen.getByText("etsy_keystring").closest("details")?.open).toBe(false);
  });
});

describe("PlatformAdmin — one catalog section per admin tab (#635)", () => {
  it("shows only the model providers on the Models tab", async () => {
    stubCatalogFetch({ ok: true });
    render(<PlatformAdmin section="models" />);

    const models = await screen.findByRole("heading", { name: /Model providers/ });
    expect(models.closest("section")?.hidden).toBe(false);
    // The other section stays mounted (so drafts survive) but is hidden.
    expect(
      screen
        .getByRole("heading", { name: /Toolkits/, hidden: true })
        .closest("section")?.hidden,
    ).toBe(true);
  });

  it("shows only the toolkits on the Tools tab", async () => {
    stubCatalogFetch({ ok: true });
    await renderLoaded("tools");

    expect(
      screen.getByRole("heading", { name: /Toolkits/ }).closest("section")?.hidden,
    ).toBe(false);
    expect(
      screen
        .getByRole("heading", { name: /Model providers/, hidden: true })
        .closest("section")?.hidden,
    ).toBe(true);
  });

  it("keeps a toolkit draft alive while switching between the two tabs", async () => {
    stubCatalogFetch({ ok: true });
    const { rerender } = render(<PlatformAdmin section="tools" />);

    const toggle = await screen.findByLabelText("Enable Tavily");
    fireEvent.click(toggle);
    expect((toggle as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole("button", { name: "Save 1 change" })).toBeTruthy();

    // Models shows its own section, but the shared save bar still counts
    // the toolkit change — the same component instance owns both drafts.
    rerender(<PlatformAdmin section="models" />);
    expect(
      screen.getByLabelText("Enable Tavily").closest("section")?.hidden,
    ).toBe(true);
    expect(screen.getByRole("button", { name: "Save 1 change" })).toBeTruthy();

    // Back on Tools, the unsaved tick is still there.
    rerender(<PlatformAdmin section="tools" />);
    expect(
      screen.getByLabelText("Enable Tavily").closest("section")?.hidden,
    ).toBe(false);
    expect(
      (screen.getByLabelText("Enable Tavily") as HTMLInputElement).checked,
    ).toBe(true);
    expect(screen.getByRole("button", { name: "Save 1 change" })).toBeTruthy();
  });
});

describe("PlatformAdmin — model setup and tests", () => {
  async function openOpenAI({ keySet = true, probe = {}, lookupError }: {
    keySet?: boolean;
    probe?: { ok?: boolean; reply?: string; detail?: string };
    lookupError?: string;
  } = {}) {
    const provider = {
      ...catalog.providers[0],
      slug: "openai-chat",
      env_key_set: keySet,
      model_lookup: keySet ? "ready" : "missing_key",
      models: [{ id: "gpt-5-mini", attrs: { max_tokens: 200 }, tier: false }],
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return { ok: probe.ok === true, json: async () => probe };
      }
      if (input === "/api/admin/platform/model-lookup?provider=openai-chat") {
        return {
          ok: !lookupError,
          json: async () => lookupError ? { error: lookupError } : { models: [
            { id: "gpt-5-mini", name: "GPT-5 mini" },
            { id: "recent-provider-model", name: "Live Demo Model" },
          ] },
        };
      }
      return { ok: true, json: async () => ({ ...catalog, providers: [provider] }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<PlatformAdmin section="models" />);
    const testButton = await screen.findByRole<HTMLButtonElement>("button", { name: /^Test model id/ });
    return { fetchMock, testButton };
  }

  it("loads models on demand and adds a search result by name to the draft", async () => {
    const { fetchMock } = await openOpenAI();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /Add custom ID/ }));
    fireEvent.click(screen.getByRole("button", { name: "Browse models" }));
    const existing = await screen.findByRole<HTMLButtonElement>("button", { name: /Added GPT-5 mini/ });
    expect(existing.disabled).toBe(true);

    fireEvent.change(screen.getByRole("searchbox", { name: "Search OpenAI models" }), { target: { value: "Live Demo" } });
    expect(screen.queryByRole("button", { name: /Added GPT-5 mini/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Add Live Demo Model/ }));
    expect(screen.getAllByRole("textbox", { name: /Model id/ })).toHaveLength(2);
    expect(screen.getByDisplayValue("recent-provider-model")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save 1 change" })).toBeTruthy();
  });

  it("keeps custom IDs and provider docs available if live lookup fails", async () => {
    await openOpenAI({ lookupError: "Provider is unavailable" });
    fireEvent.click(screen.getByRole("button", { name: "Browse models" }));
    expect(await screen.findByText("Provider is unavailable")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Provider model list" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Add custom ID/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "Model id 2 for OpenAI" }), {
      target: { value: "my-fine-tuned-model" },
    });
    expect(screen.getByDisplayValue("my-fine-tuned-model")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save 1 change" })).toBeTruthy();
  });

  it("shows the missing server key where the disabled test is visible", async () => {
    const { testButton } = await openOpenAI({ keySet: false });
    expect(testButton.disabled).toBe(true);
    const hint = document.getElementById(testButton.getAttribute("aria-describedby") ?? "");
    expect(hint?.textContent).toContain("Set OPENAI_API_KEY on the agent builder service to enable model browsing and Test.");
    expect(screen.queryByRole("button", { name: "Browse models" })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /Add custom ID/ }).disabled).toBe(false);
  });

  it.each([
    [{ ok: true, reply: "Legacy reply" }, "Passed"],
    [{ ok: true }, "Passed"],
    [{ detail: "Unknown model" }, "Test failed. Unknown model"],
  ])("shows the outcome of a model probe %#", async (probe, message) => {
    const { fetchMock, testButton } = await openOpenAI({ probe });
    fireEvent.click(testButton);
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.queryByText("Legacy reply")).toBeNull();
    expect(fetchMock).toHaveBeenLastCalledWith("/api/admin/platform/test-model", expect.objectContaining({
      body: JSON.stringify({ entry: "openai-chat:gpt-5-mini:max_tokens=200" }),
    }));
  });
});
