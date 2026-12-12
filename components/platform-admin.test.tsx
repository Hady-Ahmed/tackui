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
      label: "Tavily",
      functions: ["web_search"],
      credentials: [],
      deliverable: true,
    },
    {
      slug: "web",
      available: true,
      enabled: true,
      class_name: "WebTools",
      label: "Web",
      functions: ["web_search"],
      credentials: [],
      deliverable: true,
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
  await screen.findByLabelText("Enable TavilyTools");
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

    fireEvent.click(screen.getByLabelText("Enable TavilyTools"));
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

    fireEvent.click(screen.getByLabelText("Enable TavilyTools"));
    fireEvent.click(screen.getByRole("button", { name: "Save 1 change" }));

    await screen.findByText("The platform rejected the catalog.");
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
    expect(scrollIntoViewMock).toHaveBeenCalledWith({
      block: "nearest",
      behavior: "smooth",
    });
  });
});

const DISABLE_NOTE = "Disabling this toolkit stops agents that use it.";

describe("PlatformAdmin — the toolkit disable warning follows the saved state (#632)", () => {
  it("does not warn when a saved-off toolkit is ticked", async () => {
    stubCatalogFetch({ ok: true });
    await renderLoaded();
    const toggle = screen.getByLabelText("Enable TavilyTools");
    const row = toolRow(toggle);
    expect(within(row).queryByText(DISABLE_NOTE)).toBeNull();

    fireEvent.click(toggle);

    expect((toggle as HTMLInputElement).checked).toBe(true);
    // Enabling stops nothing — the warning belongs to the saved-on state.
    expect(within(row).queryByText(DISABLE_NOTE)).toBeNull();
  });

  it("warns only while a saved-on toolkit is unticked, before Save", async () => {
    stubCatalogFetch({ ok: true });
    await renderLoaded();
    const toggle = screen.getByLabelText("Enable WebTools");
    const row = toolRow(toggle);
    // An enabled row at rest is quiet — the note belongs to the pending
    // disable, not to the enabled state.
    expect(within(row).queryByText(DISABLE_NOTE)).toBeNull();

    fireEvent.click(toggle);

    expect((toggle as HTMLInputElement).checked).toBe(false);
    // The pending disable is exactly when the consequence matters, so the
    // note appears until the save lands and the row refreshes as off.
    expect(within(row).getByText(DISABLE_NOTE)).toBeTruthy();

    // Backing out removes the pending change — and the warning with it.
    fireEvent.click(toggle);

    expect((toggle as HTMLInputElement).checked).toBe(true);
    expect(within(row).queryByText(DISABLE_NOTE)).toBeNull();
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

    const toggle = await screen.findByLabelText("Enable TavilyTools");
    fireEvent.click(toggle);
    expect((toggle as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole("button", { name: "Save 1 change" })).toBeTruthy();

    // Models shows its own section, but the shared save bar still counts
    // the toolkit change — the same component instance owns both drafts.
    rerender(<PlatformAdmin section="models" />);
    expect(
      screen.getByLabelText("Enable TavilyTools").closest("section")?.hidden,
    ).toBe(true);
    expect(screen.getByRole("button", { name: "Save 1 change" })).toBeTruthy();

    // Back on Tools, the unsaved tick is still there.
    rerender(<PlatformAdmin section="tools" />);
    expect(
      screen.getByLabelText("Enable TavilyTools").closest("section")?.hidden,
    ).toBe(false);
    expect(
      (screen.getByLabelText("Enable TavilyTools") as HTMLInputElement).checked,
    ).toBe(true);
    expect(screen.getByRole("button", { name: "Save 1 change" })).toBeTruthy();
  });
});
