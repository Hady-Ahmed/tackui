import { describe, it, expect, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import { createMission } from "./store";
import {
  isMissionThread,
  missionRunThreadResponse,
  missionThreadResponse,
} from "./thread-guard";

const ORG = "org-guard";
const USER = "user-guard";

beforeEach(async () => {
  await runMigrations();
  await query("DELETE FROM missions");
  await query("DELETE FROM thread_metadata");
});

async function seedThread(): Promise<string> {
  const threadId = randomUUID();
  await createMission({
    orgId: ORG,
    userId: USER,
    userName: "Alice",
    userEmail: null,
    userRole: "user",
    model: { provider: "openai", id: "gpt-4o" }, tools: [], ownerAlerts: false,
    threadId,
    title: "Mission: test",
    goal: "Do the test.",
    successCriteria: null,
    constraints: null,
    maxCycles: 25,
    cycleTimeoutMinutes: 60,
    quietHours: null,
    minWakeMinutes: 5,
    emailNotifications: false,
  });
  return threadId;
}

describe("mission thread guard", () => {
  it("recognises a mission thread, scoped to its org", async () => {
    const threadId = await seedThread();
    expect(await isMissionThread(threadId)).toBe(true);
    expect(await isMissionThread(threadId, ORG)).toBe(true);
    expect(await isMissionThread(threadId, "other-org")).toBe(false);
    expect(await isMissionThread("not-a-mission")).toBe(false);
  });

  it("returns a 409 for a run shaped request on a mission thread", async () => {
    const threadId = await seedThread();
    const request = new Request("http://localhost/api/copilotkit/agent/a/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ threadId }),
    });

    const response = await missionRunThreadResponse(request);
    expect(response?.status).toBe(409);
    await expect(response?.json()).resolves.toMatchObject({
      code: "MISSION_THREAD",
    });
    // The guard clones the body so the runtime can still read it.
    await expect(request.json()).resolves.toMatchObject({ threadId });
  });

  it("passes a normal thread through unchanged", async () => {
    await seedThread();
    const request = new Request("http://localhost/api/copilotkit/agent/a/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ threadId: "normal-thread" }),
    });
    expect(await missionRunThreadResponse(request)).toBeNull();
  });

  it("leaves malformed and missing thread ids to the runtime", async () => {
    const malformed = new Request("http://localhost/api/copilotkit/agent/a/run", {
      method: "POST",
      body: "not json",
    });
    expect(await missionRunThreadResponse(malformed)).toBeNull();

    const missing = new Request("http://localhost/api/copilotkit/agent/a/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    expect(await missionRunThreadResponse(missing)).toBeNull();
  });

  it("builds the stable 409 response shape", async () => {
    const response = missionThreadResponse();
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      code: "MISSION_THREAD",
    });
  });
});
