/**
 * Mission HTTP routes. Real Postgres: creation takes a per-user advisory
 * lock, and the control plane relies on row locks/transactions that pg-mem
 * does not model faithfully.
 */
import { randomUUID } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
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
vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));
vi.mock("@/lib/agents/builder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agents/builder")>();
  return { ...actual, fetchPlatformCatalog: vi.fn(), fetchAgentosModels: vi.fn(), fetchBuilderTools: vi.fn() };
});
vi.mock("@/lib/storage/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/storage/client")>();
  return { ...actual, deleteObject: vi.fn() };
});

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
import { POST as takeoverPOST } from "./[id]/takeover/route";
import { POST as handBackPOST } from "./[id]/takeover/return/route";
import { POST as reopenPOST } from "./[id]/reopen/route";
import { POST as retryPOST } from "./[id]/retry/route";
import { POST as recoveryPOST } from "./[id]/recovery/route";
import { POST as toolAttemptPOST } from "@/app/api/internal/missions/[id]/tool-attempts/route";
import { POST as triggerDeliveryPOST } from "@/app/api/internal/mission-triggers/[triggerId]/route";
import { GET as appCallbackGET } from "@/app/api/apps/callback/route";
import { createMissionCallbackToken } from "@/lib/missions/token";
import { POST as budgetPOST } from "./[id]/budget/route";
import { POST as resolvePOST } from "./[id]/blockers/[bid]/resolve/route";
import { POST as secretPOST } from "./[id]/blockers/[bid]/secret/route";
import { POST as approvalPOST } from "./[id]/approvals/[bid]/route";
import { GET as triggersGET, POST as triggersPOST } from "./[id]/triggers/route";
import { DELETE as triggersDELETE, PATCH as triggersPATCH } from "./[id]/triggers/[triggerId]/route";
import { enqueueTriggerEvent, findIncomingTrigger, verifyTriggerDelivery } from "@/lib/missions/trigger-store";
import { saveConnectionApp, storeConnectionTokens } from "@/lib/integrations/connections";
import { getCurrentUser } from "@/lib/auth/context";
import { fetchAgentosModels, fetchBuilderTools, fetchPlatformCatalog } from "@/lib/agents/builder";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import {
  addMissionMessage,
  appendMissionEvent,
  createMission,
  createMissionCycle,
  finishMissionCycle,
  getMission,
  getOpenMissionBlocker,
  listMissionMessages,
  openMissionBlocker,
  setCycleReportIfAbsent,
  type CreateMissionInput,
} from "@/lib/missions/store";
import {
  getCredentialDecrypted,
  setCredential,
} from "@/lib/credentials/credential-store";
import { resolveConnectionBlockers } from "@/lib/missions/actions";
import { upsertConnector } from "@/lib/connectors/connector-store";
import type { Mission } from "@/lib/missions/types";
import { deleteObject } from "@/lib/storage/client";
import { cleanUpMissionSessions } from "@/lib/missions/session-cleanup";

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
  vi.mocked(fetchAgentosModels).mockResolvedValue([{
    ...{ provider: "openai", id: "gpt-4o" }, name: "OpenAIChat", requires_key: true, dep_key: "openai_api_key", platform_tier: false,
  }]);
  vi.mocked(fetchBuilderTools).mockResolvedValue([{
    toolkit: "example", name: "find_orders", label: "Find orders", requires_key: null,
    platform_fallback: false, fallback_env: null, credentials: [],
  }, {
    toolkit: "etsy", name: "etsy_create_draft", label: "Etsy draft", requires_key: null,
    platform_fallback: false, fallback_env: null, credentials: [],
  }]);
  vi.mocked(getCurrentUser).mockResolvedValue(USER);
  vi.mocked(checkUserLimit).mockReturnValue(null);
  vi.mocked(fetchPlatformCatalog).mockResolvedValue({
    providers: [],
    tools: [],
  });
  vi.mocked(deleteObject).mockReset().mockResolvedValue(undefined);
  if (!pgStarted) return;
  await runMigrations();
  await query("DELETE FROM missions");
  await query("DELETE FROM mission_session_cleanup");
  await query("DELETE FROM thread_metadata");
  await query("DELETE FROM agent_runs");
  await query("DELETE FROM run_state");
  await query("DELETE FROM thread_messages");
  await query("DELETE FROM deleted_threads");
  await query("DELETE FROM credentials");
  await query("DELETE FROM connectors");
  await query("DELETE FROM oauth_connections");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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
    model: { provider: "openai", id: "gpt-4o" }, tools: [], ownerAlerts: false,
    threadId: `thread-${randomUUID()}-${threadSeq}`,
    title: "Mission: five drafts",
    goal: "Create five draft listings.",
    successCriteria: "Five drafts exist.",
    constraints: "Never publish.",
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

function blockerParams(id: string, bid: string) {
  return { params: Promise.resolve({ id, bid }) };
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

async function seedBlockedMission(options: {
  kind: "input" | "secret" | "connection" | "tool" | "approval";
  payload: Record<string, unknown>;
  title?: string;
  detail?: string;
  tools?: CreateMissionInput["tools"];
}): Promise<{ mission: Mission; blockerId: string }> {
  const mission = await seedMission({ tools: options.tools ?? [] });
  await query(
    `UPDATE missions SET status='blocked', needs_attention=true WHERE id=$1`,
    [mission.id],
  );
  const blocker = await openMissionBlocker({
    missionId: mission.id,
    kind: options.kind,
    title: options.title ?? "Mission needs you",
    detail: options.detail ?? "The agent needs something to continue.",
    payload: options.payload,
  });
  return { mission, blockerId: blocker.id };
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
  itPg("creates a queued model-only mission without a saved agent", async () => {
    const res = await createPOST(
      post("/api/missions", {
        model: { provider: "openai", id: "gpt-4o" }, tools: [], ownerAlerts: false,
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
      agent_id: `mission-${body.mission.id}`,
    });
  });

  itPg("rejects creation at the active cap", async () => {
    process.env.MISSION_ACTIVE_LIMIT = "2";
    try {
      await seedMission();
      await seedMission();
      const res = await createPOST(
        post("/api/missions", {
          model: { provider: "openai", id: "gpt-4o" }, tools: [], ownerAlerts: false,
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
      leaseStaleAfterMs: number;
    };
    expect(body.mission.id).toBe(mission.id);
    expect(typeof body.mission.leaseHeartbeatAt).toBe("string");
    expect(body.leaseStaleAfterMs).toBeGreaterThan(0);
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
    expect((await query("SELECT 1 FROM mission_session_cleanup")).rowCount).toBe(0);
  });

  itPg("deletes the mission and thread rows, tombstones the thread, and queues AgentOS cleanup", async () => {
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
    expect((await query("SELECT mission_id, thread_id, attempts FROM mission_session_cleanup")).rows)
      .toEqual([{ mission_id: mission.id, thread_id: mission.threadId, attempts: 0 }]);
  });

  itPg("backs off AgentOS failures and retries cleanup after the Mission is gone", async () => {
    const mission = await seedMission({ threadId: randomUUID() });
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error("connection refused"))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const res = await detailDELETE(
      new Request(`http://localhost/api/missions/${mission.id}`, { method: "DELETE" }),
      params(mission.id),
    );
    expect(res.status).toBe(204);
    expect(await getMission(mission.id)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    for (const attempts of [1, 2]) {
      await cleanUpMissionSessions();
      expect((await query(
        "SELECT attempts, next_attempt_at > now() AS deferred FROM mission_session_cleanup",
      )).rows).toEqual([{ attempts, deferred: true }]);
      await cleanUpMissionSessions();
      expect(fetchMock).toHaveBeenCalledTimes(attempts);
      await query("UPDATE mission_session_cleanup SET next_attempt_at = now() WHERE mission_id = $1", [mission.id]);
    }

    await Promise.all([cleanUpMissionSessions(), cleanUpMissionSessions()]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenLastCalledWith(
      `http://agentos.test/platform/missions/${mission.id}/sessions/${mission.threadId}`,
      expect.objectContaining({ method: "DELETE" }),
    );
    expect((await query("SELECT 1 FROM mission_session_cleanup")).rowCount).toBe(0);
  });

  itPg("removes artifact objects after the mission delete commits", async () => {
    const mission = await seedMission();
    const key = `missions/${mission.id}/artifact-object`;
    await query(
      `INSERT INTO artifacts (id, org_id, user_id, mission_id, cycle_id, name,
         mime, size, storage_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        randomUUID(),
        USER.orgId,
        USER.id,
        mission.id,
        "cycle-1",
        "draft.png",
        "image/png",
        10,
        key,
      ],
    );

    const res = await detailDELETE(
      new Request(`http://localhost/api/missions/${mission.id}`, { method: "DELETE" }),
      params(mission.id),
    );

    expect(res.status).toBe(204);
    expect(deleteObject).toHaveBeenCalledWith(key);
    const rows = await query(`SELECT 1 FROM artifacts WHERE mission_id = $1`, [
      mission.id,
    ]);
    expect(rows.rowCount).toBe(0);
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
    expect((await query("SELECT 1 FROM mission_session_cleanup")).rowCount).toBe(0);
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

  itPg("pages backward through older timeline events with before", async () => {
    const mission = await seedMission();
    const first = await appendMissionEvent(mission.id, "first_event", {});
    const second = await appendMissionEvent(mission.id, "second_event", {});
    const third = await appendMissionEvent(mission.id, "third_event", {});

    const res = await timelineGET(
      new Request(
        `http://localhost/api/missions/${mission.id}/timeline?order=desc&before=${third.id}`,
      ),
      params(mission.id),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      events: Array<{ id: number; type: string }>;
    };
    expect(body.events.slice(0, 2).map((event) => event.id)).toEqual([
      second.id,
      first.id,
    ]);

    const invalid = await timelineGET(
      new Request(
        `http://localhost/api/missions/${mission.id}/timeline?before=nope`,
      ),
      params(mission.id),
    );
    expect(invalid.status).toBe(400);
  });
});

describe("mission blocker routes", () => {
  function resolveRequest(
    missionId: string,
    blockerId: string,
    body: unknown,
  ): Request {
    return post(
      `/api/missions/${missionId}/blockers/${blockerId}/resolve`,
      body,
    );
  }

  function secretRequest(
    missionId: string,
    blockerId: string,
    body: unknown,
  ): Request {
    return post(
      `/api/missions/${missionId}/blockers/${blockerId}/secret`,
      body,
    );
  }

  itPg("resolves an input blocker synchronously without a worker command", async () => {
    const { mission, blockerId } = await seedBlockedMission({
      kind: "input",
      payload: {
        request: {
          questions: [{ key: "shop_name", label: "Shop name", type: "text" }],
        },
        token: "should-never-reach-the-client",
      },
    });

    const before = await detailGET(
      new Request(`http://localhost/api/missions/${mission.id}`),
      params(mission.id),
    );
    expect(before.status).toBe(200);
    const beforeBody = (await before.json()) as {
      blocker: {
        kind: string;
        payload: { request?: { questions?: unknown }; token?: string };
      } | null;
    };
    expect(beforeBody.blocker?.kind).toBe("input");
    expect(beforeBody.blocker?.payload.request?.questions).toHaveLength(1);
    expect(beforeBody.blocker?.payload.token).toBe("[redacted]");

    const res = await resolvePOST(
      resolveRequest(mission.id, blockerId, {
        resolution: { values: { shop_name: "My shop" } },
      }),
      blockerParams(mission.id, blockerId),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      mission: { status: string; wakeReason: string };
      blocker: unknown;
    };
    expect(body.mission.status).toBe("queued");
    expect(body.mission.wakeReason).toBe("blocker_resolved");
    expect(body.blocker).toBeNull();

    // The answers must reach the next cycle: the resolve inserts a pending
    // user message in the same transaction.
    const pending = await query<{
      role: string;
      kind: string;
      content: string;
      consumed_at: Date | null;
    }>(
      `SELECT role, kind, content, consumed_at FROM mission_messages
       WHERE mission_id = $1 AND role = 'user' AND consumed_at IS NULL`,
      [mission.id],
    );
    expect(pending.rows).toHaveLength(1);
    expect(pending.rows[0]!.kind).toBe("message");
    expect(pending.rows[0]!.content).toContain("Shop name: My shop");

    expect(await getOpenMissionBlocker(mission.id)).toBeNull();
    const commands = await query<{ count: string }>(
      `SELECT count(*)::text AS count FROM mission_commands WHERE mission_id = $1`,
      [mission.id],
    );
    expect(commands.rows[0]!.count).toBe("0");

    const detail = await detailGET(
      new Request(`http://localhost/api/missions/${mission.id}`),
      params(mission.id),
    );
    const detailBody = (await detail.json()) as {
      blocker: unknown;
      mission: { status: string; leaseHeartbeatAt: string | null };
    };
    expect(detailBody.blocker).toBeNull();
    expect(detailBody.mission.status).toBe("queued");
    expect(detailBody.mission.leaseHeartbeatAt).toBeNull();
  });

  itPg("normalizes legacy input question aliases when resolving", async () => {
    const { mission, blockerId } = await seedBlockedMission({
      kind: "input",
      payload: {
        request: {
          questions: [
            {
              id: "art_direction",
              question: "Which art direction should I use?",
              type: "single_choice",
              options: ["Warm sunset", "Cool ocean"],
              required: true,
            },
          ],
        },
      },
    });
    const res = await resolvePOST(
      resolveRequest(mission.id, blockerId, {
        resolution: { values: { art_direction: "Warm sunset" } },
      }),
      blockerParams(mission.id, blockerId),
    );
    expect(res.status).toBe(200);
    const pending = await query<{ content: string }>(
      `SELECT content FROM mission_messages
       WHERE mission_id = $1 AND role = 'user' AND consumed_at IS NULL`,
      [mission.id],
    );
    expect(pending.rows[0]?.content).toContain(
      "Which art direction should I use?: Warm sunset",
    );
  });

  itPg("rejects an input blocker whose declared questions are unreadable", async () => {
    const { mission, blockerId } = await seedBlockedMission({
      kind: "input",
      payload: {
        request: {
          questions: [{ question: "Missing key", type: "single_choice" }],
        },
      },
    });
    const res = await resolvePOST(
      resolveRequest(mission.id, blockerId, { resolution: {} }),
      blockerParams(mission.id, blockerId),
    );
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      code: "MISSION_BLOCKER_RESOLUTION_INVALID",
    });
    expect(await getOpenMissionBlocker(mission.id)).not.toBeNull();
    expect((await getMission(mission.id))?.status).toBe("blocked");
  });

  itPg("requires every input question before resolving", async () => {
    const { mission, blockerId } = await seedBlockedMission({
      kind: "input",
      payload: {
        request: {
          questions: [
            { key: "shop_name", label: "Shop name" },
            { key: "style", label: "Visual style", type: "select" },
          ],
        },
      },
    });
    const res = await resolvePOST(
      resolveRequest(mission.id, blockerId, {
        resolution: { values: { shop_name: "My shop" } },
      }),
      blockerParams(mission.id, blockerId),
    );
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      code: "MISSION_BLOCKER_RESOLUTION_INVALID",
    });
    expect(await getOpenMissionBlocker(mission.id)).not.toBeNull();
    expect((await getMission(mission.id))?.status).toBe("blocked");
  });

  itPg("keeps a tool blocker open until the connector is fixed", async () => {
    const { mission, blockerId } = await seedBlockedMission({
      tools: [{ kind: "connector", source: "conn-1", name: "orders", permission: "ask" }],
      kind: "tool",
      payload: {
        connectors: [{ id: "conn-1", name: "shop" }],
        resolution: "add_connector",
      },
    });

    const blocked = await resolvePOST(
      resolveRequest(mission.id, blockerId, { resolution: {} }),
      blockerParams(mission.id, blockerId),
    );
    expect(blocked.status).toBe(409);
    await expect(blocked.json()).resolves.toMatchObject({
      code: "MISSION_BLOCKER_UNRESOLVED",
    });
    expect((await getMission(mission.id))?.status).toBe("blocked");

    await upsertConnector({
      orgId: USER.orgId,
      id: "conn-1",
      name: "shop",
      url: "https://shop.example.com",
      token: "token",
    });
    const fixed = await resolvePOST(
      resolveRequest(mission.id, blockerId, { resolution: {} }),
      blockerParams(mission.id, blockerId),
    );
    expect(fixed.status).toBe(200);
    await expect(fixed.json()).resolves.toMatchObject({
      mission: { status: "queued" },
    });
    expect(await getOpenMissionBlocker(mission.id)).toBeNull();
  });

  itPg("re-checks the selected connector after it is recreated", async () => {
    // The blocker froze the deleted connector's id. Re-adding under a new id
    // and selecting its tools in Plan clears the stale reference.
    const { mission, blockerId } = await seedBlockedMission({
      tools: [{ kind: "connector", source: "conn-old", name: "orders", permission: "ask" }],
      kind: "tool",
      payload: {
        connectors: [{ id: "conn-old", name: "shop" }],
        resolution: "add_connector",
      },
    });
    await upsertConnector({
      orgId: USER.orgId,
      id: "conn-new",
      name: "shop",
      url: "https://shop.example.com",
      token: "token",
    });

    const staleSetup = await resolvePOST(
      resolveRequest(mission.id, blockerId, { resolution: {} }),
      blockerParams(mission.id, blockerId),
    );
    expect(staleSetup.status).toBe(409);
    expect((await getMission(mission.id))?.status).toBe("blocked");

    await detailPATCH(patch(`/api/missions/${mission.id}`, {
      tools: [{ kind: "connector", source: "conn-new", name: "orders", permission: "ask" }],
    }), params(mission.id));
    const resaved = await resolvePOST(
      resolveRequest(mission.id, blockerId, { resolution: {} }),
      blockerParams(mission.id, blockerId),
    );
    expect(resaved.status).toBe(200);
    await expect(resaved.json()).resolves.toMatchObject({
      mission: { status: "queued" },
    });
  });

  itPg("answers 503 when the platform catalog cannot be read", async () => {
    const { mission, blockerId } = await seedBlockedMission({
      kind: "tool",
      payload: {
        request: { service: "etsy", capability: "create a draft" },
      },
    });
    vi.mocked(fetchPlatformCatalog).mockRejectedValueOnce(
      new Error("platform down"),
    );
    const res = await resolvePOST(
      resolveRequest(mission.id, blockerId, { resolution: {} }),
      blockerParams(mission.id, blockerId),
    );
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toMatchObject({
      code: "MISSION_RESOLVER_UNAVAILABLE",
    });
    expect((await getMission(mission.id))?.status).toBe("blocked");
  });

  itPg("resolves a tool gap once the function is selected in Plan", async () => {
    const { mission, blockerId } = await seedBlockedMission({
      kind: "tool",
      tools: [{ kind: "toolkit", source: "etsy", name: "etsy_create_draft", permission: "ask" }],
      payload: {
        request: { service: "Etsy API", capability: "create a draft listing" },
      },
    });
    const res = await resolvePOST(
      resolveRequest(mission.id, blockerId, { resolution: {} }),
      blockerParams(mission.id, blockerId),
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      mission: { status: "queued" },
    });
    expect(await getOpenMissionBlocker(mission.id)).toBeNull();
  });

  itPg("refuses the generic resolve route for an approval", async () => {
    const { mission, blockerId } = await seedBlockedMission({
      kind: "approval",
      payload: { toolCallId: "call-1", pauseType: "confirmation" },
    });
    const res = await resolvePOST(
      resolveRequest(mission.id, blockerId, { resolution: {} }),
      blockerParams(mission.id, blockerId),
    );
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      code: "MISSION_BLOCKER_KIND",
    });
    expect((await getMission(mission.id))?.status).toBe("blocked");
  });

  itPg("refuses the generic resolve route for a secret blocker", async () => {
    const { mission, blockerId } = await seedBlockedMission({
      kind: "secret",
      payload: {
        provider: "openai",
        code: "MODEL_KEY_MISSING",
        fields: [{ key: "api_key", label: "API key" }],
      },
    });
    const res = await resolvePOST(
      resolveRequest(mission.id, blockerId, { resolution: {} }),
      blockerParams(mission.id, blockerId),
    );
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      code: "MISSION_BLOCKER_UNRESOLVED",
    });
    expect((await getMission(mission.id))?.status).toBe("blocked");
  });

  itPg("refuses a connection resolve before the app and OAuth grant exist", async () => {
    const { mission, blockerId } = await seedBlockedMission({
      kind: "connection",
      payload: {
        provider: "etsy",
        stage: "oauth",
        scopes: ["listings_r"],
      },
    });
    const res = await resolvePOST(
      resolveRequest(mission.id, blockerId, { resolution: {} }),
      blockerParams(mission.id, blockerId),
    );
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      code: "MISSION_BLOCKER_UNRESOLVED",
    });
    expect((await getMission(mission.id))?.status).toBe("blocked");
    expect(await getOpenMissionBlocker(mission.id)).not.toBeNull();
  });

  itPg("queues a blocked mission once the Etsy connection is ready", async () => {
    const { mission, blockerId } = await seedBlockedMission({
      kind: "connection",
      payload: {
        provider: "etsy",
        stage: "oauth",
        scopes: ["listings_r", "listings_w", "shops_r"],
      },
    });
    await query(
      `INSERT INTO oauth_connections
         (id, user_id, org_id, provider, app_key_encrypted,
          app_secret_encrypted, refresh_token_encrypted,
          access_token_encrypted, access_expires_at, scopes, account_id,
          account_name, status)
       VALUES ($1,$2,$3,'etsy','key','secret','refresh','access',
               now() + interval '1 hour',
               ARRAY['listings_r','listings_w','shops_r'],'shop-1','Shop','connected')`,
      [randomUUID(), USER.id, USER.orgId],
    );

    const res = await resolvePOST(
      resolveRequest(mission.id, blockerId, { resolution: {} }),
      blockerParams(mission.id, blockerId),
    );

    expect(res.status).toBe(200);
    expect((await getMission(mission.id))?.status).toBe("queued");
    expect(await getOpenMissionBlocker(mission.id)).toBeNull();
  });

  itPg("rejects a secret blocker whose provider or field names are not credential-safe", async () => {
    const badProvider = await seedBlockedMission({
      kind: "secret",
      payload: {
        provider: "bad provider!",
        fields: [{ key: "api_key", label: "API key" }],
      },
    });
    const providerRes = await secretPOST(
      secretRequest(badProvider.mission.id, badProvider.blockerId, {
        provider: "bad provider!",
        values: { api_key: "sk-live-123" },
      }),
      blockerParams(badProvider.mission.id, badProvider.blockerId),
    );
    expect(providerRes.status).toBe(400);
    expect((await getMission(badProvider.mission.id))?.status).toBe("blocked");

    const badField = await seedBlockedMission({
      kind: "secret",
      payload: {
        provider: "openai",
        fields: [{ key: "api-key", label: "API key" }],
      },
    });
    const fieldRes = await secretPOST(
      secretRequest(badField.mission.id, badField.blockerId, {
        provider: "openai",
        values: { "api-key": "sk-live-123" },
      }),
      blockerParams(badField.mission.id, badField.blockerId),
    );
    expect(fieldRes.status).toBe(400);
    expect((await getMission(badField.mission.id))?.status).toBe("blocked");
  });

  itPg("saves a secret write-only and then resolves the blocker", async () => {
    const { mission, blockerId } = await seedBlockedMission({
      kind: "secret",
      payload: {
        provider: "openai",
        code: "MODEL_KEY_MISSING",
        fields: [{ key: "api_key", label: "API key" }],
      },
    });

    const wrongProvider = await secretPOST(
      secretRequest(mission.id, blockerId, {
        provider: "anthropic",
        values: { api_key: "sk-live-123" },
      }),
      blockerParams(mission.id, blockerId),
    );
    expect(wrongProvider.status).toBe(400);

    const unknownField = await secretPOST(
      secretRequest(mission.id, blockerId, {
        provider: "openai",
        values: { other: "sk-live-123" },
      }),
      blockerParams(mission.id, blockerId),
    );
    expect(unknownField.status).toBe(400);

    const res = await secretPOST(
      secretRequest(mission.id, blockerId, {
        provider: "openai",
        values: { api_key: "sk-live-123" },
      }),
      blockerParams(mission.id, blockerId),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      mission: { status: string };
      resolved: boolean;
      warning?: string;
    };
    expect(body.resolved).toBe(true);
    expect(body.warning).toBeUndefined();
    expect(body.mission.status).toBe("queued");
    // The value is write-only: never echoed back.
    expect(JSON.stringify(body)).not.toContain("sk-live-123");
    expect(await getOpenMissionBlocker(mission.id)).toBeNull();

    const saved = await getCredentialDecrypted(USER.id, "openai");
    expect(saved?.api_key).toBe("sk-live-123");
  });

  itPg("completes a partially saved multi-field credential", async () => {
    const { mission, blockerId } = await seedBlockedMission({
      kind: "secret",
      payload: {
        provider: "x",
        fields: [
          { key: "consumer_key", label: "Consumer key" },
          { key: "secret_key", label: "Secret key" },
        ],
      },
    });
    await setCredential({
      userId: USER.id,
      provider: "x",
      kind: "tool",
      fields: { consumer_key: "ck-saved" },
    });

    const res = await secretPOST(
      secretRequest(mission.id, blockerId, {
        provider: "x",
        values: { secret_key: "sk-new" },
      }),
      blockerParams(mission.id, blockerId),
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      resolved: true,
      mission: { status: "queued" },
    });
    const saved = await getCredentialDecrypted(USER.id, "x");
    expect(saved).toEqual({
      consumer_key: "ck-saved",
      secret_key: "sk-new",
    });
  });

  itPg("keeps the saved credential when the resolve transaction fails", async () => {
    const { mission, blockerId } = await seedBlockedMission({
      kind: "secret",
      payload: {
        provider: "x",
        fields: [{ key: "api_key", label: "API key" }],
      },
    });
    // Fail only the SECOND transaction (the resolve). The credential save is
    // already committed and must survive a lost blocked-state race.
    await query(`
      CREATE OR REPLACE FUNCTION test_fail_blocker_resolve()
      RETURNS trigger AS $$
      BEGIN
        IF NEW.status = 'resolved' THEN
          RAISE EXCEPTION 'injected resolve failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql
    `);
    await query(`
      CREATE TRIGGER test_fail_blocker_resolve
      BEFORE UPDATE ON mission_blockers
      FOR EACH ROW EXECUTE FUNCTION test_fail_blocker_resolve()
    `);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await secretPOST(
        secretRequest(mission.id, blockerId, {
          provider: "x",
          values: { api_key: "sk-live-123" },
        }),
        blockerParams(mission.id, blockerId),
      );
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toMatchObject({
        resolved: false,
        mission: { status: "blocked" },
        warning: expect.stringContaining("still blocked"),
      });
      expect((await getMission(mission.id))?.status).toBe("blocked");
      expect(await getOpenMissionBlocker(mission.id)).not.toBeNull();
      expect(await getCredentialDecrypted(USER.id, "x")).toEqual({
        api_key: "sk-live-123",
      });
      expect(warn).toHaveBeenCalledWith(
        "[missions] credential saved but blocker resolve failed",
        expect.objectContaining({
          missionId: mission.id,
          blockerId,
          error: expect.any(String),
        }),
      );
    } finally {
      warn.mockRestore();
      await query(
        "DROP TRIGGER IF EXISTS test_fail_blocker_resolve ON mission_blockers",
      );
      await query("DROP FUNCTION IF EXISTS test_fail_blocker_resolve()");
    }
  });

  itPg("rejects resolving a mission that is not blocked", async () => {
    const mission = await seedMission();
    const blocker = await openMissionBlocker({
      missionId: mission.id,
      kind: "input",
      title: "Stale card",
      detail: "This should never be actionable.",
      payload: {},
    });
    const res = await resolvePOST(
      resolveRequest(mission.id, blocker.id, { resolution: {} }),
      blockerParams(mission.id, blocker.id),
    );
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      code: "MISSION_INVALID_STATE",
    });
  });

  itPg("does not resolve another user's mission", async () => {
    const { mission, blockerId } = await seedBlockedMission({
      kind: "input",
      payload: { request: { questions: [] } },
    });
    vi.mocked(getCurrentUser).mockResolvedValue(OTHER);
    const res = await resolvePOST(
      resolveRequest(mission.id, blockerId, { resolution: {} }),
      blockerParams(mission.id, blockerId),
    );
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toMatchObject({
      code: "MISSION_NOT_FOUND",
    });
  });

  it("returns 429 when the blocker route is rate limited", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 }),
    );
    const res = await resolvePOST(
      resolveRequest("m1", "b1", { resolution: {} }),
      blockerParams("m1", "b1"),
    );
    expect(res.status).toBe(429);
  });
});

describe("mission approval route", () => {
  function approvalRequest(
    missionId: string,
    blockerId: string,
    body: unknown,
  ): Request {
    return post(`/api/missions/${missionId}/approvals/${blockerId}`, body);
  }

  itPg("accepts a tool-level approval and queues the paused cycle", async () => {
    const { mission, blockerId } = await seedBlockedMission({
      kind: "approval",
      title: "Approve update_listing",
      detail: "The agent wants to edit a live listing.",
      payload: {
        action: "update_listing",
        args: { listing_id: "123" },
        toolCallId: "call-1",
        pauseType: "confirmation",
      },
    });

    const res = await approvalPOST(
      approvalRequest(mission.id, blockerId, { accepted: true }),
      blockerParams(mission.id, blockerId),
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      mission: { status: string; wakeReason: string };
      blocker: unknown;
      resolved: boolean;
    };
    expect(body.resolved).toBe(true);
    expect(body.blocker).toBeNull();
    expect(body.mission.status).toBe("queued");
    expect(body.mission.wakeReason).toBe("approval_resolved");
    expect(await getOpenMissionBlocker(mission.id)).toBeNull();
    // Tool-level approvals resume the paused run with a ToolMessage; the
    // decision must not also queue a user message.
    const messages = await listMissionMessages(mission.id, { limit: 100 });
    expect(
      messages.some((message) => message.content.includes("Approved:")),
    ).toBe(false);
  });

  itPg("carries a note on a tool-level approval into the next cycle", async () => {
    const { mission, blockerId } = await seedBlockedMission({
      kind: "approval",
      title: "Approve update_listing",
      payload: { action: "update_listing", toolCallId: "call-note" },
    });

    const res = await approvalPOST(
      approvalRequest(mission.id, blockerId, {
        accepted: true,
        note: "Only change the summer collection.",
      }),
      blockerParams(mission.id, blockerId),
    );

    expect(res.status).toBe(200);
    const messages = await listMissionMessages(mission.id, { limit: 100 });
    const decision = messages.find((message) =>
      message.content.includes("Approved: update_listing"),
    );
    expect(decision?.content).toContain("Only change the summer collection.");
    expect((await getMission(mission.id))?.status).toBe("queued");
  });

  itPg("queues a protocol-level denial as a user message with the note", async () => {
    const { mission, blockerId } = await seedBlockedMission({
      kind: "approval",
      title: "Approve publish_listing",
      detail: "Publishing makes the listing public.",
      payload: { action: "publish_listing" },
    });

    const res = await approvalPOST(
      approvalRequest(mission.id, blockerId, {
        accepted: false,
        note: "Not until the pricing review is done.",
      }),
      blockerParams(mission.id, blockerId),
    );

    expect(res.status).toBe(200);
    expect((await getMission(mission.id))?.status).toBe("queued");
    const messages = await listMissionMessages(mission.id, { limit: 100 });
    const decision = messages.find((message) =>
      message.content.includes("Denied: publish_listing"),
    );
    expect(decision?.content).toContain("Denied: publish_listing");
    expect(decision?.content).toContain("Not until the pricing review is done.");
  });

  itPg("keeps the approval card open when the budget is exhausted", async () => {
    const { mission, blockerId } = await seedBlockedMission({
      kind: "approval",
      title: "Approve publish_listing",
      payload: { action: "publish_listing", toolCallId: "call-2" },
    });
    await query("UPDATE missions SET cycles_used = max_cycles WHERE id = $1", [
      mission.id,
    ]);

    const res = await approvalPOST(
      approvalRequest(mission.id, blockerId, { accepted: true }),
      blockerParams(mission.id, blockerId),
    );

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      code: "MISSION_BUDGET_EXHAUSTED",
    });
    expect((await getMission(mission.id))?.status).toBe("blocked");
    expect(await getOpenMissionBlocker(mission.id)).not.toBeNull();
  });

  itPg("refuses a blocker that is not an approval", async () => {
    const { mission, blockerId } = await seedBlockedMission({
      kind: "input",
      payload: { request: { questions: [] } },
    });

    const res = await approvalPOST(
      approvalRequest(mission.id, blockerId, { accepted: true }),
      blockerParams(mission.id, blockerId),
    );

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      code: "MISSION_BLOCKER_KIND",
    });
    expect((await getMission(mission.id))?.status).toBe("blocked");
  });

  itPg("validates the decision body before recording anything", async () => {
    const { mission, blockerId } = await seedBlockedMission({
      kind: "approval",
      payload: { action: "publish_listing", toolCallId: "call-3" },
    });

    const res = await approvalPOST(
      approvalRequest(mission.id, blockerId, { note: "yes?" }),
      blockerParams(mission.id, blockerId),
    );

    expect(res.status).toBe(400);
    expect(await getOpenMissionBlocker(mission.id)).not.toBeNull();
  });

  itPg("does not approve another user's mission", async () => {
    const { mission, blockerId } = await seedBlockedMission({
      kind: "approval",
      payload: { action: "publish_listing", toolCallId: "call-4" },
    });
    vi.mocked(getCurrentUser).mockResolvedValue(OTHER);

    const res = await approvalPOST(
      approvalRequest(mission.id, blockerId, { accepted: true }),
      blockerParams(mission.id, blockerId),
    );

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toMatchObject({
      code: "MISSION_NOT_FOUND",
    });
    expect(await getOpenMissionBlocker(mission.id)).not.toBeNull();
  });

  it("returns 429 when the approval route is rate limited", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 }),
    );
    const res = await approvalPOST(
      approvalRequest("m1", "b1", { accepted: true }),
      blockerParams("m1", "b1"),
    );
    expect(res.status).toBe(429);
  });
});

describe("connection blocker auto-resolve", () => {
  async function seedReadyEtsyConnection(): Promise<void> {
    await query(
      `INSERT INTO oauth_connections
         (id, user_id, org_id, provider, app_key_encrypted,
          app_secret_encrypted, refresh_token_encrypted,
          access_token_encrypted, access_expires_at, scopes, account_id,
          account_name, status)
       VALUES ($1,$2,$3,'etsy','key','secret','refresh','access',
               now() + interval '1 hour',
               ARRAY['listings_r','listings_w','shops_r'],'shop-1','Shop','connected')`,
      [randomUUID(), USER.id, USER.orgId],
    );
  }

  itPg("resolves every blocked mission waiting on the provider", async () => {
    await seedReadyEtsyConnection();
    const flat = await seedBlockedMission({
      kind: "connection",
      payload: { provider: "etsy", stage: "oauth" },
    });
    const nested = await seedBlockedMission({
      kind: "connection",
      payload: { request: { provider: "etsy" } },
    });
    const mismatch = await seedBlockedMission({
      kind: "connection",
      payload: { provider: "etsy_other", stage: "oauth" },
    });
    // A queued mission with a stale open card must not be touched: the
    // resolver only acts on missions currently blocked.
    const queued = await seedMission();
    await openMissionBlocker({
      missionId: queued.id,
      kind: "connection",
      title: "Stale connection card",
      detail: "Not actionable while queued.",
      payload: { provider: "etsy" },
    });

    const count = await resolveConnectionBlockers(USER.id, "etsy");

    expect(count).toBe(2);
    expect((await getMission(flat.mission.id))?.status).toBe("queued");
    expect((await getMission(nested.mission.id))?.status).toBe("queued");
    expect(await getOpenMissionBlocker(flat.mission.id)).toBeNull();
    expect(await getOpenMissionBlocker(nested.mission.id)).toBeNull();
    expect((await getMission(mismatch.mission.id))?.status).toBe("blocked");
    expect(await getOpenMissionBlocker(mismatch.mission.id)).not.toBeNull();
    expect((await getMission(queued.id))?.status).toBe("queued");
    expect(await getOpenMissionBlocker(queued.id)).not.toBeNull();
  });

  itPg("resolves nothing when the connection is not ready", async () => {
    const { mission } = await seedBlockedMission({
      kind: "connection",
      payload: { provider: "etsy", stage: "oauth" },
    });

    // No row at all.
    expect(await resolveConnectionBlockers(USER.id, "etsy")).toBe(0);
    // App credentials present but the grant is gone.
    await query(
      `INSERT INTO oauth_connections
         (id, user_id, org_id, provider, app_key_encrypted,
          app_secret_encrypted, refresh_token_encrypted,
          access_token_encrypted, access_expires_at, scopes, account_id, status)
       VALUES ($1,$2,$3,'etsy','key','secret',NULL,NULL,NULL,
               ARRAY['listings_r','listings_w','shops_r'],NULL,'connected')`,
      [randomUUID(), USER.id, USER.orgId],
    );
    expect(await resolveConnectionBlockers(USER.id, "etsy")).toBe(0);

    expect((await getMission(mission.id))?.status).toBe("blocked");
    expect(await getOpenMissionBlocker(mission.id)).not.toBeNull();
  });

  itPg("resumes only the Apps blocker when the owner completes app sign-in", async () => {
    const app = await seedBlockedMission({
      kind: "connection",
      payload: { provider: "composio:etsy", providerLabel: "Etsy", code: "APP_CONNECTION_REQUIRED" },
      tools: [{ kind: "app", source: "etsy", name: "ETSY_GET_SHOP", version: "20261211_00", permission: "ask" }],
    });
    const legacy = await seedBlockedMission({ kind: "connection", payload: { provider: "etsy" } });
    const origin = "https://tackui.example";
    const returnTo = `/app?mission=${app.mission.id}`;
    vi.stubEnv("COMPOSIO_API_KEY", "preview-project-key");
    vi.stubEnv("BETTER_AUTH_URL", origin);
    const fetchMock = vi.fn((input: URL) => {
      if (input.origin !== "https://backend.composio.dev") throw new Error("Unexpected origin");
      if (input.pathname.endsWith("/complete_auth")) {
        return Response.json({ connected_account_id: "ca_mission_etsy", toolkit_slug: "etsy" });
      }
      expect(input.searchParams.get("user_ids")).toBe(USER.id);
      return Response.json({ items: [
        { id: "ca_mission_etsy", user_id: USER.id, toolkit: { slug: "etsy" }, status: "ACTIVE" },
      ] });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const result = await appCallbackGET(new NextRequest(`${origin}/api/apps/callback?session_uri=session-for-owner`, {
        headers: { cookie: `tackui_app_return=${encodeURIComponent(returnTo)}` },
      }));
      expect(result.headers.get("location")).toBe(origin + returnTo);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect((await getMission(app.mission.id))?.status).toBe("queued");
      expect(await getOpenMissionBlocker(app.mission.id)).toBeNull();
      expect((await getMission(legacy.mission.id))?.status).toBe("blocked");
      expect(await getOpenMissionBlocker(legacy.mission.id)).not.toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("ignores an unknown provider", async () => {
    await expect(resolveConnectionBlockers(USER.id, "unknown")).resolves.toBe(0);
  });
});

describe("calendar settings", () => {
  itPg("defers the first run and recalculates the wake on an idle edit", async () => {
    const schedule = { frequency: "daily", time: "10:00", tz: "UTC" };
    const res = await createPOST(post("/api/missions", {
      model: { provider: "openai", id: "gpt-4o" }, tools: [], ownerAlerts: false, goal: "Review my shop", schedule, startOnSchedule: true,
    }));
    expect(res.status).toBe(201);
    const { mission } = await res.json();
    expect(mission).toMatchObject({ schedule, status: "waiting", cyclesUsed: 0 });
    expect(Date.parse(mission.nextWakeAt)).toBeGreaterThan(Date.now());
    expect(mission.nextCheckInAt).toBe(mission.nextWakeAt);
    expect(mission.workWakeAt).toBeNull();
    const weekly = { ...schedule, frequency: "weekly", weekday: 4, time: "14:00" };
    const edited = await detailPATCH(
      patch(`/api/missions/${mission.id}`, { schedule: weekly, constraints: "Drafts only" }), params(mission.id),
    );
    expect(edited.status).toBe(200);
    expect((await edited.json()).mission.schedule).toEqual(weekly);
    const updated = await getMission(mission.id);
    expect(updated?.constraints).toBe("Drafts only");
    expect(updated?.nextWakeAt.getUTCDay()).toBe(4);
    expect(updated?.nextWakeAt.getUTCHours()).toBe(14);

    // Editing the reporting day must not drop an earlier agent wake.
    const work = new Date(Date.now() + 60000);
    await query("UPDATE missions SET next_wake_at = $2, work_wake_at = $2 WHERE id = $1",
      [mission.id, work]);
    const later = { ...weekly, weekday: (work.getUTCDay() + 2) % 7 };
    const changed = await detailPATCH(
      patch(`/api/missions/${mission.id}`, { schedule: later }), params(mission.id),
    );
    expect(changed.status).toBe(200);
    const body = await changed.json();
    expect(body.mission.nextWakeAt).toBe(work.toISOString());
    expect(body.mission.workWakeAt).toBe(work.toISOString());
    expect(new Date(body.mission.nextCheckInAt).getUTCDay()).toBe(later.weekday);
  });

  itPg("rejects invalid times and schedule edits during dispatch", async () => {
    const mission = await seedMission();
    for (const [time, expected] of [["26:00", 400], ["11:00", 409]] as const) {
      const res = await detailPATCH(patch(`/api/missions/${mission.id}`, {
        schedule: { frequency: "daily", tz: "UTC", time },
      }), params(mission.id));
      expect(res.status).toBe(expected);
    }
    expect((await getMission(mission.id))?.schedule).toBeNull();
  });
});

describe("mission tool permission settings", () => {
  itPg("persists owner permissions and prevents edits while the worker has the mission", async () => {
    const tools = [{ kind: "toolkit", source: "example", name: "find_orders", permission: "allow" }];
    const created = await createPOST(post("/api/missions", {
      model: { provider: "openai", id: "gpt-4o" }, goal: "Review open orders", tools,
    }));
    expect(created.status).toBe(201);
    const { mission } = await created.json();
    expect(mission.tools).toEqual(tools);
    const nextTools = [{ ...tools[0], permission: "ask" }];
    const edited = await detailPATCH(
      patch(`/api/missions/${mission.id}`, { tools: nextTools }), params(mission.id),
    );
    expect(edited.status).toBe(200);
    expect((await edited.json()).mission.tools).toEqual(nextTools);
    await query("UPDATE missions SET status = 'running' WHERE id = $1", [mission.id]);
    const refused = await detailPATCH(
      patch(`/api/missions/${mission.id}`, { tools }), params(mission.id),
    );
    expect(refused.status).toBe(409);
    expect((await getMission(mission.id))?.tools).toEqual(nextTools);
  });
});

describe("mission event trigger management", () => {
  const url = "/api/missions/triggers";

  itPg("creates, lists, rotates, and removes a webhook using one-time tokens", async () => {
    const mission = await seedMission();
    const created = await triggersPOST(post(url, { source: "webhook", label: "New orders" }), params(mission.id));
    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("no-store");
    const { token, trigger } = await created.json();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const list = await triggersGET(new Request("http://localhost" + url), params(mission.id));
    expect(await list.json()).toEqual({
      triggers: [{ id: trigger.id, source: "webhook", label: "New orders",
        configured: true, etsyShopId: null, lastReceivedAt: null }],
    });

    const context = { params: Promise.resolve({ id: mission.id, triggerId: trigger.id }) };
    const previous = (await findIncomingTrigger(trigger.id))!;
    const rotated = await triggersPATCH(patch(url, { action: "rotate" }), context);
    expect(rotated.status).toBe(200);
    const updated = (await findIncomingTrigger(trigger.id))!;
    const rotatedToken = (await rotated.json()).token;
    expect(verifyTriggerDelivery(updated, new Headers({ Authorization: "Bearer " + token }), Buffer.alloc(0))).toBe(false);
    expect(verifyTriggerDelivery(updated, new Headers({ Authorization: "Bearer " + rotatedToken }), Buffer.alloc(0))).toBe(true);
    await expect(enqueueTriggerEvent(previous, "delivery", "order", {})).rejects.toHaveProperty("status", 401);
    await enqueueTriggerEvent(updated, "delivery", "order", { orderId: "1" });

    const removed = await triggersDELETE(new Request("http://localhost" + url), context);
    expect(removed.status).toBe(204);
    expect(await findIncomingTrigger(trigger.id)).toBeNull();
    const pending = await query("SELECT id FROM mission_trigger_deliveries WHERE trigger_id = $1", [trigger.id]);
    expect(pending.rows).toEqual([]);
  });

  itPg("renames a webhook without changing its URL, token, or delivery history", async () => {
    const mission = await seedMission();
    const created = await triggersPOST(post(url, { source: "webhook", label: "Orders" }), params(mission.id));
    const { trigger, token } = await created.json();
    const endpoint = `/api/internal/mission-triggers/${trigger.id}`;
    const context = { params: Promise.resolve({ id: mission.id, triggerId: trigger.id }) };
    const delivery = (key: string) => triggerDeliveryPOST(new Request(`http://localhost${endpoint}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Idempotency-Key": key },
      body: JSON.stringify({ type: "order.created", data: {} }),
    }), context);
    expect((await delivery("order-1")).status).toBe(202);

    const renamed = await triggersPATCH(patch(url, { action: "rename", label: "  New orders  " }), context);
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toEqual({ trigger: {
      ...trigger, label: "New orders", lastReceivedAt: expect.any(String),
    } });
    const duplicate = await delivery("order-1");
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual({ accepted: false, duplicate: true });
    expect((await delivery("order-2")).status).toBe(202);
    expect((await query("SELECT label FROM mission_trigger_deliveries WHERE trigger_id = $1 ORDER BY id", [trigger.id])).rows)
      .toEqual([{ label: "Orders" }, { label: "New orders" }]);

    const listed = await triggersGET(new Request("http://localhost" + url), params(mission.id));
    expect((await listed.json()).triggers).toEqual([expect.objectContaining({ id: trigger.id, label: "New orders" })]);
  });

  itPg("rejects malformed forms, missing IDs, and another user's trigger access", async () => {
    const mission = await seedMission();
    const created = await triggersPOST(post(url, { source: "webhook", label: "Orders" }), params(mission.id));
    const { trigger } = await created.json();
    const context = { params: Promise.resolve({ id: mission.id, triggerId: trigger.id }) };
    const missing = { params: Promise.resolve({ id: mission.id, triggerId: randomUUID() }) };
    const request = new Request("http://localhost" + url);
    expect((await triggersPOST(post(url, { source: "unknown", label: "" }), params(mission.id))).status).toBe(400);
    expect((await triggersPATCH(patch(url, { action: "rename", label: "  " }), context)).status).toBe(400);
    expect((await triggersPATCH(patch(url, { action: "set_etsy_secret", secret: "bad" }), context)).status).toBe(400);
    expect((await triggersPATCH(patch(url, { action: "rotate" }), missing)).status).toBe(404);
    expect((await triggersDELETE(request, missing)).status).toBe(404);

    vi.mocked(getCurrentUser).mockResolvedValue(OTHER);
    expect((await triggersGET(request, params(mission.id))).status).toBe(404);
    expect((await triggersPATCH(patch(url, { action: "rename", label: "Other name" }), context)).status).toBe(404);
    expect((await triggersPOST(post(url, { source: "webhook", label: "Orders" }), params(mission.id))).status).toBe(404);
    expect((await triggersPATCH(patch(url, { action: "rotate" }), context)).status).toBe(404);
    expect((await triggersDELETE(request, context)).status).toBe(404);
  });

  itPg("binds Etsy triggers to the current connected shop and refuses a different shop", async () => {
    const mission = await seedMission();
    const payload = { source: "etsy_order_paid", label: "Paid orders" };
    expect((await triggersPOST(post(url, payload), params(mission.id))).status).toBe(409);
    const app = { orgId: USER.orgId, userId: USER.id, provider: "etsy" as const,
      appKey: "app-key", appSecret: "app-secret", appName: null };
    await saveConnectionApp(app);
    const grant = { userId: USER.id, provider: "etsy" as const, accessToken: "access-token",
      refreshToken: "refresh-token", accessExpiresAt: new Date(Date.now() + 60_000),
      scopes: ["shops_r"], accountId: "12", accountName: "Original shop" };
    await storeConnectionTokens(grant);

    const created = await triggersPOST(post(url, payload), params(mission.id));
    expect(created.status).toBe(201);
    const { trigger } = await created.json();
    expect(trigger).toMatchObject({ configured: false, etsyShopId: "12" });

    const secret = "whsec_" + Buffer.alloc(32, 7).toString("base64");
    const context = { params: Promise.resolve({ id: mission.id, triggerId: trigger.id }) };
    const saved = await triggersPATCH(patch(url, { action: "set_etsy_secret", secret }), context);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ trigger: { ...trigger, configured: true } });

    const renamed = await triggersPATCH(patch(url, { action: "rename", label: "My shop orders" }), context);
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toEqual({ trigger: { ...trigger, configured: true, label: "My shop orders" } });

    const incoming = (await findIncomingTrigger(trigger.id))!;
    await expect(enqueueTriggerEvent(incoming, "wrong-shop", "order.paid", { shopId: "99" }))
      .rejects.toHaveProperty("status", 403);
    await expect(enqueueTriggerEvent(incoming, "right-shop", "order.paid", { shopId: "12" }))
      .resolves.toMatchObject({ accepted: true });

    await storeConnectionTokens({ ...grant, accountId: "99" });
    await expect(enqueueTriggerEvent(incoming, "previous-shop", "order.paid", { shopId: "12" }))
      .rejects.toHaveProperty("status", 403);
  });
});


describe("human takeover routes", () => {
  itPg("enters owner control once and hands back with a durable note", async () => {
    const mission = await seedMission();
    const first = await takeoverPOST(post("/takeover"), params(mission.id));
    expect(first.status).toBe(200);
    const { mission: held } = await first.json();
    expect(held).toMatchObject({ status: "paused", takeover: expect.any(Object) });
    const repeated = await takeoverPOST(post("/takeover"), params(mission.id));
    expect((await repeated.json()).mission.takeover).toEqual(held.takeover);
    expect((await resumePOST(post("/resume"), params(mission.id))).status).toBe(409);
    expect((await handBackPOST(post("/takeover/return", { requestedAt: "invalid" }), params(mission.id))).status)
      .toBe(400);
    expect((await handBackPOST(post("/takeover/return", {
      requestedAt: "2026-01-01T01:00:00.000Z",
    }), params(mission.id))).status).toBe(409);

    const res = await handBackPOST(post("/takeover/return", {
      requestedAt: held.takeover.requestedAt,
      note: "Updated the description myself.",
    }), params(mission.id));
    expect((await res.json()).mission).toMatchObject({ status: "queued", takeover: null });
    expect((await listMissionMessages(mission.id)).at(-1)).toMatchObject({
      role: "user", kind: "message", consumedAt: null,
      content: expect.stringContaining("Updated the description myself."),
    });
  });

  itPg("keeps a live takeover pending and hides both actions from other owners", async () => {
    const mission = await seedMission();
    await makeRunning(mission);
    const res = await takeoverPOST(post("/takeover"), params(mission.id));
    const { mission: pending } = await res.json();
    expect(pending).toMatchObject({ status: "running", takeover: expect.any(Object) });
    const body = { requestedAt: pending.takeover.requestedAt };
    expect((await handBackPOST(post("/takeover/return", body), params(mission.id))).status).toBe(409);
    vi.mocked(getCurrentUser).mockResolvedValue(OTHER);
    expect((await takeoverPOST(post("/takeover"), params(mission.id))).status).toBe(404);
    expect((await handBackPOST(post("/takeover/return", body), params(mission.id))).status).toBe(404);
  });
});


describe("mission failure recovery routes", () => {
  itPg("requires the active tool-authorized run and rejects unsolicited receipt fields", async () => {
    const mission = await seedMission();
    await makeRunning(mission);
    const runId = randomUUID();
    const { cycle } = await createMissionCycle({ missionId: mission.id, workerId: "worker-a", runId });
    const claims = { missionId: mission.id, cycleId: cycle.id, runId, orgId: USER.orgId, userId: USER.id, ttlSeconds: 300 };
    const signed = createMissionCallbackToken({ ...claims, allowMissionTools: true });
    function attempt(token: string | null, body = { tool: "update_listing" }) {
      return toolAttemptPOST(new Request("http://localhost/tool-attempts", {
        method: "POST", headers: token ? { Authorization: "Bearer " + token } : {}, body: JSON.stringify(body),
      }), params(mission.id));
    }
    expect((await attempt(null)).status).toBe(401);
    expect((await attempt(createMissionCallbackToken(claims))).status).toBe(403);
    expect((await attempt(createMissionCallbackToken({ ...claims, runId: "old", allowMissionTools: true }))).status).toBe(409);
    expect((await attempt(signed, { tool: "invalid name" })).status).toBe(400);
    expect((await attempt(signed)).status).toBe(200);
    expect(vi.mocked(checkUserLimit)).toHaveBeenCalledWith(USER.id, "missionToolAttempt");
    await setCycleReportIfAbsent(cycle.id, { status: "continue", summary: "Checked the listing." });
    expect((await attempt(signed)).status).toBe(409);
  });

  itPg("requires owner notes and the current review before requeuing the mission", async () => {
    const mission = await seedMission();
    const cycleId = randomUUID();
    const reviewId = randomUUID();
    await query("UPDATE missions SET status='paused', paused_reason='failures', recovery_review=$2::jsonb WHERE id=$1",
      [mission.id, JSON.stringify({ id: reviewId, cycleId, reason: "tool_effects", tools: ["update_listing"] })]);
    expect((await resumePOST(post("/resume"), params(mission.id))).status).toBe(409);
    const notes = { reviewId, note: "The inventory change applied. Continue with the next SKU." };
    expect((await recoveryPOST(post("/recovery", { ...notes, note: "" }), params(mission.id))).status).toBe(400);
    expect((await recoveryPOST(post("/recovery", { ...notes, reviewId: randomUUID() }), params(mission.id))).status).toBe(409);
    vi.mocked(getCurrentUser).mockResolvedValue(OTHER);
    expect((await recoveryPOST(post("/recovery", notes), params(mission.id))).status).toBe(404);
    vi.mocked(getCurrentUser).mockResolvedValue(USER);
    const res = await recoveryPOST(post("/recovery", notes), params(mission.id));
    expect((await res.json()).mission).toMatchObject({ status: "queued", recoveryReview: null });
    expect((await recoveryPOST(post("/recovery", notes), params(mission.id))).status).toBe(409);
    expect((await listMissionMessages(mission.id)).at(-1)?.content).toContain(notes.note);
  });
});
