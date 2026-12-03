// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import type { CatalogSurfaceEntry } from "@/lib/catalog/catalog.config";
import CatalogPage from "./page";

/**
 * Copy pin for the public catalog's owned-copy line (#433): the builder
 * card promises the installer their own copy — never an "editable" one —
 * with the recipe staying the author's, and the line appears on builder
 * cards only (platform cards keep the managed-plugin framing).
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

  it("the builder card promises a copy — never an editable one", async () => {
    const { container } = render(await CatalogPage());

    // The relabeled line (#433): the installer's own copy with their own
    // keys; the recipe stays the author's.
    const card = container.querySelector("#weather-bot");
    expect(card).not.toBeNull();
    expect(
      within(card as HTMLElement).getByText(/you install your own copy — it runs with your own api keys/i),
    ).toBeTruthy();
    expect(
      within(card as HTMLElement).getByText(/the recipe stays the author's/i),
    ).toBeTruthy();
    // The over-promise must not survive anywhere on the page.
    expect(screen.queryByText(/editable/i)).toBeNull();
  });

  it("platform cards carry no install line — the owned-copy deal is builder-only", async () => {
    const { container } = render(await CatalogPage());

    await screen.findByText(/you install your own copy/i);
    const platformCard = container.querySelector("#flight-finder");
    expect(platformCard).not.toBeNull();
    expect(
      within(platformCard as HTMLElement).queryByText(/you install your own copy/i),
    ).toBeNull();
  });
});
