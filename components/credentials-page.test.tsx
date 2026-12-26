// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { CredentialsPage } from "./credentials-page";

/**
 * Component-level wiring of the "No longer supported" badge against the
 * degraded knowledge-signal window (#292). During the window the catalog
 * stays live minus the knowledge extension row, so a SAVED embedding-only
 * provider reads `known === false` — the same shape a genuinely removed
 * provider produces in a healthy window. The two must not look alike: the
 * badge (permanent copy) is suppressed while the transient banner is up,
 * and stays exactly as-is once the signal recovers. Pure-`fetch` component,
 * so the GET response is stubbed at the boundary and the fixtures pin the
 * wire shapes from app/api/credentials.
 */

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

// An embedding-only provider reaches the catalog solely through the
// knowledge extension (kind "tool" — the key powers knowledge-search tool
// calls), so a degraded knowledge signal is exactly what drops its row.
const EMBEDDING_ONLY_PROVIDER = "voyageai";

const savedEmbeddingRow = () => ({
  provider: EMBEDDING_ONLY_PROVIDER,
  kind: "tool" as const,
  hasKey: true,
  fields: ["api_key"],
  updatedAt: "2026-11-20T12:00:00.000Z",
});

// The catalog is LIVE in both fixtures (catalog: null is the separate
// platform-unreachable state) — it just lacks the knowledge extension row,
// which is the degraded window's exact shape. The same response without the
// marker is a healthy catalog where the provider is genuinely gone.
const credentialsResponse = (knowledgeDegraded: boolean) => ({
  credentials: [savedEmbeddingRow()],
  catalog: {
    tavily: {
      kind: "tool",
      keyName: "tavily_api_key",
      label: "Tavily",
      fields: [{ key: "api_key", label: "API key" }],
    },
  },
  ...(knowledgeDegraded ? { knowledgeDegraded: true } : {}),
});

async function renderWith(body: unknown, fromAccount = false) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => body,
    })),
  );
  render(<CredentialsPage fromAccount={fromAccount} />);
  // Gates every assertion below on the GET having loaded and the saved
  // row (from the local DB) actually rendering.
  await screen.findByText("Voyageai");
}

describe("CredentialsPage — the No longer supported badge vs the degraded knowledge signal", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("returns to the conversation that opened the key setup", async () => {
    const target = "/app?agent=agent-1&thread=thread-2";
    window.history.replaceState(null, "", `/app/credentials?${new URLSearchParams({ return_to: target })}#key-openai`);
    try {
      await renderWith(credentialsResponse(false));
      const back = await screen.findByRole("link", { name: "Back to conversation" });
      expect(back.getAttribute("href")).toBe(target);
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("returns to Account settings when opened from there", async () => {
    await renderWith(credentialsResponse(false), true);
    expect(screen.getByRole("heading", { name: "API keys & tokens" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to settings" }).getAttribute("href")).toBe("/app/account");
    expect(screen.queryByRole("link", { name: "Back to chat" })).toBeNull();
  });

  it("suppresses the badge on a saved row while the knowledge signal is degraded", async () => {
    await renderWith(credentialsResponse(true));

    // The transient banner is up — the row must not contradict it with
    // permanent-looking copy.
    expect(screen.getByText(/temporarily unavailable/)).toBeTruthy();
    // The row itself still renders, saved date and all — unreadable, not gone.
    expect(screen.getByText(/saved/)).toBeTruthy();
    // Edit stays hidden: suppression never fakes the row back to known —
    // the contract's fields only exist in the live catalog.
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.queryByText("No longer supported")).toBeNull();
  });

  it("keeps the badge in a healthy window — a genuinely removed provider still reads as unsupported", async () => {
    await renderWith(credentialsResponse(false));

    expect(screen.getByText("No longer supported")).toBeTruthy();
    // The degraded banner is a degraded-window-only affordance.
    expect(screen.queryByText(/temporarily unavailable/)).toBeNull();
  });
});

describe("CredentialsPage — the key delete confirm (#518)", () => {
  const savedTavily = {
    provider: "tavily",
    kind: "tool" as const,
    hasKey: true,
    fields: ["api_key"],
    updatedAt: "2026-11-20T12:00:00.000Z",
  };
  const tavilyCatalog = {
    tavily: {
      kind: "tool",
      keyName: "tavily_api_key",
      label: "Tavily",
      fields: [{ key: "api_key", label: "API key" }],
    },
  };

  /** GET /api/credentials + the DELETE the confirmed dialog fires — the
   *  only fetches the page makes in these tests. */
  function stubCredentialFetch() {
    const calls = { deletes: [] as string[] };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = init?.method ?? "GET";
      if (url === "/api/credentials" && method === "GET") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ credentials: [savedTavily], catalog: tavilyCatalog }),
        };
      }
      if (url === "/api/credentials/tavily" && method === "DELETE") {
        calls.deletes.push(url);
        return { ok: true, status: 200, json: async () => ({}) };
      }
      return { ok: false, status: 500, json: async () => ({ error: `unrouted fetch: ${method} ${url}` }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    return { calls };
  }

  async function renderSavedKey() {
    render(<CredentialsPage />);
    await screen.findByText("Tavily");
  }

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("the row's Delete opens the styled confirm carrying the old ask's copy; Cancel and Escape never fire the DELETE", async () => {
    const { calls } = stubCredentialFetch();
    await renderSavedKey();

    const trigger = screen.getByRole("button", { name: "Delete" });
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Delete your Tavily key" });
    // The native confirm's copy carried over verbatim (the #518 rule:
    // good copy is carried, not rewritten).
    expect(
      within(dialog).getByText(
        "Delete your Tavily key? Agents using it will stop until you add a new one.",
      ),
    ).toBeTruthy();
    // Focus lands on Cancel — the safe action on a destructive ask.
    expect(document.activeElement).toBe(
      within(dialog).getByRole("button", { name: "Cancel" }),
    );

    // Escape dismisses = cancel…
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    // …the backdrop too…
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("dialog").parentElement!);
    expect(screen.queryByRole("dialog")).toBeNull();
    // …and the dialog's own Cancel.
    fireEvent.click(trigger);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    expect(calls.deletes).toEqual([]);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("confirming deletes: the DELETE fires exactly once and the success notice appears", async () => {
    const { calls } = stubCredentialFetch();
    await renderSavedKey();

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(calls.deletes).toEqual(["/api/credentials/tavily"]));
    expect(calls.deletes).toHaveLength(1);
    expect(await screen.findByRole("status")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Tavily key deleted.");
    // The dialog closes on any outcome.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("closing the confirm returns focus to the row's Delete trigger", async () => {
    stubCredentialFetch();
    await renderSavedKey();

    const trigger = screen.getByRole("button", { name: "Delete" });
    trigger.focus();
    fireEvent.click(trigger);
    expect(document.activeElement).not.toBe(trigger);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(trigger);
  });
});
