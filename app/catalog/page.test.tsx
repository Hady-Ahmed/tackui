// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import type { CatalogSurfaceEntry } from "@/lib/catalog/catalog.config";
import CatalogPage, { metadata } from "./page";

/**
 * Copy pin for the public catalog's owned-copy line (#433): the builder
 * card promises the installer their own copy — never an "editable" one —
 * with the recipe staying the author's, and the line appears on builder
 * cards only (platform cards keep the managed-plugin framing).
 *
 * It also pins the header's reconciled promise (#504): the subtitle —
 * and the SEO metadata description — defer to the per-card requirement
 * hints with the exact sentence the in-app header ships (#487), so no
 * "no config" clause survives for the builder cards' BYOK reality to
 * contradict.
 *
 * The page's data boundaries are mocked at the module boundary (SaaS
 * mode on so the page renders instead of redirecting, a signed-out
 * session, the catalog list answered in-process); the marketing chrome
 * and the text clamps are pass-throughs so the copy is what's under
 * test. RTL cleanup runs in afterEach (vitest's `globals: false`
 * disables auto-cleanup). Follows the repo's component-test template
 * (components/builder/builder-form.test.tsx).
 */

vi.mock("@/lib/config/saas", () => ({ SAAS_MODE: true }));

vi.mock("@/lib/auth/context", () => ({
  getCurrentUser: vi.fn(async () => null),
}));

vi.mock("@/lib/catalog/template-store", () => ({
  listCatalogSurface: vi.fn(async () => [PLATFORM, BUILDER]),
}));

vi.mock("@/components/marketing-layout", () => ({
  MarketingLayout: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

vi.mock("@/components/expandable-text", () => ({
  ExpandableText: ({
    text,
    className,
  }: {
    text: string;
    className?: string;
  }) => <p className={className}>{text}</p>,
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    className,
  }: {
    href: string;
    children: React.ReactNode;
    className?: string;
  }) => (
    <a href={href} className={className}>
      {children}
    </a>
  ),
}));

vi.mock("next/navigation", () => ({
  redirect: vi.fn(),
}));

const PLATFORM: CatalogSurfaceEntry = {
  id: "tpl-platform",
  slug: "flight-finder",
  name: "Flight Finder",
  tagline: "Find cheap flights",
  description: "Searches live fares",
  category: "Travel",
  endpoint: "http://backend.example.com/agent",
  authMode: "none",
  hasJwtSecret: false,
  sortOrder: 0,
  isActive: true,
  origin: "platform",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const BUILDER: CatalogSurfaceEntry = {
  id: "tpl-builder",
  slug: "weather-bot",
  name: "Weather Bot",
  tagline: "Live forecasts",
  description: "Forecasts by city",
  origin: "builder",
  authorName: "Ada Lovelace",
  authorOrgName: "Tack UI",
  createdAt: "2026-01-02T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
};

describe("CatalogPage — the owned-copy card line (#433)", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("keeps the listing slug in the signed-out signup link", async () => {
    const { container } = render(await CatalogPage());
    const card = within(container.querySelector("#weather-bot") as HTMLElement);
    expect(card.getByRole("link", { name: "Get started" }).getAttribute("href"))
      .toBe("/signup?redirect=%2Fapp%2Fcatalog%23weather-bot");
  });

  it("the builder card promises a copy — never an editable one", async () => {
    const { container } = render(await CatalogPage());

    // The relabeled line (#433): the installer's own copy with their own
    // keys; the recipe stays the author's.
    const card = container.querySelector("#weather-bot");
    expect(card).not.toBeNull();
    expect(
      within(card as HTMLElement).getByText(/your copy uses your own api keys or tokens/i),
    ).toBeTruthy();
    expect(
      within(card as HTMLElement).getByText(/the recipe stays the author's/i),
    ).toBeTruthy();
    // The over-promise must not survive anywhere on the page.
    expect(screen.queryByText(/editable/i)).toBeNull();
  });

  it("platform cards carry no install line — the owned-copy deal is builder-only", async () => {
    const { container } = render(await CatalogPage());

    await screen.findByText(/your copy uses your own api keys or tokens/i);
    const platformCard = container.querySelector("#flight-finder");
    expect(platformCard).not.toBeNull();
    expect(
      within(platformCard as HTMLElement).queryByText(/your copy uses your own api keys or tokens/i),
    ).toBeNull();
  });
});

describe("CatalogPage — the header defers to the card-level hints (#504)", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("the header carries the reconciled sentence — no no-config promise anywhere", async () => {
    render(await CatalogPage());

    // Byte-identical with the in-app catalog header's reconciled
    // subtitle (#487) so the two surfaces cannot drift apart.
    expect(
      screen.getByText(
        "Ready-to-use agents, one click to add to your workspace. Cards show what they need to run.",
      ),
    ).toBeTruthy();
    // The over-promise must not survive anywhere on the page — the
    // builder cards' "your copy uses your own API keys or tokens" line is exactly
    // what a "no config" clause would contradict.
    expect(screen.queryByText(/no config/i)).toBeNull();
  });

  it("the metadata description keeps the same sentence — the SEO surface follows the header", () => {
    expect(metadata.description).toBe(
      "Ready-to-use agents, one click to add to your workspace. Cards show what they need to run.",
    );
    expect(metadata.description).not.toMatch(/no config/i);
  });
});
