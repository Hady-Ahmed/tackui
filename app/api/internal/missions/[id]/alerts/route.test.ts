import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { SYNTHETIC_ID } from "@/lib/auth/synthetic-id";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import { useRealPostgres } from "@/lib/db/test-postgres";
import { sendEmail } from "@/lib/email/client";
import { toPublicMission } from "@/lib/missions/public";
import { claimDueMission } from "@/lib/missions/scheduler";
import {
  createMission, createMissionCycle, finishMissionCycle, getMission, listMissionEvents,
  listMissionMessages, markMissionSeen, transitionMission, type CreateMissionInput,
} from "@/lib/missions/store";
import { createMissionCallbackToken, type MissionCallbackClaims } from "@/lib/missions/token";
import { POST } from "./route";

const background = vi.hoisted(() => [] as Array<() => Promise<void>>);
vi.mock("next/server", async (importOriginal) => ({
  ...await importOriginal<typeof import("next/server")>(),
  after: (callback: () => Promise<void>) => background.push(callback),
}));
vi.mock("@/lib/email/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/email/client")>(),
  sendEmail: vi.fn(),
}));

let restorePg: (() => void) | null = null;
const workerId = "alerts-worker";
const alert = { key: "stock-warning-sku-1", title: "Stock is low", detail: "Check stock for SKU 1 today." };

beforeAll(async () => {
  vi.stubEnv("AUTH_DISABLED", "true");
  vi.stubEnv("MISSION_CALLBACK_SECRET", "test-callback-secret-for-owner-alerts");
  restorePg = await useRealPostgres();
});
afterAll(() => {
  restorePg?.();
  vi.unstubAllEnvs();
});
beforeEach(async () => {
  background.length = 0;
  vi.mocked(sendEmail).mockClear();
  if (!restorePg) return;
  await runMigrations();
  await query("DELETE FROM missions");
});

async function activeCycle(overrides: Partial<CreateMissionInput> = {}) {
  const mission = await createMission({
    orgId: "alert-org", userId: SYNTHETIC_ID, userName: "Owner", userEmail: "owner@example.test",
    userRole: "admin", agentId: "agent", threadId: randomUUID(), title: "Manage inventory",
    goal: "Track inventory", successCriteria: null, constraints: null, approvalMode: "auto",
    maxCycles: 100, cycleTimeoutMinutes: 60, quietHours: null, minWakeMinutes: 5,
    emailNotifications: true, schedule: { frequency: "daily", time: "09:00", tz: "UTC" }, ...overrides,
  });
  const claim = await claimDueMission({ workerId, leaseTtlMs: 120_000, maxConcurrentPerUser: 3 });
  expect(claim?.id).toBe(mission.id);
  const runId = randomUUID();
  const { cycle } = await createMissionCycle({ missionId: mission.id, workerId, runId });
  const claims: MissionCallbackClaims = {
    missionId: mission.id, cycleId: cycle.id, runId, orgId: mission.orgId, userId: mission.userId,
  };
  return { mission, cycle, claims };
}

function send(id: string, token: string | null, body: unknown = alert) {
  return POST(new Request("https://tack.example/alerts", {
    method: "POST",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(body),
  }), { params: Promise.resolve({ id }) });
}

function sign(claims: MissionCallbackClaims) {
  return createMissionCallbackToken({ ...claims, ttlSeconds: 300 });
}

async function deliverEmails() {
  await Promise.all(background.splice(0).map((run) => run()));
}

it("posts an alert during the live cycle, deduplicates retries, and keeps email link-only", async (ctx) => {
  ctx.skip(!restorePg, "Real Postgres (Docker) unavailable");
  const { mission, cycle, claims } = await activeCycle();
  const token = sign(claims);
  const responses = await Promise.all([
    send(mission.id, token, { ...alert, detail: `${alert.detail} ${token}` }),
    send(mission.id, token, { ...alert, detail: `${alert.detail} ${token}` }),
  ]);
  expect(responses.map((res) => res.status).sort()).toEqual([200, 201]);
  const messages = (await listMissionMessages(mission.id)).filter(({ kind }) => kind === "alert");
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({
    role: "assistant", cycleId: cycle.id, content: `${alert.title}\n\n${alert.detail} [redacted]`,
  });
  const evidence = (await listMissionEvents(mission.id)).filter((event) => event.type === "alert_posted");
  expect(evidence.map(({ payload }) => payload)).toEqual([{ messageId: messages[0].id }]);
  const updated = (await getMission(mission.id))!;
  expect(toPublicMission(updated)).toMatchObject({
    status: "running", cyclesUsed: 1, needsAttention: true, hasUnreadAlert: true,
  });
  expect(updated.nextCheckInAt).toEqual(mission.nextCheckInAt);
  expect(updated.nextWakeAt).toEqual(mission.nextWakeAt);
  expect(sendEmail).not.toHaveBeenCalled();
  await deliverEmails();
  expect(sendEmail).toHaveBeenCalledOnce();
  const [recipient, email] = vi.mocked(sendEmail).mock.calls[0];
  expect(recipient).toBe("owner@example.test");
  expect(email.subject).toBe("Important mission update: Manage inventory");
  expect(email.text).toContain(`/app?mission=${mission.id}`);
  expect(email.text).not.toContain(alert.detail);

  await finishMissionCycle(cycle.id, "completed", {});
  const parked = await transitionMission({ id: mission.id, expected: "running", to: "waiting", leaseOwner: workerId });
  expect(toPublicMission(parked!)).toMatchObject({ needsAttention: true });
  const seen = (await markMissionSeen(mission.id))!;
  expect(toPublicMission(seen)).toMatchObject({ needsAttention: false, hasUnreadAlert: false });
});

it("checks authentication, ownership and run identity, and rejects expired or denied runs", async (ctx) => {
  ctx.skip(!restorePg, "Real Postgres (Docker) unavailable");
  const { mission, claims } = await activeCycle({
    toolPolicy: { default: "allow", rules: [{ tool: "notify_mission_owner", decision: "deny" }] },
  });
  const token = sign(claims);
  expect((await send(mission.id, null)).status).toBe(401);
  expect((await send(mission.id, "invalid")).status).toBe(401);
  expect((await send("different-mission", token)).status).toBe(403);
  expect((await send(mission.id, sign({ ...claims, userId: "someone-else" }))).status).toBe(403);
  expect((await send(mission.id, sign({ ...claims, orgId: "other-org" }))).status).toBe(403);
  expect((await send(mission.id, sign({ ...claims, runId: undefined }))).status).toBe(403);
  expect((await send(mission.id, sign({ ...claims, runId: "superseded-run" }))).status).toBe(403);
  expect((await send(mission.id, sign({ ...claims, cycleId: "other-cycle" }))).status).toBe(403);
  expect((await send("missing", sign({ ...claims, missionId: "missing" }))).status).toBe(404);
  expect((await send(mission.id, token)).status).toBe(403);
  await query("UPDATE missions SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [mission.id]);
  expect((await send(mission.id, token)).status).toBe(409);
  expect(background).toHaveLength(0);
  expect((await getMission(mission.id))?.hasUnreadAlert).toBe(false);
});

it("bounds incoming payloads and alert frequency even with email turned off", async (ctx) => {
  ctx.skip(!restorePg, "Real Postgres (Docker) unavailable");
  const { mission, claims } = await activeCycle({ emailNotifications: false });
  const token = sign(claims);
  expect((await send(mission.id, token, { ...alert, title: "" })).status).toBe(400);
  expect((await send(mission.id, token, { ...alert, detail: "x".repeat(8192) })).status).toBe(413);
  const responses = await Promise.all(
    Array.from({ length: 4 }, (_, index) => send(mission.id, token, { ...alert, key: `different-${index}` })),
  );
  expect(responses.map((res) => res.status).sort()).toEqual([201, 201, 201, 429]);
  expect((await listMissionMessages(mission.id)).filter(({ kind }) => kind === "alert")).toHaveLength(3);
  await deliverEmails();
  expect(sendEmail).not.toHaveBeenCalled();
});
