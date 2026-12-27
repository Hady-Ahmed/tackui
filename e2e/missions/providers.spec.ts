import { expect, test, type Page } from "@playwright/test";
import { E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD, E2E_MEMBER_EMAIL, E2E_MEMBER_PASSWORD, loginAs } from "../helpers";
import { detail, launch, openSetup, saveModelKey } from "./helpers";
import { CHAT_PROMPT, FAILED_PROMPT, PROVIDERS, REPORT_SUMMARY, TEXT_PARTS } from "./provider-matrix.mjs";
import { PRIVATE_PROVIDER_ERROR, PROVIDER_URL } from "./scenario.mjs";

interface SentryEvent {
  event_id: string;
  fixtureProject: string;
  tags?: Record<string, string>;
  environment?: string;
  request?: { method?: string };
  exception?: { values: { type: string; value: string; stacktrace?: { frames: Record<string, unknown>[] } }[] };
}

async function saveAzureKey(
  page: Page, { keyProvider, label }: { keyProvider: string; label: string }, key: string, edit = false,
) {
  const row = page.locator(`#key-${keyProvider}`);
  const editButton = row.getByRole("button", { name: "Edit", exact: true });
  if (edit) await editButton.click();
  const input = row.getByLabel(`${label} API key`, { exact: true });
  await expect(input).toHaveValue("");
  await input.fill(key);
  await row.getByRole("button", { name: "Save key", exact: true }).click();
  await expect(page.getByText(`${label} key ${edit ? "updated" : "saved"}.`, { exact: true })).toBeVisible();
  await expect(editButton).toBeVisible();
}

for (const [index, { slug, keyProvider, label, id: modelId, acceptedKey, rejectedKey }] of PROVIDERS.entries()) {
  test(`${slug} streams, resumes with tools, and reports only unexpected failures`, async ({ page, request }) => {
    test.setTimeout(75_000);
    const events = async (): Promise<SentryEvent[]> =>
      (await request.get(`${PROVIDER_URL}/sentry-events`)).json();
    const scenario = async (): Promise<{ unexpected: string[] }> =>
      (await request.get(`${PROVIDER_URL}/scenario`)).json();
    const matrix = async (): Promise<{ slug: string; outcome: string }[]> =>
      (await request.get(`${PROVIDER_URL}/provider-matrix`)).json();
    const previousErrors = (await scenario()).unexpected;
    const previousEvents = new Set((await events()).map(({ event_id }) => event_id));
    const newEvents = async () => (await events()).filter(({ event_id }) => !previousEvents.has(event_id));
    const history = async () => (await matrix()).filter((entry) => entry.slug === slug).map((entry) => entry.outcome);

    // Three Chat runs per adapter would spend a single fixture user's
    // whole run budget. Both accounts own their disposable workspaces.
    const account = index < 3
      ? { email: E2E_ADMIN_EMAIL, password: E2E_ADMIN_PASSWORD }
      : { email: E2E_MEMBER_EMAIL, password: E2E_MEMBER_PASSWORD };
    await loginAs(page, account.email, account.password);
    if (slug === "azure-openai-responses") {
      // Both Azure credentials are saved together under one user. Each
      // Azure fixture rejects the key that belongs to the other resource.
      await page.goto("/app/credentials");
      for (const azure of PROVIDERS.filter(({ keyProvider }) => keyProvider.startsWith("azure_"))) {
        await saveAzureKey(page, azure, azure.acceptedKey);
      }
    }
    const created = await page.request.post("/api/agents/builder", { data: {
      name: `Provider matrix ${slug}`,
      description: "Local provider matrix agent.",
      instructions: "Reply to the local fixture prompt.",
      model: { provider: slug, id: modelId },
    } });
    expect(created.status(), await created.text()).toBe(201);
    const { id } = await created.json();
    const runResponse = () => page.waitForResponse((response) => new URL(response.url()).pathname.endsWith("/run"), { timeout: 12_000 });

    let replacedKey = false;
    try {
      await saveModelKey(page, keyProvider, rejectedKey);
      await page.goto(`/app?agent=${id}`);
      const input = page.getByRole("textbox", { name: "Message" });
      await input.fill(CHAT_PROMPT);
      const chatFailure = runResponse();
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      const rejection = await (await chatFailure).text();
      expect(rejection).toContain("MODEL_API_KEY_REJECTED");
      expect(rejection).not.toContain(PRIVATE_PROVIDER_ERROR);
      expect(rejection).not.toContain(rejectedKey);
      const alert = page.getByRole("alert").filter({ hasText: `${label} rejected your saved API key.` });
      await expect(alert).toHaveCount(1);
      await expect(alert.getByRole("link", { name: "API keys & tokens" })).toHaveAttribute("href", "/app/credentials");

      const missionPage = await page.context().newPage();
      await missionPage.goto("/app");
      const form = await openSetup(missionPage, modelId);
      await form.getByLabel("Goal").fill("Fixture provider matrix. Call the Mission report tool.");
      const mission = await launch(missionPage);
      await expect.poll(async () => (await detail(missionPage, mission)).mission.pausedReason).toBe("credential_rejected");
      await expect(missionPage.getByRole("link", { name: "Open API keys & tokens" })).toHaveAttribute("href", "/app/credentials");
      const paused = await detail(missionPage, mission);
      expect(paused.mission.status).toBe("paused");
      expect(JSON.stringify(paused)).not.toContain(PRIVATE_PROVIDER_ERROR);
      expect(JSON.stringify(paused)).not.toContain(rejectedKey);

      if (keyProvider.startsWith("azure_")) {
        const credentialsPage = await page.context().newPage();
        await credentialsPage.goto("/app/credentials");
        await saveAzureKey(credentialsPage, { keyProvider, label }, acceptedKey, true);
        await credentialsPage.close();
      } else {
        await saveModelKey(page, keyProvider, acceptedKey);
      }
      replacedKey = true;
      const chatRetry = runResponse();
      await alert.getByRole("button", { name: "Retry message" }).click();
      const wire = await (await chatRetry).text();
      for (const delta of TEXT_PARTS) {
        expect(wire).toContain(JSON.stringify(delta));
      }
      expect(wire.match(/TEXT_MESSAGE_CONTENT/g)?.length).toBeGreaterThanOrEqual(2);
      await expect(page.getByText(TEXT_PARTS.join(""), { exact: true })).toBeVisible();
      await expect(page.locator("main").getByText(CHAT_PROMPT, { exact: true })).toHaveCount(1);
      await expect(alert).toHaveCount(0);

      await missionPage.getByRole("button", { name: "Resume", exact: true }).click();
      await expect.poll(async () => (await detail(missionPage, mission)).mission.status).toBe("completed");
      expect((await detail(missionPage, mission)).latestReport?.report).toMatchObject({ status: "done", summary: REPORT_SUMMARY });
      expect(await history()).toEqual(["rejected", "rejected", "chat", "call", "tool-result"]);
      expect(await newEvents()).toEqual([]);

      await page.goto(`/app?agent=${id}`);
      await input.fill(FAILED_PROMPT);
      const unexpectedFailure = runResponse();
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      const failedWire = await (await unexpectedFailure).text();
      expect(failedWire).not.toContain(PRIVATE_PROVIDER_ERROR);
      expect(failedWire).not.toContain(acceptedKey);
      await expect(page.getByRole("alert").filter({ hasText: "The agent didn’t finish responding." })).toBeVisible();
      await expect.poll(newEvents, { timeout: 12_000 }).toHaveLength(1);
      const [event] = await newEvents();
      expect(event).toMatchObject({
        fixtureProject: "9",
        environment: "e2e",
        tags: { "tackui.runtime": "agent-builder", "tackui.operation": "agent_stream", "tackui.model_provider": slug },
        exception: { values: [{ type: "RunStreamFailure", value: "agent_stream" }] },
      });
      const frames = event.exception?.values[0]?.stacktrace?.frames ?? [];
      expect(frames).toEqual(expect.arrayContaining([expect.objectContaining({ filename: "dispatcher.py" })]));
      for (const frame of frames) expect(Object.keys(frame).sort()).toEqual(["filename", "function", "in_app", "lineno"]);
      expect(event.request === undefined || Object.keys(event.request).every((key) => key === "method")).toBe(true);
      for (const field of ["breadcrumbs", "user", "contexts", "extra"]) expect(event).not.toHaveProperty(field);
      for (const privateValue of [acceptedKey, rejectedKey, PRIVATE_PROVIDER_ERROR, FAILED_PROMPT, CHAT_PROMPT]) {
        expect(JSON.stringify(event)).not.toContain(privateValue);
      }
      expect(await history()).toContain("upstream-failure");
      expect((await scenario()).unexpected).toEqual(previousErrors);
      expect(await newEvents()).toEqual([event]);
    } catch (error) {
      const fixtureState = await Promise.all([scenario(), history()]).catch(() => undefined);
      if (fixtureState) await test.info().attach("provider fixture", { body: JSON.stringify(fixtureState), contentType: "application/json" });
      throw error;
    } finally {
      if (!replacedKey) await saveModelKey(page, keyProvider, acceptedKey);
    }
  });
}
