// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { AdminNav } from "./admin-nav";

/**
 * The admin page's tab bar (#634/#635): all three platform-admin surfaces
 * are in-page tabs on `/admin`, with the active one marked for assistive
 * tech. The page derives the active tab from `?tab=models` / `?tab=tools`;
 * the nav itself is a pure prop-driven component. RTL cleanup runs in
 * afterEach (vitest's `globals: false` disables auto-cleanup).
 */

afterEach(cleanup);

function links() {
  return within(screen.getByRole("navigation", { name: "Admin sections" }));
}

describe("AdminNav — the admin surfaces are real tabs (#634/#635)", () => {
  it("renders the three tabs with their hrefs and marks the catalog active", () => {
    render(<AdminNav active="catalog" />);

    const catalog = links().getByRole("link", { name: "Catalog & users" });
    const models = links().getByRole("link", { name: "Models" });
    const tools = links().getByRole("link", { name: "Tools" });

    expect(catalog.getAttribute("href")).toBe("/admin");
    expect(models.getAttribute("href")).toBe("/admin?tab=models");
    expect(tools.getAttribute("href")).toBe("/admin?tab=tools");
    expect(catalog.getAttribute("aria-current")).toBe("page");
    expect(models.getAttribute("aria-current")).toBeNull();
    expect(tools.getAttribute("aria-current")).toBeNull();
  });

  it("moves the marker to Models when that tab is active", () => {
    render(<AdminNav active="models" />);

    expect(
      links().getByRole("link", { name: "Models" }).getAttribute("aria-current"),
    ).toBe("page");
    expect(
      links().getByRole("link", { name: "Tools" }).getAttribute("aria-current"),
    ).toBeNull();
  });

  it("moves the marker to Tools when that tab is active", () => {
    render(<AdminNav active="tools" />);

    expect(
      links().getByRole("link", { name: "Tools" }).getAttribute("aria-current"),
    ).toBe("page");
    expect(
      links().getByRole("link", { name: "Models" }).getAttribute("aria-current"),
    ).toBeNull();
    expect(
      links()
        .getByRole("link", { name: "Catalog & users" })
        .getAttribute("aria-current"),
    ).toBeNull();
  });
});
