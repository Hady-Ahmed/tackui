import { devices, expect, test, type Page } from "@playwright/test";
import { E2E_MEMBER_EMAIL, E2E_MEMBER_PASSWORD, login, loginAs } from "../helpers";
import { CLAUDE_MODEL_ID, MODEL_ID } from "./scenario.mjs";

async function send(page: Page, prompt: string) {
  await page.getByPlaceholder("Type a message...", { exact: true }).fill(prompt);
  const settled = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith("/run"));
  await page.getByTestId("copilot-send-button").click();
  return settled;
}

async function selectModel(page: Page, label: string) {
  await page.getByRole("button", { name: /^Chat model,/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: new RegExp(label) }).click();
}

const webSource = "Source: Release Notes";
const knowledgeText = "The shipping cutoff is 2 p.m. on working days.";

test("Direct Chat search handles ordinary prompts, Free, BYOK, settings, failures and reload", async ({ page }) => {
  await login(page);
  const search = page.getByRole("button", { name: "Automatic web search" });
  await expect(search).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText(/Direct Chat can search the web/)).toBeVisible();

  await selectModel(page, "Free via OpenRouter");
  const ordinary = await send(page, "Citation fixture: ordinary");
  await expect(page.getByText("An ordinary reply.")).toBeVisible();
  await ordinary.finished();
  await expect(page.getByText("Searched the web", { exact: true })).toHaveCount(0);

  const searched = await send(page, "Citation fixture: web release");
  await expect(page.getByText("Searching the web…", { exact: true })).toBeVisible();
  const link = page.getByRole("button", { name: webSource });
  await expect(link).toBeVisible();
  await expect(page.getByText("Invented source")).toHaveCount(0);
  await link.hover();
  await expect(page.getByRole("tooltip")).toContainText("This release adds a new feature.");
  await link.focus();
  await link.press("Enter");
  const panel = page.getByRole("dialog", { name: "Sources" });
  await expect(panel.getByRole("link", { name: "Open original" })).toHaveAttribute("href", "https://docs.example.com/releases");
  await page.keyboard.press("Escape");
  await expect(link).toBeFocused();
  await searched.finished();
  await page.reload();
  await page.getByRole("button", { name: "Citation fixture: ordinary", exact: true }).click();
  await expect(link).toBeVisible();

  await search.click();
  await expect(search).toHaveAttribute("aria-pressed", "false");
  await (await send(page, "Citation fixture: web while off")).finished();
  await expect(page.getByText("A reply without web search.")).toBeVisible();
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await expect(page.getByText(/Automatic web search is off/)).toBeVisible();
  await page.reload();
  await expect(search).toHaveAttribute("aria-pressed", "false");
  await search.click();

  await selectModel(page, MODEL_ID);
  await (await send(page, "Citation fixture: web success with OpenAI")).finished();
  await expect(page.getByRole("button", { name: webSource })).toBeVisible();
  await (await send(page, "Citation fixture: web failure")).finished();
  await expect(page.getByText("Web search couldn’t complete.", { exact: true })).toBeVisible();
  await expect(page.getByText("The search did not provide sources.")).toBeVisible();
  await (await send(page, "Citation fixture: web reject")).finished();
  await expect(page.getByText("Web search was unavailable for this reply.")).toBeVisible();
  await expect(page.getByText("A reply without web search.")).toBeVisible();
});

for (const viewport of ["desktop", "mobile"] as const) {
  test.describe(viewport, () => {
    if (viewport === "mobile") {
      const { viewport, deviceScaleFactor, isMobile, hasTouch, userAgent } = devices["Pixel 7"];
      test.use({ viewport, deviceScaleFactor, isMobile, hasTouch, userAgent });
    }

    test("opens retrieved web and knowledge citations with workspace access checks", async ({ page, browser }) => {
      const activate = async (locator: ReturnType<Page["getByRole"]>) =>
        viewport === "mobile" ? locator.tap() : locator.click();
      const knowledgeName = `Citation fixture knowledge agent (${viewport})`;
      await login(page);
      await selectModel(page, CLAUDE_MODEL_ID);
      await (await send(page, `Citation fixture: web ${viewport}`)).finished();
      await activate(page.getByRole("button", { name: webSource }));
      const panel = page.getByRole("dialog", { name: "Sources" });
      await expect(panel.getByText("Release Notes")).toBeVisible();
      await activate(panel.getByRole("button", { name: "Close" }));

      const createdKb = await page.request.post("/api/kb", { data: { name: "Citation fixture KB" } });
      expect(createdKb.status(), await createdKb.text()).toBe(201);
      const { id: kbId } = await createdKb.json();
      const contentPath = `/api/kb/${kbId}/content`;
      const uploaded = await page.request.post(contentPath, { multipart: { name: "Shipping handbook", text: knowledgeText } });
      expect(uploaded.status(), await uploaded.text()).toBe(202);
      await expect.poll(async () => {
        const docs = await (await page.request.get(contentPath)).json();
        return docs[0]?.status?.toLowerCase();
      }).toBe("completed");

      const createdAgent = await page.request.post("/api/agents/builder", { data: {
        name: knowledgeName, description: "Look up shipping policy", instructions: "Use the workspace knowledge base.",
        model: { provider: "openai-chat", id: MODEL_ID }, knowledgeBaseId: kbId,
      } });
      expect(createdAgent.status(), await createdAgent.text()).toBe(201);
      const { id: agentId } = await createdAgent.json();
      await page.goto(`/app?agent=${agentId}`);
      const prompt = "Citation fixture: knowledge shipping";
      const reply = await send(page, prompt);
      await reply.finished();
      const { threadId } = reply.request().postDataJSON() as { threadId: string };
      const source = page.getByRole("button", { name: /Source: Shipping handbook/ });
      await expect(source).toBeVisible();
      await activate(source);
      await expect(panel.getByText(knowledgeText)).toBeVisible();
      await expect(panel.getByText("Workspace knowledge")).toBeVisible();
      await activate(panel.getByRole("button", { name: "Close" }));

      const reopenKnowledgeThread = () => page.goto(`/app?agent=${agentId}&thread=${threadId}`);
      await reopenKnowledgeThread();
      await expect(source).toBeVisible();

      const outsider = await browser.newContext({ baseURL: new URL(page.url()).origin });
      try {
        const otherPage = await outsider.newPage();
        await loginAs(otherPage, E2E_MEMBER_EMAIL, E2E_MEMBER_PASSWORD);
        const forbidden = await otherPage.request.get(contentPath);
        expect(forbidden.status()).toBe(404);
        expect(await forbidden.text()).not.toContain(knowledgeText);
      } finally {
        await outsider.close();
      }
      const deleted = await page.request.delete(`/api/kb/${kbId}`);
      expect(deleted.ok(), await deleted.text()).toBe(true);
      await reopenKnowledgeThread();
      await expect(page.getByText("The shipping cutoff is 2 p.m.", { exact: true })).toBeVisible();
      await expect(source).toHaveCount(0);
    });
  });
}
