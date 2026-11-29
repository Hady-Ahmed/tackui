// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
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

async function renderWith(body: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => body,
    })),
  );
  render(<CredentialsPage />);
  // Gates every assertion below on the GET having loaded and the saved
  // row (from the local DB) actually rendering.
  await screen.findByText("Voyageai");
}

describe("CredentialsPage — the No longer supported badge vs the degraded knowledge signal", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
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
