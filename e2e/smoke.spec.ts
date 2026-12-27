/**
 * Tier 1 E2E smoke suite — the CI canary that proves the app actually
 * runs: the built Next.js server boots, the surfaces render, and the two
 * most important journeys (login, chat) work end-to-end. Each test is a
 * user journey, not a screenshot — "can a user do the thing," against the
 * real app (standalone build), real Postgres (throwaway container), real
 * auth (better-auth session cookies). Only the model is fake (the mock
 * AG-UI agent), so runs are deterministic, fast, and free.
 *
 * Depth: Tier 1. Every surface gets a canary (renders + no console
 * errors); the two critical journeys (login, chat) get full assertions.
 * Deeper journeys belong in Tier 2 (see docs/e2e.md) — don't grow this
 * file into them.
 */
import { test, expect } from "@playwright/test";
import { login, watchConsoleErrors } from "./helpers";

test.describe("smoke — boot", () => {
  // The app is up (web-server.mjs waited for readiness) — the boot
  // canary: login page renders, no console errors.
  test("login page renders", async ({ page }) => {
    const errors = watchConsoleErrors(page);
    await page.goto("/login");
    // exact: substring matching would let a renamed placeholder ("Broken
    // Email Field") still satisfy "Email" — the canary must be deaf to that.
    await expect(page.getByPlaceholder("Email", { exact: true })).toBeVisible();
    await expect(page.getByPlaceholder("Password", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: /sign in/i })).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("health endpoint answers", async ({ request }) => {
    const res = await request.get("/api/health?deep=true");
    expect(res.ok()).toBeTruthy();
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.db).toBe(true);
  });
});

test.describe("smoke — login journey", () => {
  test("login works and the session persists on reload", async ({ page }) => {
    const errors = watchConsoleErrors(page);
    await login(page);
    // The chat page renders with the seeded agent.
    await expect(page.getByText("E2E Mock Agent").first()).toBeVisible();
    // Session persists — the better-auth cookie is real. A full reload
    // (not a client-side nav) exercises the cookie gate in proxy.ts.
    await page.reload();
    await expect(page.getByPlaceholder("Type a message...", { exact: true })).toBeVisible();
    expect(errors).toEqual([]);
  });
});

test.describe("smoke — chat journey", () => {
  test("sending a message completes a run against the mock agent", async ({ page }) => {
    const errors = watchConsoleErrors(page);
    await login(page);

    // Select the seeded agent if it isn't already active.
    await page.getByText("E2E Mock Agent").first().click();

    // Send a message — the real run path: /api/copilotkit → registry →
    // mock AG-UI agent → SSE events → CopilotKit → the assistant bubble.
    const input = page.getByPlaceholder("Type a message...", { exact: true });
    await input.fill("Hello from the smoke suite");
    await input.press("Enter");

    // The mock agent's fixed reply renders — the run completed.
    await expect(page.getByText("E2E mock agent reply")).toBeVisible({ timeout: 30_000 });
    expect(errors).toEqual([]);
  });
});

test.describe("smoke — surfaces render", () => {
  test("agent list renders", async ({ page }) => {
    const errors = watchConsoleErrors(page);
    await login(page);
    await page.goto("/agents");
    await expect(page.getByText("E2E Mock Agent").first()).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("catalog renders", async ({ page }) => {
    const errors = watchConsoleErrors(page);
    await login(page);
    await page.goto("/app/catalog");
    // Seeding-agnostic (#104): Tier 2's catalog spec seeds a template
    // into this same shared DB and owns its lifecycle, so the smoke
    // suite can no longer pin the empty state — depending on what the
    // shared DB holds at this instant, the settled page renders EITHER
    // its documented empty state ("The catalog is empty — …") OR
    // template cards (each card's affordance names the workspace:
    // "Add to workspace", "✓ Added to workspace", …). The heading above
    // is the render canary — it only appears after the page's fetches
    // settle — and this pins the settled body in either state.
    await expect(page.getByRole("heading", { name: "Agent catalog" })).toBeVisible();
    await expect(
      page
        .getByText(/catalog is empty/i)
        .or(page.getByText(/to workspace/i))
        .first(),
    ).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("builder renders", async ({ page }) => {
    const errors = watchConsoleErrors(page);
    await login(page);
    await page.goto("/agents");
    await expect(page.getByRole("button", { name: /add agent/i })).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("platform admin renders", async ({ page }) => {
    const errors = watchConsoleErrors(page);
    await login(page);
    await page.goto("/admin");
    // The admin page is gated to platform admins — the seed admin is one.
    const sections = page.getByRole("navigation", { name: "Admin sections" });
    const catalog = sections.getByRole("link", { name: "Catalog", exact: true });
    const users = sections.getByRole("link", { name: "Users", exact: true });
    await expect(catalog).toHaveAttribute("aria-current", "page");
    await expect(sections.getByRole("link", { name: "Models", exact: true })).toBeVisible();
    await expect(sections.getByRole("link", { name: "Tools", exact: true })).toBeVisible();
    await expect(sections.getByRole("link", { name: "MCP servers", exact: true })).toBeVisible();
    await expect(users).toBeInViewport();
    const verticalOverflow = () => sections.evaluate((nav) => nav.scrollHeight - nav.clientHeight);
    await expect.poll(verticalOverflow).toBe(0);
    await expect(sections).toHaveCSS("overflow-y", "hidden");

    await page.setViewportSize({ width: 320, height: 800 });
    await expect.poll(() => sections.evaluate((nav) => nav.scrollWidth - nav.clientWidth)).toBeGreaterThan(0);
    await expect.poll(verticalOverflow).toBe(0);
    await users.scrollIntoViewIfNeeded();
    await expect(users).toBeInViewport({ ratio: 0.95 });
    await expect.poll(() => sections.evaluate((nav) => nav.scrollLeft)).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  });
});
