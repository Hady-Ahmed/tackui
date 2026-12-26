import { expect, test, type Page } from "@playwright/test";
import type { MissionDetailResponse, PublicMission } from "@/lib/missions/public";
import { login } from "../helpers";
import { MODEL_ID, PROVIDER_URL } from "./scenario.mjs";

async function openSetup(page: Page) {
  const sidebar = page.getByRole("button", { name: "Open sidebar", exact: true });
  if (await sidebar.isVisible()) await sidebar.click();
  await page.getByRole("tab", { name: /^Missions/ }).click();
  await page.getByRole("tabpanel", { name: /^Missions/ }).getByRole("button", { name: "New mission", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New mission" });
  await dialog.getByLabel("Model", { exact: true }).selectOption({ label: MODEL_ID });
  await expect(dialog.getByLabel("Agent", { exact: true })).toHaveCount(0);
  await expect(dialog.getByText(/spending limit|\bUSD\b/i)).toHaveCount(0);
  return dialog;
}

async function launch(page: Page) {
  const response = page.waitForResponse((res) => new URL(res.url()).pathname === "/api/missions" && res.request().method() === "POST");
  await page.getByRole("button", { name: "Start mission", exact: true }).click();
  const result = await response;
  expect(result.status(), await result.text()).toBe(201);
  return (await result.json() as { mission: PublicMission }).mission;
}

async function detail(page: Page, mission: PublicMission): Promise<MissionDetailResponse> {
  const response = await page.request.get(`/api/missions/${mission.id}`);
  expect(response.ok()).toBe(true);
  return response.json();
}

test("completes a model-only Mission from a phone without creating a saved agent", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  const agents = await (await page.request.get("/api/agents")).json();
  const form = await openSetup(page);
  expect(await form.evaluate((dialog) => dialog.scrollWidth <= dialog.clientWidth)).toBe(true);
  await form.getByLabel("Goal").fill("Fixture model-only. Summarize the example.");
  const mission = await launch(page);
  expect(mission.tools).toEqual([]);
  await expect.poll(async () => (await detail(page, mission)).mission.status).toBe("completed");
  expect(await (await page.request.get("/api/agents")).json()).toEqual(agents);
});

for (const change of ["keep", "deselect", "remove upstream"] as const) {
  test(`revalidates a parked connector call on resume when owners ${change}`, async ({ page, request }) => {
    await request.put(`${PROVIDER_URL}/connector-state`, { data: "available" });
    const calls = async (): Promise<string[]> =>
      (await (await request.get(`${PROVIDER_URL}/connector-state`)).json()).calls;
    const before = await calls();
    await login(page);
    const form = await openSetup(page);
    await form.getByLabel("Goal").fill("Fixture connector approval. Make the local test update.");
    await form.getByRole("button", { name: "Expand test-orders", exact: true }).click();
    await form.getByRole("checkbox", { name: "write_order", exact: true }).check();
    await expect(form.getByLabel("Permission for write_order")).toHaveValue("ask");
    await expect(form.getByRole("checkbox", { name: "read_order", exact: true })).not.toBeChecked();
    const mission = await launch(page);
    await expect.poll(async () => (await detail(page, mission)).latestCycle?.status).toBe("waiting_approval");
    expect(await calls()).toEqual(before);

    await page.getByRole("tab", { name: "Plan", exact: true }).click();
    await expect(page.getByText(/write_order/)).toBeVisible();
    await expect(page.getByText("Ask first", { exact: true })).toBeVisible();
    if (change === "deselect") {
      await page.getByRole("button", { name: "Edit setup" }).click();
      await page.getByRole("button", { name: "Expand test-orders", exact: true }).click();
      await page.getByRole("checkbox", { name: "write_order", exact: true }).uncheck();
      await page.getByRole("button", { name: "Save setup" }).click();
      await expect.poll(async () => (await detail(page, mission)).mission.tools).toEqual([]);
    }
    if (change === "remove upstream") {
      await request.put(`${PROVIDER_URL}/connector-state`, { data: "removed" });
      await page.getByRole("button", { name: "Edit setup" }).click();
      await expect(page.getByText(/write_order · Unavailable/)).toBeVisible();
      await page.getByRole("button", { name: "Expand test-orders", exact: true }).click();
      await expect(page.getByRole("checkbox", { name: "new_tool", exact: true })).not.toBeChecked();
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
    }
    await page.getByRole("main").getByRole("tab", { name: "Chat", exact: true }).click();
    await page.getByRole("button", { name: "Approve and continue", exact: true }).click();
    await expect.poll(async () => (await detail(page, mission)).mission.status).toBe("completed");
    expect(await calls()).toEqual(change === "keep" ? [...before, "write_order"] : before);
  });
}
