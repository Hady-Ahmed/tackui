// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { AdminNav } from "./admin-nav";

/**
 * The admin page's tab bar (#634): both platform-admin surfaces are
 * in-page tabs on `/admin`, with the active one marked for assistive
 * tech. The page derives the active tab from `?tab=models`; the nav
 * itself is a pure prop-driven component. RTL cleanup runs in afterEach
 * (vitest's `globals: false` disables auto-cleanup).
 */

afterEach(cleanup);

describe("AdminNav — both admin surfaces are real tabs (#634)", () => {
  it("renders the two tabs and marks the active one", () => {
    render(<AdminNav active="catalog" />);

    const nav = screen.getByRole("navigation", { name: "Admin sections" });
    const catalog = within(nav).getByRole("link", { name: "Catalog & users" });
    const models = within(nav).getByRole("link", { name: "Models & tools" });

    expect(catalog.getAttribute("href")).toBe("/admin");
    expect(models.getAttribute("href")).toBe("/admin?tab=models");
    expect(catalog.getAttribute("aria-current")).toBe("page");
    expect(models.getAttribute("aria-current")).toBeNull();
  });

  it("moves the marker to Models & tools when that tab is active", () => {
    render(<AdminNav active="models" />);

    const nav = screen.getByRole("navigation", { name: "Admin sections" });
    expect(
      within(nav).getByRole("link", { name: "Models & tools" }).getAttribute("aria-current"),
    ).toBe("page");
    expect(
      within(nav).getByRole("link", { name: "Catalog & users" }).getAttribute("aria-current"),
    ).toBeNull();
  });
});
