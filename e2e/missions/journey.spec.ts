import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import type { MissionDetailResponse, PublicMission } from "@/lib/missions/public";
import { login, watchConsoleErrors } from "../helpers";
import {
  MODEL_ID, DRAFT_TITLE, HANDOFF_NOTE, LISTING_ID, PROVIDER_URL, RESULT, REVIEW_NOTE,
} from "./scenario.mjs";

test("launches a scheduled mission, wakes on a webhook, approves a tool, reviews failure and hands control back", async ({
  page, request,
}) => {
  const errors = watchConsoleErrors(page);
  // Provider assertions are independent of the app's own journal.
  async function providerState() {
    const response = await request.get(`${PROVIDER_URL}/scenario`);
    expect(response.ok()).toBe(true);
    return await response.json() as {
      writes: Array<{ listingId: number; title: string }>;
      modelRequests: string[];
      unexpected: string[];
    };
  }
  const sentryEvents = async () => (await request.get(`${PROVIDER_URL}/sentry-events`)).json();
  const priorErrors = await sentryEvents();
  await login(page);
  const mission = await test.step("Launch a daily mission and defer its first run", async () => {
    await page.getByRole("tab", { name: /^Missions/ }).click();
    await page.getByRole("tabpanel", { name: /^Missions/ }).getByRole("button", { name: "New mission", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "New mission" });
    await dialog.getByLabel("Model", { exact: true }).selectOption({ label: MODEL_ID });
    await dialog.getByRole("button", { name: "Expand Etsy", exact: true }).click();
    await dialog.getByRole("checkbox", { name: "Update listing", exact: true }).check();
    await dialog.getByRole("button", { name: "Daily", exact: true }).click();
    await dialog.getByLabel("Check-in time", { exact: true }).fill(
      new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString().slice(11, 16),
    );
    await dialog.getByLabel("Start working now", { exact: true }).uncheck();
    await dialog.getByLabel("Goal").fill("Review the draft listing when the shop sends a review request.");

    const [response] = await Promise.all([
      page.waitForResponse((res) => new URL(res.url()).pathname === "/api/missions" && res.request().method() === "POST"),
      dialog.getByRole("button", { name: "Schedule mission", exact: true }).click(),
    ]);
    expect(response.status(), await response.text()).toBe(201);
    const { mission } = await response.json() as { mission: PublicMission };
    expect(mission.status).toBe("waiting");
    expect(Date.parse(mission.nextCheckInAt!)).toBeGreaterThan(Date.now());
    expect(mission.nextWakeAt).toBe(mission.nextCheckInAt);
    await expect(dialog).toBeHidden();
    expect(await providerState()).toEqual({ writes: [], modelRequests: [], unexpected: [] });
    return mission;
  });

  async function detail(): Promise<MissionDetailResponse> {
    const response = await page.request.get(`/api/missions/${mission.id}?include=timeline,messages`);
    expect(response.ok()).toBe(true);
    return await response.json();
  }

  await test.step("Wake from a webhook before check-in and deduplicate its retry", async () => {
    await page.getByRole("button", { name: "Mission settings", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "Mission settings" });
    await settings.getByText("Run when something happens", { exact: true }).click();
    await settings.getByLabel("Name", { exact: true }).fill("Listing review");
    await settings.getByRole("button", { name: "Add webhook", exact: true }).click();
    const token = settings.getByLabel("Bearer token. Copy it now.", { exact: true });
    await expect(token).toBeVisible();
    const endpoint = await settings.getByLabel("Webhook URL", { exact: true }).inputValue();
    const delivery = {
      headers: { Authorization: `Bearer ${await token.inputValue()}`, "Idempotency-Key": randomUUID() },
      data: { type: "listing.review_requested", data: { listingId: LISTING_ID } },
    };
    const accepted = await request.post(endpoint, delivery);
    expect(accepted.status(), await accepted.text()).toBe(202);
    const duplicate = await request.post(endpoint, delivery);
    expect(duplicate.status()).toBe(200);
    expect(await duplicate.json()).toMatchObject({ duplicate: true });
    await settings.getByRole("button", { name: "Close", exact: true }).click();
  });

  await test.step("Approve the parked Etsy call and surface an uncertain write", async () => {
    await expect.poll(async () => {
      const snapshot = await detail();
      return { kind: snapshot.blocker?.kind, detail: snapshot.blocker?.detail };
    }, { timeout: 12_000 }).toMatchObject({ kind: "approval" });
    // The scheduled detail view polls slowly when the check-in is far away.
    // A reload also proves the approval card survives a new browser view.
    await page.reload();
    const approve = page.getByRole("button", { name: "Approve and continue", exact: true });
    await expect(approve).toBeVisible();
    const parked = await detail();
    expect(parked.latestCycle).toMatchObject({ status: "waiting_approval", wakeReason: "event" });
    expect(parked.mission.nextCheckInAt).toBe(mission.nextCheckInAt);
    expect(await providerState()).toEqual({ writes: [], modelRequests: ["event"], unexpected: [] });
    await approve.click();

    await expect(page.getByRole("heading", { name: "Mission needs a recovery review" })).toBeVisible({ timeout: 25_000 });
    const failed = await detail();
    expect(failed.mission.recoveryReview).toMatchObject({ reason: "tool_effects", tools: ["update_listing"] });
    expect(failed.timeline?.filter((event) => event.type === "trigger_received")).toHaveLength(1);
    expect(await providerState()).toEqual({
      writes: [{ listingId: LISTING_ID, title: DRAFT_TITLE }], modelRequests: ["event"], unexpected: [],
    });
  });

  await test.step("Review the result and take control of the next running cycle", async () => {
    await page.getByLabel("Recovery notes", { exact: true }).fill(REVIEW_NOTE);
    await page.getByRole("button", { name: "Confirm recovery review", exact: true }).click();
    await expect.poll(async () => (await providerState()).modelRequests).toEqual(["event", "recovery"]);
    expect((await detail()).mission.status).toBe("running");

    await page.getByRole("button", { name: "Take over", exact: true }).click();
    await expect(page.getByRole("heading", { name: "You’re in control", exact: true })).toBeVisible({ timeout: 40_000 });
    const held = await detail();
    expect(held.mission.status).toBe("paused");
    expect(held.latestCycle?.status).toBe("interrupted");
    expect(held.mission.takeover).toBeTruthy();
  });

  await test.step("Hand back with notes and settle a fresh run without another write", async () => {
    await page.getByLabel("Handoff notes", { exact: true }).fill(HANDOFF_NOTE);
    await page.getByRole("button", { name: "Hand back to agent", exact: true }).click();
    await expect.poll(async () => {
      const snapshot = await detail();
      return { status: snapshot.mission.status, report: snapshot.latestReport?.report };
    }, { timeout: 15_000 }).toMatchObject({
      status: "waiting", report: { status: "done", result: RESULT },
    });
    await expect(page.getByText(RESULT, { exact: true }).first()).toBeVisible({ timeout: 15_000 });

    const finished = await detail();
    expect(finished.mission).toMatchObject({
      status: "waiting", takeover: null, recoveryReview: null,
      nextCheckInAt: mission.nextCheckInAt, lastCheckInAt: null,
    });
    expect(finished.timeline?.map(({ type }) => type)).toEqual(expect.arrayContaining([
      "approval_requested", "recovery_needs_owner", "recovery_reviewed", "takeover_started", "mission_handed_back",
    ]));
    expect(await providerState()).toEqual({
      writes: [{ listingId: LISTING_ID, title: DRAFT_TITLE }],
      modelRequests: ["event", "recovery", "handoff", "report-acknowledged"],
      unexpected: [],
    });
    expect(errors).toEqual([]);
    expect(await sentryEvents()).toEqual(priorErrors);
  });
});
