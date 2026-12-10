// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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

async function renderLoaded() {
  render(<PlatformAdmin />);
  // The first toolkit checkbox only exists once the GET has landed.
  await screen.findByLabelText("Enable TavilyTools");
}

describe("PlatformAdmin — save feedback is brought into view (#631)", () => {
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
