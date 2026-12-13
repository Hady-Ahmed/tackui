/**
 * Mission HTTP routes. Real Postgres: creation takes a per-user advisory
 * lock, and the control plane relies on row locks/transactions that pg-mem
 * does not model faithfully.
 */
import { randomUUID } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { NextResponse } from "next/server";
import type { AgentEntry } from "@/lib/agents/agents.config";
import { useRealPostgres } from "@/lib/db/test-postgres";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";

vi.hoisted(() => {
  process.env.AGENTOS_BASE_URL = "http://agentos.test";
  process.env.AGENTOS_JWT_SECRET = "b".repeat(64);
});

vi.mock("@/lib/auth/context", () => ({
  getCurrentUser: vi.fn(),
}));
vi.mock("@/lib/agents/agent-store", () => ({
  getAgent: vi.fn(),
}));
vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));

import { GET as listGET, POST as createPOST } from "./route";
import {
  GET as detailGET,
  PATCH as detailPATCH,
  DELETE as detailDELETE,
} from "./[id]/route";
import { POST as seenPOST } from "./[id]/seen/route";
import { GET as messagesGET } from "./[id]/messages/route";
import { GET as timelineGET } from "./[id]/timeline/route";
import { POST as steerPOST } from "./[id]/steer/route";
import { POST as pausePOST } from "./[id]/pause/route";
import { POST as resumePOST } from "./[id]/resume/route";
import { POST as stopPOST } from "./[id]/stop/route";
import { POST as reopenPOST } from "./[id]/reopen/route";
import { POST as retryPOST } from "./[id]/retry/route";
import { POST as budgetPOST } from "./[id]/budget/route";
import { getCurrentUser } from "@/lib/auth/context";
import { getAgent } from "@/lib/agents/agent-store";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import {
  addMissionMessage,
  appendMissionEvent,
  createMission,
  createMissionCycle,
  finishMissionCycle,
  getMission,
  setCycleReportIfAbsent,
  type CreateMissionInput,
} from "@/lib/missions/store";
import type { Mission } from "@/lib/missions/types";

const USER = {
  id: "user-missions",
  role: "user",
  name: "Alice",
  email: "alice@example.com",
  orgId: "org-missions",
};
const OTHER = {
  id: "user-other",
  role: "user",
  name: "Bob",
  email: "bob@example.com",
  orgId: "org-missions",
};
const BUILDER_AGENT = {
  id: "agent-builder",
  name: "Draft agent",
  description: "",
  endpoint: "http://agent.test",
  orgId: USER.orgId,
  authMode: "none",
  origin: "builder",
  remoteAgentId: "remote-1",
} as AgentEntry;

let restorePg: (() => void) | null = null;
let pgStarted = false;

beforeAll(async () => {
  process.env.MISSION_CALLBACK_SECRET = "mission-route-test-secret-".padEnd(48, "x");
  restorePg = await useRealPostgres();
  pgStarted = restorePg !== null;
});

afterAll(() => {
  restorePg?.();
  restorePg = null;
  delete process.env.MISSION_CALLBACK_SECRET;
});

beforeEach(async () => {
  vi.mocked(getCurrentUser).mockResolvedValue(USER);
  vi.mocked(getAgent).mockResolvedValue(BUILDER_AGENT);
  vi.mocked(checkUserLimit).mockReturnValue(null);
  if (!pgStarted) return;
  await runMigrations();
  await query("DELETE FROM missions");
  await query("DELETE FROM thread_metadata");
  await query("DELETE FROM agent_runs");
  await query("DELETE FROM run_state");
  await query("DELETE FROM thread_messages");
  await query("DELETE FROM deleted_threads");
});

function itPg(name: string, fn: () => Promise<void>): void {
  it(name, async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    await fn();
  });
}

let threadSeq = 0;

function missionInput(
  overrides: Partial<CreateMissionInput> = {},
): CreateMissionInput {
  threadSeq += 1;
  return {
    orgId: USER.orgId,
    userId: USER.id,
    userName: USER.name,
    userEmail: USER.email,
    userRole: USER.role,
    agentId: BUILDER_AGENT.id,
    threadId: `thread-${randomUUID()}-${threadSeq}`,
    title: "Mission: five drafts",
    goal: "Create five draft listings.",
    successCriteria: "Five drafts exist.",
    constraints: "Never publish.",
    approvalMode: "ask_before_risky",
    maxCycles: 100,
    cycleTimeoutMinutes: 60,
    quietHours: null,
    minWakeMinutes: 5,
    emailNotifications: false,
    ...overrides,
  };
}

async function seedMission(
  overrides: Partial<CreateMissionInput> = {},
): Promise<Mission> {
  return createMission(missionInput(overrides));
}

function params(id: string) {
  return { params: Promise.resolve({ id }) };
}

function post(path: string, body?: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    ...(body === undefined
      ? {}
      : {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
  });
}

function patch(path: string, body: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function makeRunning(
  mission: Mission,
  worker = "worker-a",
): Promise<void> {
  await query(
    `UPDATE missions SET status='running', lease_owner=$2,
       lease_expires_at=now() + interval '5 minutes' WHERE id=$1`,
    [mission.id, worker],
  );
}

describe("GET /api/missions", () => {
  it("returns 401 when unauthenticated", async () => {
    vi.mocked(getCurrentUser).mockResolvedValueOnce(null);
    const res = await listGET();
    expect(res.status).toBe(401);
  });

  itPg("lists only the caller's missions", async () => {
    const mine = await seedMission();
    await seedMission({ userId: OTHER.id, userName: OTHER.name });

    const res = await listGET();
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ id: string; title: string }>;
    expect(body.map((mission) => mission.id)).toEqual([mine.id]);
  });

  it("returns 503 when MISSION_CALLBACK_SECRET is missing", async () => {
    const saved = process.env.MISSION_CALLBACK_SECRET;
    delete process.env.MISSION_CALLBACK_SECRET;
    try {
      const res = await listGET();
      expect(res.status).toBe(503);
      await expect(res.json()).resolves.toMatchObject({
        code: "MISSIONS_NOT_CONFIGURED",
      });
    } finally {
      process.env.MISSION_CALLBACK_SECRET = saved;
    }
  });

  it("returns 429 when rate limited", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 }),
    );
    const res = await listGET();
    expect(res.status).toBe(429);
  });
});

describe("POST /api/missions", () => {
  itPg("creates a queued mission on a builder agent", async () => {
    const res = await createPOST(
      post("/api/missions", {
        agentId: BUILDER_AGENT.id,
        goal: "Create five draft listings.",
        successCriteria: "Five drafts exist.",
      }),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      mission: { id: string; title: string; status: string; threadId: string };
    };
    expect(body.mission.status).toBe("queued");
    expect(body.mission.title).toBe("Mission: Create five draft listings.");

    const meta = await query<{ title: string; agent_id: string }>(
      `SELECT title, agent_id FROM thread_metadata WHERE thread_id = $1`,
      [body.mission.threadId],
    );
    expect(meta.rows[0]).toMatchObject({
      title: "Mission: Create five draft listings.",
      agent_id: BUILDER_AGENT.id,
    });
  });

  itPg("rejects a non-builder agent", async () => {
    vi.mocked(getAgent).mockResolvedValueOnce({
      ...BUILDER_AGENT,
      origin: "manual",
      remoteAgentId: undefined,
    });
    const res = await createPOST(
      post("/api/missions", { agentId: "manual-agent", goal: "Do work" }),
    );
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      code: "MISSION_AGENT_INVALID",
    });
  });

  itPg("rejects a missing agent", async () => {
    vi.mocked(getAgent).mockResolvedValueOnce(null);
    const res = await createPOST(
      post("/api/missions", { agentId: "missing", goal: "Do work" }),
    );
    expect(res.status).toBe(400);
  });

  itPg("returns 503 when the AgentOS endpoint cannot be resolved", async () => {
    vi.mocked(getAgent).mockResolvedValueOnce({
      ...BUILDER_AGENT,
      remoteAgentId: undefined,
    });
    const res = await createPOST(
      post("/api/missions", { agentId: BUILDER_AGENT.id, goal: "Do work" }),
    );
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toMatchObject({
      code: "MISSION_AGENT_UNAVAILABLE",
    });
  });

  itPg("rejects creation at the active cap", async () => {
    process.env.MISSION_ACTIVE_LIMIT = "2";
    try {
      await seedMission();
      await seedMission();
      const res = await createPOST(
        post("/api/missions", {
          agentId: BUILDER_AGENT.id,
          goal: "Create five draft listings.",
        }),
      );
      expect(res.status).toBe(409);
      await expect(res.json()).resolves.toMatchObject({ code: "MISSION_LIMIT" });
    } finally {
      delete process.env.MISSION_ACTIVE_LIMIT;
    }
  });

  it("returns 400 for an invalid body", async () => {
    const res = await createPOST(post("/api/missions", { agentId: "a" }));
    expect(res.status).toBe(400);
  });
});

describe("GET /api/missions/:id", () => {
  itPg("returns detail with the latest report, timeline, and messages", async () => {
    const mission = await seedMission();
    await addMissionMessage({
      missionId: mission.id,
      role: "user",
      kind: "steer",
      content: "Please use the blue template.",
      consumed: false,
    });
    await appendMissionEvent(mission.id, "test_event", { hello: "world" });
    await makeRunning(mission);
    await query(
      `UPDATE missions SET lease_heartbeat_at = now() WHERE id = $1`,
      [mission.id],
    );
    const { cycle } = await createMissionCycle({
      missionId: mission.id,
      workerId: "worker-a",
      runId: "run-1",
    });
    await setCycleReportIfAbsent(cycle.id, {
      status: "continue",
      summary: "Two drafts created.",
      next_step: "Create three more.",
    });
    await finishMissionCycle(cycle.id, "completed");

    const res = await detailGET(
      new Request(`http://localhost/api/missions/${mission.id}?include=timeline,messages`),
      params(mission.id),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      mission: {
        id: string;
        status: string;
        leaseHeartbeatAt: string | null;
      };
      latestReport: { report: { summary: string } } | null;
      timeline: Array<{ type: string }>;
      messages: Array<{ content: string }>;
    };
    expect(body.mission.id).toBe(mission.id);
    expect(typeof body.mission.leaseHeartbeatAt).toBe("string");
    // The lease owner is worker identity; the detail exposes liveness only.
    expect(body.mission).not.toHaveProperty("leaseOwner");
    expect(body.latestReport?.report.summary).toBe("Two drafts created.");
    expect(body.timeline.map((event) => event.type)).toContain("test_event");
    expect(body.messages.map((message) => message.content)).toContain(
      "Please use the blue template.",
    );
  });

  itPg("returns only messages after the messagesAfter cursor", async () => {
    const mission = await seedMission();
    const first = await addMissionMessage({
      missionId: mission.id,
      role: "user",
      kind: "steer",
      content: "First.",
    });
    const second = await addMissionMessage({
      missionId: mission.id,
      role: "user",
      kind: "steer",
      content: "Second.",
    });

    const res = await detailGET(
      new Request(
        `http://localhost/api/missions/${mission.id}?include=messages&messagesAfter=${first.seq}`,
      ),
      params(mission.id),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<{ seq: number; content: string }>;
      messagesCursor: number;
    };
    expect(body.messages.map((message) => message.content)).toEqual(["Second."]);
    expect(body.messagesCursor).toBe(second.seq);
  });

  itPg("returns 404 for another user's mission", async () => {
    const mission = await seedMission();
    vi.mocked(getCurrentUser).mockResolvedValueOnce(OTHER);
    const res = await detailGET(
      new Request(`http://localhost/api/missions/${mission.id}`),
      params(mission.id),
    );
    expect(res.status).toBe(404);
  });

  itPg("rejects an unsupported include value", async () => {
    const mission = await seedMission();
    const res = await detailGET(
      new Request(`http://localhost/api/missions/${mission.id}?include=secrets`),
      params(mission.id),
    );
    expect(res.status).toBe(400);
  });
});

describe("PATCH/DELETE /api/missions/:id", () => {
  itPg("renames the mission and mirrors the title onto the thread", async () => {
    const mission = await seedMission();
    const res = await detailPATCH(
      patch(`/api/missions/${mission.id}`, { title: "Renamed mission" }),
      params(mission.id),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { mission: { title: string } };
    expect(body.mission.title).toBe("Renamed mission");

    const meta = await query<{ title: string }>(
      `SELECT title FROM thread_metadata WHERE thread_id = $1`,
      [mission.threadId],
    );
    expect(meta.rows[0]?.title).toBe("Renamed mission");
  });

  itPg("updates the email opt-in", async () => {
    const mission = await seedMission();
    const res = await detailPATCH(
      patch(`/api/missions/${mission.id}`, { emailNotifications: true }),
      params(mission.id),
    );
    expect(res.status).toBe(200);
    expect((await getMission(mission.id))?.emailNotifications).toBe(true);
  });

  itPg("returns 404 for another user", async () => {
    const mission = await seedMission();
    vi.mocked(getCurrentUser).mockResolvedValueOnce(OTHER);
    const res = await detailPATCH(
      patch(`/api/missions/${mission.id}`, { title: "Hijacked" }),
      params(mission.id),
    );
    expect(res.status).toBe(404);
  });

  itPg("returns 404 when another user deletes the mission", async () => {
    const mission = await seedMission();
    vi.mocked(getCurrentUser).mockResolvedValueOnce(OTHER);
    const res = await detailDELETE(
      new Request(`http://localhost/api/missions/${mission.id}`, { method: "DELETE" }),
      params(mission.id),
    );
    expect(res.status).toBe(404);
    expect(await getMission(mission.id)).not.toBeNull();
  });

  itPg("deletes the mission, thread rows, and tombstones the thread id", async () => {
    const mission = await seedMission();
    await query(
      `INSERT INTO agent_runs (thread_id, run_id)
       VALUES ($1, $2)`,
      [mission.threadId, randomUUID()],
    );

    const res = await detailDELETE(
      new Request(`http://localhost/api/missions/${mission.id}`, { method: "DELETE" }),
      params(mission.id),
    );
    expect(res.status).toBe(204);
    expect(await getMission(mission.id)).toBeNull();
    const meta = await query(`SELECT 1 FROM thread_metadata WHERE thread_id = $1`, [
      mission.threadId,
    ]);
    expect(meta.rowCount).toBe(0);
    const tombstone = await query(
      `SELECT 1 FROM deleted_threads WHERE thread_id = $1`,
      [mission.threadId],
    );
    expect(tombstone.rowCount).toBe(1);
  });

  itPg("refuses deletion while a worker holds a live lease", async () => {
    const mission = await seedMission();
    await makeRunning(mission);
    const res = await detailDELETE(
      new Request(`http://localhost/api/missions/${mission.id}`, { method: "DELETE" }),
      params(mission.id),
    );
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({ code: "MISSION_LIVE" });
    expect(await getMission(mission.id)).not.toBeNull();
  });
});

describe("mission control routes", () => {
  itPg("clears needs_attention via /seen", async () => {
    const mission = await seedMission();
    await query(`UPDATE missions SET needs_attention = true WHERE id=$1`, [
      mission.id,
    ]);
    const res = await seenPOST(post(`/api/missions/${mission.id}/seen`), params(mission.id));
    expect(res.status).toBe(200);
    expect((await getMission(mission.id))?.needsAttention).toBe(false);
  });

  itPg("steers a queued mission into a due wake", async () => {
    const mission = await seedMission();
    const res = await steerPOST(
      post(`/api/missions/${mission.id}/steer`, { message: "Use blue." }),
      params(mission.id),
    );
    expect(res.status).toBe(200);
    const updated = await getMission(mission.id);
    expect(updated?.status).toBe("queued");
    expect(updated?.wakeReason).toBe("steer");
  });

  itPg("stores a steer without waking a blocked mission", async () => {
    const mission = await seedMission();
    await query(`UPDATE missions SET status='blocked' WHERE id=$1`, [mission.id]);
    const res = await steerPOST(
      post(`/api/missions/${mission.id}/steer`, { message: "Here is the answer." }),
      params(mission.id),
    );
    expect(res.status).toBe(200);
    expect((await getMission(mission.id))?.status).toBe("blocked");
    expect(res.status).toBe(200);
  });

  itPg("pauses an idle mission synchronously", async () => {
    const mission = await seedMission();
    const res = await pausePOST(post(`/api/missions/${mission.id}/pause`), params(mission.id));
    expect(res.status).toBe(200);
    const paused = await getMission(mission.id);
    expect(paused?.status).toBe("paused");
    expect(paused?.pausedReason).toBe("user");
  });

  itPg("queues a pause command for a running mission", async () => {
    const mission = await seedMission();
    await makeRunning(mission);
    const res = await pausePOST(post(`/api/missions/${mission.id}/pause`), params(mission.id));
    expect(res.status).toBe(200);
    expect((await getMission(mission.id))?.status).toBe("running");
    const commands = await query<{ type: string; status: string }>(
      `SELECT type, status FROM mission_commands WHERE mission_id=$1`,
      [mission.id],
    );
    expect(commands.rows).toEqual([{ type: "pause", status: "pending" }]);
  });

  itPg("resumes a paused mission and resets a failure pause", async () => {
    const mission = await seedMission();
    await query(
      `UPDATE missions SET status='paused', paused_reason='failures',
         consecutive_failures=3 WHERE id=$1`,
      [mission.id],
    );
    const res = await resumePOST(post(`/api/missions/${mission.id}/resume`), params(mission.id));
    expect(res.status).toBe(200);
    const resumed = await getMission(mission.id);
    expect(resumed?.status).toBe("queued");
    expect(resumed?.consecutiveFailures).toBe(0);
  });

  itPg("refuses to resume a budget pause without headroom", async () => {
    const mission = await seedMission({ maxCycles: 25 });
    await query(
      `UPDATE missions SET status='paused', paused_reason='budget',
         cycles_used=25 WHERE id=$1`,
      [mission.id],
    );
    const res = await resumePOST(post(`/api/missions/${mission.id}/resume`), params(mission.id));
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      code: "MISSION_BUDGET_EXHAUSTED",
    });
  });

  itPg("stops an idle mission", async () => {
    const mission = await seedMission();
    const res = await stopPOST(post(`/api/missions/${mission.id}/stop`), params(mission.id));
    expect(res.status).toBe(200);
    expect((await getMission(mission.id))?.status).toBe("cancelled");
  });

  itPg("queues a stop command for a running mission", async () => {
    const mission = await seedMission();
    await makeRunning(mission);
    const res = await stopPOST(post(`/api/missions/${mission.id}/stop`), params(mission.id));
    expect(res.status).toBe(200);
    expect((await getMission(mission.id))?.status).toBe("running");
    const commands = await query<{ type: string }>(
      `SELECT type FROM mission_commands WHERE mission_id=$1`,
      [mission.id],
    );
    expect(commands.rows.map((command) => command.type)).toEqual(["stop"]);
  });

  itPg("reopens a completed mission with a queued reply", async () => {
    const mission = await seedMission();
    await query(
      `UPDATE missions SET status='completed', cycles_used=1 WHERE id=$1`,
      [mission.id],
    );
    const res = await reopenPOST(
      post(`/api/missions/${mission.id}/reopen`, { message: "Add two more." }),
      params(mission.id),
    );
    expect(res.status).toBe(200);
    const reopened = await getMission(mission.id);
    expect(reopened?.status).toBe("queued");
    expect(reopened?.wakeReason).toBe("reopen");
    const messages = await query<{ content: string; consumed_at: Date | null }>(
      `SELECT content, consumed_at FROM mission_messages
       WHERE mission_id=$1 AND kind='steer'`,
      [mission.id],
    );
    expect(messages.rows).toEqual([
      { content: "Add two more.", consumed_at: null },
    ]);
  });

  itPg("reopens a completed mission with an empty body", async () => {
    const mission = await seedMission();
    await query(`UPDATE missions SET status='completed' WHERE id=$1`, [
      mission.id,
    ]);
    const res = await reopenPOST(
      post(`/api/missions/${mission.id}/reopen`),
      params(mission.id),
    );
    expect(res.status).toBe(200);
    const reopened = await getMission(mission.id);
    expect(reopened?.status).toBe("queued");
    const steers = await query(
      `SELECT 1 FROM mission_messages WHERE mission_id=$1 AND kind='steer'`,
      [mission.id],
    );
    expect(steers.rowCount).toBe(0);
  });

  itPg("refuses idle actions in an invalid state", async () => {
    const queued = await seedMission();
    const resumeQueued = await resumePOST(
      post(`/api/missions/${queued.id}/resume`),
      params(queued.id),
    );
    expect(resumeQueued.status).toBe(409);
    await expect(resumeQueued.json()).resolves.toMatchObject({
      code: "MISSION_INVALID_STATE",
    });

    const cancelled = await seedMission();
    await query(`UPDATE missions SET status='cancelled' WHERE id=$1`, [
      cancelled.id,
    ]);
    const stopCancelled = await stopPOST(
      post(`/api/missions/${cancelled.id}/stop`),
      params(cancelled.id),
    );
    expect(stopCancelled.status).toBe(409);
    const steerCancelled = await steerPOST(
      post(`/api/missions/${cancelled.id}/steer`, { message: "Too late." }),
      params(cancelled.id),
    );
    expect(steerCancelled.status).toBe(409);
  });

  itPg("refuses reopen at the active cap", async () => {
    process.env.MISSION_ACTIVE_LIMIT = "1";
    try {
      await seedMission();
      const completed = await seedMission();
      await query(`UPDATE missions SET status='completed' WHERE id=$1`, [
        completed.id,
      ]);
      const res = await reopenPOST(
        post(`/api/missions/${completed.id}/reopen`, {}),
        params(completed.id),
      );
      expect(res.status).toBe(409);
      await expect(res.json()).resolves.toMatchObject({ code: "MISSION_LIMIT" });
    } finally {
      delete process.env.MISSION_ACTIVE_LIMIT;
    }
  });

  itPg("retries a failed mission and resets its failure counter", async () => {
    const mission = await seedMission();
    await query(
      `UPDATE missions SET status='failed', consecutive_failures=3 WHERE id=$1`,
      [mission.id],
    );
    const res = await retryPOST(post(`/api/missions/${mission.id}/retry`), params(mission.id));
    expect(res.status).toBe(200);
    const retried = await getMission(mission.id);
    expect(retried?.status).toBe("queued");
    expect(retried?.consecutiveFailures).toBe(0);
  });

  itPg("tops up the budget and resumes a budget pause atomically", async () => {
    const mission = await seedMission({ maxCycles: 25 });
    await query(
      `UPDATE missions SET status='paused', paused_reason='budget',
         cycles_used=25 WHERE id=$1`,
      [mission.id],
    );
    const res = await budgetPOST(
      post(`/api/missions/${mission.id}/budget`, { maxCycles: 75 }),
      params(mission.id),
    );
    expect(res.status).toBe(200);
    const topped = await getMission(mission.id);
    expect(topped?.maxCycles).toBe(75);
    expect(topped?.status).toBe("queued");
  });

  itPg("applies a top-up without changing a non-budget state", async () => {
    const mission = await seedMission({ maxCycles: 25 });
    const res = await budgetPOST(
      post(`/api/missions/${mission.id}/budget`, { maxCycles: 50 }),
      params(mission.id),
    );
    expect(res.status).toBe(200);
    const topped = await getMission(mission.id);
    expect(topped?.maxCycles).toBe(50);
    expect(topped?.status).toBe("queued");
  });

  itPg("treats a repeated absolute top-up as a no-op", async () => {
    const mission = await seedMission({ maxCycles: 25 });
    const first = await budgetPOST(
      post(`/api/missions/${mission.id}/budget`, { maxCycles: 50 }),
      params(mission.id),
    );
    expect(first.status).toBe(200);
    const replay = await budgetPOST(
      post(`/api/missions/${mission.id}/budget`, { maxCycles: 50 }),
      params(mission.id),
    );
    expect(replay.status).toBe(200);
    expect((await getMission(mission.id))?.maxCycles).toBe(50);
  });

  itPg("rejects a top-up step larger than 500", async () => {
    const mission = await seedMission({ maxCycles: 100 });
    const res = await budgetPOST(
      post(`/api/missions/${mission.id}/budget`, { maxCycles: 601 }),
      params(mission.id),
    );
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ code: "MISSION_BUDGET_STEP" });
  });

  itPg("returns 404 for another user's control action", async () => {
    const mission = await seedMission();
    vi.mocked(getCurrentUser).mockResolvedValueOnce(OTHER);
    const res = await pausePOST(post(`/api/missions/${mission.id}/pause`), params(mission.id));
    expect(res.status).toBe(404);
  });
});

describe("mission read sub-routes", () => {
  itPg("pages messages and returns 404 for another user", async () => {
    const mission = await seedMission();
    await addMissionMessage({
      missionId: mission.id,
      role: "user",
      kind: "steer",
      content: "A later message.",
    });
    const res = await messagesGET(
      new Request(`http://localhost/api/missions/${mission.id}/messages?limit=10`),
      params(mission.id),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: Array<{ content: string }> };
    expect(body.messages.map((message) => message.content)).toContain(
      "A later message.",
    );

    vi.mocked(getCurrentUser).mockResolvedValueOnce(OTHER);
    const denied = await messagesGET(
      new Request(`http://localhost/api/missions/${mission.id}/messages`),
      params(mission.id),
    );
    expect(denied.status).toBe(404);
  });

  itPg("returns timeline events after a cursor", async () => {
    const mission = await seedMission();
    const first = await appendMissionEvent(mission.id, "first_event", {});
    const second = await appendMissionEvent(mission.id, "second_event", {});
    const res = await timelineGET(
      new Request(`http://localhost/api/missions/${mission.id}/timeline?after=${first.id}`),
      params(mission.id),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { events: Array<{ id: number; type: string }> };
    expect(body.events.map((event) => event.id)).toEqual([second.id]);
  });

  itPg("seeds the newest timeline page with order=desc", async () => {
    const mission = await seedMission();
    const first = await appendMissionEvent(mission.id, "first_event", {});
    const second = await appendMissionEvent(mission.id, "second_event", {});
    const third = await appendMissionEvent(mission.id, "third_event", {});

    const res = await timelineGET(
      new Request(
        `http://localhost/api/missions/${mission.id}/timeline?order=desc`,
      ),
      params(mission.id),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      events: Array<{ id: number; type: string }>;
    };
    expect(body.events.slice(0, 3).map((event) => event.id)).toEqual([
      third.id,
      second.id,
      first.id,
    ]);
    expect(body.events.at(-1)?.type).toBe("mission_created");

    const invalid = await timelineGET(
      new Request(
        `http://localhost/api/missions/${mission.id}/timeline?order=sideways`,
      ),
      params(mission.id),
    );
    expect(invalid.status).toBe(400);
  });
});
