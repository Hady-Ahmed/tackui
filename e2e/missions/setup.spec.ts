import { expect, test } from "@playwright/test";
import { detail, launch, openSetup, saveModelKey } from "./helpers";
import { login } from "../helpers";
import { CLAUDE_MODEL_ID, MODEL_ID, MODEL_KEY, PRIVATE_PROVIDER_ERROR, PROVIDER_URL, REJECTED_MODEL_KEY } from "./scenario.mjs";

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

const keyFixtures = [
  { name: "OpenAI", keyProvider: "openai", modelProvider: "openai-chat", modelId: MODEL_ID },
  { name: "Anthropic", keyProvider: "anthropic", modelProvider: "anthropic-claude", modelId: CLAUDE_MODEL_ID },
];

for (const { name, keyProvider, modelId } of keyFixtures) {
  test(`a Mission pauses when ${name} rejects the saved key and resumes after replacement`, async ({ page }) => {
    await login(page);
    await saveModelKey(page, keyProvider, REJECTED_MODEL_KEY);
    try {
      const form = await openSetup(page, modelId);
      await form.getByLabel("Goal").fill("Fixture model-only. Check the replacement key.");
      const mission = await launch(page);
      await expect.poll(async () => (await detail(page, mission)).mission.pausedReason).toBe("credential_rejected");
      await expect(page.getByRole("link", { name: "Open API keys & tokens" })).toHaveAttribute("href", "/app/credentials");
      expect(JSON.stringify(await detail(page, mission))).not.toContain(PRIVATE_PROVIDER_ERROR);
      await saveModelKey(page, keyProvider, MODEL_KEY);
      await page.getByRole("button", { name: "Resume", exact: true }).click();
      await expect.poll(async () => (await detail(page, mission)).mission.status).toBe("completed");
    } finally {
      await saveModelKey(page, keyProvider, MODEL_KEY);
    }
  });
}

test("normal Chat links to API keys and retries the existing message", async ({ page, request }) => {
  await login(page);
  const streamEvents = async () => {
    const response = await request.get(`${PROVIDER_URL}/sentry-events`);
    const events: { tags?: Record<string, string>; event_id: string }[] = await response.json();
    return events.filter((event) => event.tags?.["tackui.operation"] === "agent_stream");
  };
  const existingEvents = await streamEvents();
  const created = await page.request.post("/api/agents/builder", { data: {
    name: "Fixture Chat recovery",
    description: "Test agent for the saved-key recovery flow.",
    instructions: "Reply to the test message.",
    model: { provider: "openai-chat", id: MODEL_ID },
  } });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = await created.json();
  await saveModelKey(page, "openai", REJECTED_MODEL_KEY);
  try {
    await page.goto(`/app?agent=${id}`);
    const input = page.getByPlaceholder("Type a message...", { exact: true });
    await input.fill("Fixture Chat rejected key.");
    const failed = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith("/run"), { timeout: 15_000 });
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    const wire = await (await failed).text();
    expect(wire).toContain("MODEL_API_KEY_REJECTED");
    expect(wire).not.toContain(PRIVATE_PROVIDER_ERROR);
    expect(wire).not.toContain(REJECTED_MODEL_KEY);
    const alert = page.getByRole("alert").filter({ hasText: "OpenAI rejected your saved API key." });
    await expect(alert).toHaveCount(1);
    await expect(alert.getByRole("link", { name: "API keys & tokens" })).toHaveAttribute("href", "/app/credentials");
    await saveModelKey(page, "openai", MODEL_KEY);
    await alert.getByRole("button", { name: "Retry message" }).click();
    await expect(page.getByText("The replacement key worked.", { exact: true })).toBeVisible();
    await expect(page.locator("main").getByText("Fixture Chat rejected key.", { exact: true })).toHaveCount(1);
    await expect(alert).toHaveCount(0);
    expect(await streamEvents()).toEqual(existingEvents);

    await input.fill("Fixture Chat unexpected failure.");
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: "The agent didn’t finish responding." })).toBeVisible();
    await expect.poll(async () => (await streamEvents()).length, { timeout: 12_000 }).toBe(existingEvents.length + 1);
    const [unexpected] = (await streamEvents()).slice(existingEvents.length);
    expect(unexpected.tags).toMatchObject({ "tackui.runtime": "agent-builder", "tackui.operation": "agent_stream" });
    expect(JSON.stringify(unexpected)).not.toContain(PRIVATE_PROVIDER_ERROR);
    expect(JSON.stringify(unexpected)).not.toContain("Fixture Chat unexpected failure.");
    expect(JSON.stringify(unexpected)).not.toContain(MODEL_KEY);
  } finally {
    await saveModelKey(page, "openai", MODEL_KEY);
  }
});

test("Claude Chat names the rejected key and retries the existing message", async ({ page }) => {
  const { name, keyProvider, modelProvider, modelId } = keyFixtures[1];
  await login(page);
  const created = await page.request.post("/api/agents/builder", { data: {
    name: "Fixture Claude recovery",
    description: "Test agent for the Claude key recovery flow.",
    instructions: "Reply to the test message.",
    model: { provider: modelProvider, id: modelId },
  } });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = await created.json();
  await saveModelKey(page, keyProvider, REJECTED_MODEL_KEY);
  try {
    await page.goto(`/app?agent=${id}`);
    const input = page.getByRole("textbox", { name: "Message" });
    await input.fill("Fixture Claude rejected key.");
    const failure = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith("/run"), { timeout: 15_000 });
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    const wire = await (await failure).text();
    expect(wire).toContain("MODEL_API_KEY_REJECTED");
    expect(wire).not.toContain(PRIVATE_PROVIDER_ERROR);
    expect(wire).not.toContain(REJECTED_MODEL_KEY);
    const alert = page.getByRole("alert").filter({ hasText: `${name} rejected your saved API key.` });
    await expect(alert.getByRole("link", { name: "API keys & tokens" })).toHaveAttribute("href", "/app/credentials");
    await saveModelKey(page, keyProvider, MODEL_KEY);
    await alert.getByRole("button", { name: "Retry message" }).click();
    await expect(page.getByText("The replacement key worked.", { exact: true })).toBeVisible();
    await expect(page.locator("main").getByText("Fixture Claude rejected key.", { exact: true })).toHaveCount(1);
  } finally {
    await saveModelKey(page, keyProvider, MODEL_KEY);
  }
});

test("an attachment upload failure keeps the message and queued files", async ({ page }) => {
  await page.route("**/api/chat-attachments?*", async (route) => {
    if (route.request().method() === "GET") {
      return route.fulfill({ json: {
        formats: ["txt"], maxFiles: 3, maxFileBytes: 4096, maxTotalBytes: 4096, maxTextBytes: 4096,
      } });
    }
    return route.fulfill({ status: 503, json: { error: PRIVATE_PROVIDER_ERROR } });
  });
  await login(page);
  await page.getByRole("button", { name: /E2E Mock Agent/ }).first().click();
  const message = page.getByRole("textbox", { name: "Message" });
  await message.fill("Keep this draft.");
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Add attachments" }).click();
  await (await chooser).setFiles({
    name: "fixture-note.txt", mimeType: "text/plain", buffer: Buffer.from("synthetic file content"),
  });
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.getByText("The files could not be uploaded. Try again.", { exact: true })).toBeVisible();
  await expect(page.getByText(PRIVATE_PROVIDER_ERROR, { exact: true })).toHaveCount(0);
  await expect(message).toHaveValue("Keep this draft.");
  await expect(page.getByRole("button", { name: "Remove fixture-note.txt" })).toBeVisible();
});

test("a failed password reset request stays on the form with recovery copy", async ({ page }) => {
  await page.route("**/api/auth/request-password-reset", (route) =>
    route.fulfill({ status: 503, json: { message: PRIVATE_PROVIDER_ERROR } }),
  );
  await page.goto("/forgot-password");
  const email = page.getByPlaceholder("Email", { exact: true });
  await email.fill("fixture@example.test");
  await page.getByRole("button", { name: "Send reset link" }).click();
  await expect(page.getByText(/we couldn’t request a reset link/i)).toBeVisible();
  await expect(page.getByText(PRIVATE_PROVIDER_ERROR, { exact: true })).toHaveCount(0);
  await expect(email).toHaveValue("fixture@example.test");
  await expect(page.getByRole("button", { name: "Send reset link" })).toBeEnabled();
});
