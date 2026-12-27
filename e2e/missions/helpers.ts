import { expect, type Page } from "@playwright/test";
import type { MissionDetailResponse, PublicMission } from "@/lib/missions/public";
import { MODEL_ID } from "./scenario.mjs";

export async function openSetup(page: Page, modelId = MODEL_ID) {
  const sidebar = page.getByRole("button", { name: "Open sidebar", exact: true });
  if (await sidebar.isVisible()) await sidebar.click();
  await page.getByRole("tab", { name: /^Missions/ }).click();
  await page.getByRole("tabpanel", { name: /^Missions/ }).getByRole("button", { name: "New mission", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New mission" });
  await dialog.getByLabel("Model", { exact: true }).selectOption({ label: modelId });
  await expect(dialog.getByLabel("Agent", { exact: true })).toHaveCount(0);
  await expect(dialog.getByText(/spending limit|\bUSD\b/i)).toHaveCount(0);
  return dialog;
}

export async function launch(page: Page) {
  const response = page.waitForResponse((res) => new URL(res.url()).pathname === "/api/missions" && res.request().method() === "POST");
  await page.getByRole("button", { name: "Start mission", exact: true }).click();
  const result = await response;
  expect(result.status(), await result.text()).toBe(201);
  return (await result.json() as { mission: PublicMission }).mission;
}

export async function detail(page: Page, mission: PublicMission): Promise<MissionDetailResponse> {
  const response = await page.request.get(`/api/missions/${mission.id}`);
  expect(response.ok()).toBe(true);
  return response.json();
}

export async function saveModelKey(page: Page, provider: string, key: string) {
  const response = await page.request.put("/api/credentials", {
    data: { provider, fields: { api_key: key } },
  });
  expect(response.ok(), await response.text()).toBe(true);
}
