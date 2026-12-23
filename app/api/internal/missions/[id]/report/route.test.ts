import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextResponse } from "next/server";
import jwt from "jsonwebtoken";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import { _resetForTests } from "@/lib/ratelimit/store";
import {
  createMission,
  createMissionCycle,
  finishMissionCycle,
  getMission,
  getMissionCycle,
  listMissionEvents,
  transitionMission,
  type CreateMissionInput,
} from "@/lib/missions/store";
import {
  MISSION_CALLBACK_AUDIENCE,
  MISSION_TOKEN_TYP,
  createMissionCallbackToken,
} from "@/lib/missions/token";

// The route wires the per-user callback bucket after token verification.
// Mock the middleware so the wiring is observable without 120 real calls
// (the suite runs with AUTH_DISABLED=true, which short-circuits the real
// per-user limiter by design).
const { mockCheckUserLimit } = vi.hoisted(() => ({
  mockCheckUserLimit: vi.fn(),
}));
vi.mock("@/lib/ratelimit/middleware", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ratelimit/middleware")>();
  return {
    ...actual,
    checkUserLimit: (...args: unknown[]) => mockCheckUserLimit(...args),
  };
});

import { DELETE, GET, PATCH, POST, PUT } from "./route";

const USER = "user-1";
const ORG = "org-1";
const WORKER = "worker-a";
const SECRET = "test-mission-callback-secret-at-least-32-chars!!";
const OTHER_SECRET = "a-different-mission-callback-secret-32-chars!!";

function missionInput(overrides: Partial<CreateMissionInput> = {}): CreateMissionInput {
  return {
    orgId: ORG,
    userId: USER,
    userName: "Alice",
    userEmail: "alice@example.com",
    userRole: "user",
    model: { provider: "openai", id: "gpt-4o" }, tools: [], ownerAlerts: false,
    threadId: `thread-${Math.random().toString(36).slice(2)}`,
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

/** Put the mission in the state a claim leaves it in, then start a cycle. */
async function startCycle(missionId: string, runId = "run-1") {
  await query(
    `UPDATE missions SET
       status = 'running',
       lease_owner = $2,
       lease_expires_at = now() + interval '5 minutes',
       lease_heartbeat_at = now()
     WHERE id = $1`,
    [missionId, WORKER],
  );
  const created = await createMissionCycle({ missionId, workerId: WORKER, runId });
  return created.cycle;
}

function tokenFor(
  missionId: string,
  cycleId: string,
  overrides: Partial<{
    missionId: string;
    cycleId: string;
    orgId: string;
    userId: string;
    ttlSeconds: number;
  }> = {},
): string {
  return createMissionCallbackToken({
    missionId,
    cycleId,
    orgId: ORG,
    userId: USER,
    ttlSeconds: 300,
    ...overrides,
  });
}

/** Sign a raw token so a test can violate one property at a time. */
function rawToken(
  payload: Record<string, unknown>,
  options: jwt.SignOptions = {},
): string {
  return jwt.sign(payload, SECRET, {
    algorithm: "HS256",
    audience: MISSION_CALLBACK_AUDIENCE,
    expiresIn: 60,
    header: { alg: "HS256", typ: MISSION_TOKEN_TYP },
    ...options,
  });
}

function reportRequest(
  id: string,
  options: {
    token?: string | null;
    authorization?: string;
    body?: unknown;
    method?: string;
    query?: string;
  } = {},
): Request {
  const headers = new Headers();
  if (options.authorization !== undefined) {
    headers.set("authorization", options.authorization);
  } else if (options.token) {
    headers.set("authorization", `Bearer ${options.token}`);
  }
  return new Request(
    `http://localhost/api/internal/missions/${id}/report${options.query ?? ""}`,
    {
      method: options.method ?? "POST",
      headers,
      body:
        options.body === undefined
          ? undefined
          : typeof options.body === "string"
            ? options.body
            : JSON.stringify(options.body),
    },
  );
}

function callPost(id: string, request: Request): Promise<NextResponse> {
  return POST(request, { params: Promise.resolve({ id }) });
}

/** A chunked/streamed POST (no content-length of its own). `declaredLength`
 *  lets a test send a lying content-length header. */
function streamedReportRequest(
  id: string,
  options: {
    token: string;
    chunks: Uint8Array[];
    declaredLength?: string;
  },
): Request {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of options.chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  const headers = new Headers({
    authorization: `Bearer ${options.token}`,
    "content-type": "application/json",
  });
  if (options.declaredLength !== undefined) {
    headers.set("content-length", options.declaredLength);
  }
  return new Request(
    `http://localhost/api/internal/missions/${id}/report`,
    {
      method: "POST",
      headers,
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" },
  );
}

function utf8Chunks(text: string, size = 8_192): Uint8Array[] {
  const bytes = new TextEncoder().encode(text);
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += size) {
    chunks.push(bytes.slice(offset, offset + size));
  }
  return chunks;
}

beforeEach(async () => {
  await runMigrations();
  await query("DELETE FROM mission_events");
  await query("DELETE FROM mission_cycles");
  await query("DELETE FROM missions");
  await query("DELETE FROM thread_metadata");
  await query("DELETE FROM run_state");
  _resetForTests();
  mockCheckUserLimit.mockReset();
  mockCheckUserLimit.mockReturnValue(null);
  process.env.MISSION_CALLBACK_SECRET = SECRET;
});

afterEach(() => {
  delete process.env.MISSION_CALLBACK_SECRET;
  delete process.env.MISSION_CALLBACK_BASE_URL;
});

describe("POST /api/internal/missions/[id]/report — method + configuration", () => {
  it("answers 405 for every non-POST method with Allow + no-store", async () => {
    for (const handler of [GET, PUT, PATCH, DELETE]) {
      const res = handler();
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("returns 503 MISSIONS_NOT_CONFIGURED when the secret is unset (app boot does not depend on it)", async () => {
    delete process.env.MISSION_CALLBACK_SECRET;
    const res = await callPost("mission-x", reportRequest("mission-x", {
      authorization: "Bearer whatever",
      body: { status: "continue", summary: "hi", plan: [], state: {} },
    }));
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toMatchObject({ code: "MISSIONS_NOT_CONFIGURED" });
  });
});

describe("POST /api/internal/missions/[id]/report — authentication", () => {
  let missionId: string;
  let cycleId: string;

  beforeEach(async () => {
    const mission = await createMission(missionInput());
    missionId = mission.id;
    cycleId = (await startCycle(mission.id)).id;
  });

  it("rejects a missing Authorization header", async () => {
    const res = await callPost(missionId, reportRequest(missionId, {
      body: { status: "continue", summary: "hi", plan: [], state: {} },
    }));
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects malformed Authorization headers", async () => {
    for (const authorization of [
      "Basic abc",
      "Bearer",
      "Bearer ",
      "Bearer two tokens",
      `Token ${tokenFor(missionId, cycleId)}`,
    ]) {
      const res = await callPost(missionId, reportRequest(missionId, {
        authorization,
        body: { status: "continue", summary: "hi", plan: [], state: {} },
      }));
      expect(res.status).toBe(401);
    }
  });

  it("rejects a valid token supplied only in the query string", async () => {
    const token = tokenFor(missionId, cycleId);
    const res = await callPost(missionId, reportRequest(missionId, {
      query: `?token=${encodeURIComponent(token)}`,
      body: { status: "continue", summary: "hi", plan: [], state: {} },
    }));
    expect(res.status).toBe(401);
  });

  it("rejects a token signed with the wrong secret", async () => {
    const token = jwt.sign(
      { missionId, cycleId, orgId: ORG, userId: USER },
      OTHER_SECRET,
      {
        algorithm: "HS256",
        audience: MISSION_CALLBACK_AUDIENCE,
        expiresIn: 60,
        header: { alg: "HS256", typ: MISSION_TOKEN_TYP },
      },
    );
    const res = await callPost(missionId, reportRequest(missionId, {
      token,
      body: { status: "continue", summary: "hi", plan: [], state: {} },
    }));
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "MISSION_TOKEN_INVALID" });
  });

  it("rejects a token whose typ is not mission", async () => {
    const token = rawToken(
      { missionId, cycleId, orgId: ORG, userId: USER },
      { header: { alg: "HS256", typ: "JWT" } },
    );
    const res = await callPost(missionId, reportRequest(missionId, {
      token,
      body: { status: "continue", summary: "hi", plan: [], state: {} },
    }));
    expect(res.status).toBe(401);
  });

  it("rejects a token minted for another audience", async () => {
    const token = rawToken(
      { missionId, cycleId, orgId: ORG, userId: USER },
      { audience: "some-other-audience" },
    );
    const res = await callPost(missionId, reportRequest(missionId, {
      token,
      body: { status: "continue", summary: "hi", plan: [], state: {} },
    }));
    expect(res.status).toBe(401);
  });

  it("rejects an expired token", async () => {
    const token = rawToken(
      { missionId, cycleId, orgId: ORG, userId: USER },
      { expiresIn: -10 },
    );
    const res = await callPost(missionId, reportRequest(missionId, {
      token,
      body: { status: "continue", summary: "hi", plan: [], state: {} },
    }));
    expect(res.status).toBe(401);
  });

  it("applies checkUserLimit with the token's user and the missionCallback bucket", async () => {
    mockCheckUserLimit.mockReturnValue(
      NextResponse.json({ error: "Too many requests." }, { status: 429 }),
    );
    const res = await callPost(missionId, reportRequest(missionId, {
      token: tokenFor(missionId, cycleId),
      body: { status: "continue", summary: "hi", plan: [], state: {} },
    }));
    expect(res.status).toBe(429);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(mockCheckUserLimit).toHaveBeenCalledWith(USER, "missionCallback");
  });
});

describe("POST /api/internal/missions/[id]/report — token/row binding", () => {
  it("rejects a token minted for a different mission than the path", async () => {
    const mission = await createMission(missionInput());
    const cycle = await startCycle(mission.id);
    const res = await callPost(mission.id, reportRequest(mission.id, {
      token: tokenFor("mission-other", cycle.id),
      body: { status: "continue", summary: "hi", plan: [], state: {} },
    }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "MISSION_TOKEN_MISMATCH" });
  });

  it("rejects a token whose user does not own the mission", async () => {
    const mission = await createMission(missionInput());
    const cycle = await startCycle(mission.id);
    const res = await callPost(mission.id, reportRequest(mission.id, {
      token: tokenFor(mission.id, cycle.id, { userId: "someone-else" }),
      body: { status: "continue", summary: "hi", plan: [], state: {} },
    }));
    expect(res.status).toBe(403);
  });

  it("rejects a token whose org does not own the mission", async () => {
    const mission = await createMission(missionInput());
    const cycle = await startCycle(mission.id);
    const res = await callPost(mission.id, reportRequest(mission.id, {
      token: tokenFor(mission.id, cycle.id, { orgId: "other-org" }),
      body: { status: "continue", summary: "hi", plan: [], state: {} },
    }));
    expect(res.status).toBe(403);
  });

  it("rejects a token whose cycle does not exist", async () => {
    const mission = await createMission(missionInput());
    await startCycle(mission.id);
    const res = await callPost(mission.id, reportRequest(mission.id, {
      token: tokenFor(mission.id, "cycle-missing"),
      body: { status: "continue", summary: "hi", plan: [], state: {} },
    }));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "MISSION_CYCLE_NOT_FOUND" });
  });

  it("rejects a token whose cycle belongs to another mission", async () => {
    const mission = await createMission(missionInput());
    await startCycle(mission.id);
    const other = await createMission(missionInput());
    const otherCycle = await startCycle(other.id, "run-other");
    const res = await callPost(mission.id, reportRequest(mission.id, {
      token: tokenFor(mission.id, otherCycle.id),
      body: { status: "continue", summary: "hi", plan: [], state: {} },
    }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "MISSION_TOKEN_MISMATCH" });
  });

  it("rejects a report for a missing (deleted) mission", async () => {
    const res = await callPost("mission-gone", reportRequest("mission-gone", {
      token: tokenFor("mission-gone", "cycle-1"),
      body: { status: "continue", summary: "hi", plan: [], state: {} },
    }));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "MISSION_NOT_FOUND" });
  });

  it("rejects a report for a cancelled mission", async () => {
    const mission = await createMission(missionInput());
    const cycle = await startCycle(mission.id);
    await transitionMission({ id: mission.id, expected: "running", to: "cancelled" });
    const res = await callPost(mission.id, reportRequest(mission.id, {
      token: tokenFor(mission.id, cycle.id),
      body: { status: "continue", summary: "hi", plan: [], state: {} },
    }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "MISSION_CANCELLED" });
  });
});

describe("POST /api/internal/missions/[id]/report — body validation", () => {
  let missionId: string;
  let cycleId: string;

  beforeEach(async () => {
    const mission = await createMission(missionInput());
    missionId = mission.id;
    cycleId = (await startCycle(mission.id)).id;
  });

  it("rejects a body over 64 KB", async () => {
    const res = await callPost(missionId, reportRequest(missionId, {
      token: tokenFor(missionId, cycleId),
      body: { status: "continue", summary: "x".repeat(70_000) },
    }));
    expect(res.status).toBe(413);
  });

  it("rejects a streamed multibyte body over the BYTE cap", async () => {
    // 40k chars but 80k UTF-8 bytes: under the old character check, over
    // the real cap.
    const res = await callPost(
      missionId,
      streamedReportRequest(missionId, {
        token: tokenFor(missionId, cycleId),
        chunks: utf8Chunks(JSON.stringify({ status: "continue", summary: "é".repeat(40_000) })),
      }),
    );
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: "REPORT_TOO_LARGE" });
  });

  it("rejects an oversized stream even when content-length lies", async () => {
    const res = await callPost(
      missionId,
      streamedReportRequest(missionId, {
        token: tokenFor(missionId, cycleId),
        chunks: utf8Chunks("x".repeat(70_000)),
        declaredLength: "10",
      }),
    );
    expect(res.status).toBe(413);
  });

  it("accepts a streamed body under the cap", async () => {
    const res = await callPost(
      missionId,
      streamedReportRequest(missionId, {
        token: tokenFor(missionId, cycleId),
        chunks: utf8Chunks(
          JSON.stringify({
            status: "continue",
            summary: "streamed report",
            plan: [],
            state: {},
          }),
          16,
        ),
      }),
    );
    expect(res.status).toBe(200);
    expect((await getMissionCycle(cycleId))?.report).toMatchObject({
      summary: "streamed report",
    });
  });

  it("rejects a non-JSON body", async () => {
    const res = await callPost(missionId, reportRequest(missionId, {
      token: tokenFor(missionId, cycleId),
      body: "not json",
    }));
    expect(res.status).toBe(400);
  });

  it("rejects an invalid report with zod issues", async () => {
    const res = await callPost(missionId, reportRequest(missionId, {
      token: tokenFor(missionId, cycleId),
      body: {
        status: "blocked",
        summary: "Needs the shop name",
        plan: [],
        state: {},
      },
    }));
    expect(res.status).toBe(400);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body.error).toBe("Validation failed");
    expect(body.details.fieldErrors.blocker).toBeTruthy();
    expect(body.details.fieldErrors.blocker[0]).toMatch(/blocker/i);
    // Nothing was written.
    expect((await getMissionCycle(cycleId))?.report).toBeNull();
  });

  it("protects pending tasks and dependents even if the answer arrived mid-run", async () => {
    const held = { id: 1, step: "Publish", priority: "high", status: "blocked", note: "Approval" };
    const child = { id: 2, step: "Promote", priority: "high", status: "todo", depends_on: [1] };
    const other = { id: 3, step: "Research", priority: "low", status: "todo" };
    const plan = [held, child, other];
    await query("UPDATE missions SET plan = $2 WHERE id = $1", [missionId, JSON.stringify(plan)]);
    await query("UPDATE mission_cycles SET pending_task_id = 1 WHERE id = $1", [cycleId]);
    const submit = (tasks: unknown[], blocked = false) =>
      callPost(missionId, reportRequest(missionId, {
        token: tokenFor(missionId, cycleId),
        body: { status: blocked ? "blocked" : "continue", summary: "Research.", plan: tasks, state: {},
          ...(blocked ? { blocker: { kind: "input", title: "Another", detail: "Question", request: {} } } : {}),
        },
      }));
    expect((await submit([{ ...held, status: "done" }, child, other])).status).toBe(400);
    expect((await submit([held, { ...child, depends_on: [], status: "doing" }, other])).status).toBe(400);
    expect((await submit(plan, true)).status).toBe(400);
    expect((await getMissionCycle(cycleId))?.report).toBeNull();
    expect((await submit([held, child, { ...other, status: "done" }])).status).toBe(200);
  });

  it("retains current work when a resumed tool reports against an older plan", async () => {
    const plan = [{ id: 3, step: "Research", priority: "high", status: "done" }];
    await query("UPDATE missions SET plan = $2 WHERE id = $1", [missionId, JSON.stringify(plan)]);
    await query("UPDATE mission_cycles SET resumed_from = 'paused-call' WHERE id = $1", [cycleId]);
    const res = await callPost(missionId, reportRequest(missionId, {
      token: tokenFor(missionId, cycleId),
      body: { status: "done", summary: "Published as approved.", result: "Published", plan: [],
        state: { stale: true }, handoff: "old snapshot" },
    }));
    expect(res.status).toBe(200);
    const saved = (await getMissionCycle(cycleId))?.report;
    expect(saved).toMatchObject({ status: "continue", summary: "Published as approved.", state: {}, plan });
    expect(saved).not.toHaveProperty("handoff");
  });

  it("keeps the mailbox open to correct invalid dependencies, lost tasks and premature completion", async () => {
    const task = { id: 1, step: "Prepare images", priority: "high", status: "todo" };
    await query("UPDATE missions SET plan = $2 WHERE id = $1", [missionId, JSON.stringify([task])]);
    const submit = (plan: unknown[], status = "continue") =>
      callPost(missionId, reportRequest(missionId, {
        token: tokenFor(missionId, cycleId),
        body: { status, summary: "Reviewed the images.", result: "Reviewed", plan, state: {} },
      }));
    const invalid = await submit([{ ...task, depends_on: [1] }]);
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).details.fieldErrors.plan[0]).toMatch(/circular/i);
    expect(await (await submit([])).json()).toMatchObject({ code: "MISSING_OPEN_TASKS" });
    expect(await (await submit([task], "done")).json()).toMatchObject({ code: "UNFINISHED_TASKS" });
    expect((await getMissionCycle(cycleId))?.report).toBeNull();
    const revised = [{ ...task, status: "cancelled", note: "Owner supplied images" }];
    expect((await submit(revised, "done")).status).toBe(200);
    expect((await getMissionCycle(cycleId))?.report).toMatchObject({ plan: revised });
    expect(await (await submit([])).json()).toMatchObject({ stored: false });
  });

  it("rejects a report without plan or state so the durable plan cannot go stale", async () => {
    for (const missing of ["plan", "state"] as const) {
      const body: Record<string, unknown> = {
        status: "continue",
        summary: "Made progress.",
        plan: [],
        state: {},
      };
      delete body[missing];
      const res = await callPost(missionId, reportRequest(missionId, {
        token: tokenFor(missionId, cycleId),
        body,
      }));
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error).toBe("Validation failed");
      expect(json.details.fieldErrors[missing]).toBeTruthy();
      expect(json.details.fieldErrors[missing][0]).toContain("Every report must include");
    }
    expect((await getMissionCycle(cycleId))?.report).toBeNull();
  });
});

describe("POST /api/internal/missions/[id]/report — storage", () => {
  it("stores a valid report without mutating mission or cycle status", async () => {
    const mission = await createMission(missionInput());
    const cycle = await startCycle(mission.id);
    const report = {
      status: "continue",
      summary: "Created two drafts.",
      next_step: "Create three more.",
      plan: [{ id: 1, priority: "high", step: "Create five drafts", status: "doing" }],
      state: { shop: "example" },
    };

    const res = await callPost(mission.id, reportRequest(mission.id, {
      token: tokenFor(mission.id, cycle.id),
      body: report,
    }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      ok: true,
      cycle_id: cycle.id,
      stored: true,
    });

    const stored = await getMissionCycle(cycle.id);
    expect(stored?.report).toEqual(report);
    // The callback is a mailbox — status belongs to the worker.
    expect(stored?.status).toBe("running");
    expect((await getMission(mission.id))?.status).toBe("running");

    const events = await listMissionEvents(mission.id);
    const received = events.filter((e) => e.type === "report_received");
    expect(received).toHaveLength(1);
    expect(received[0].cycleId).toBe(cycle.id);
    expect(received[0].payload).toEqual({
      cycleId: cycle.id,
      status: "continue",
      stored: true,
    });
    // No report body or secrets in the journal.
    expect(JSON.stringify(received[0].payload)).not.toContain("Created two drafts");
    expect(JSON.stringify(received[0].payload)).not.toContain("example");
  });

  it("accepts a late report for a cycle that already ended", async () => {
    const mission = await createMission(missionInput());
    const cycle = await startCycle(mission.id);
    await finishMissionCycle(cycle.id, "completed");
    const before = await getMissionCycle(cycle.id);
    expect(before?.status).toBe("completed");
    expect(before?.report).toBeNull();

    const res = await callPost(mission.id, reportRequest(mission.id, {
      token: tokenFor(mission.id, cycle.id),
      body: {
        status: "done",
        summary: "Finished after the worker gave up.",
        result: "Finished after the worker gave up on the run.",
        plan: [{ id: 1, priority: "high", step: "Finish the task", status: "done" }],
        state: {},
      },
    }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, stored: true });

    const after = await getMissionCycle(cycle.id);
    expect(after?.status).toBe("completed");
    expect(after?.report).toMatchObject({ status: "done" });
  });

  it("never overwrites an existing report (second callback is idempotent)", async () => {
    const mission = await createMission(missionInput());
    const cycle = await startCycle(mission.id);

    const first = await callPost(mission.id, reportRequest(mission.id, {
      token: tokenFor(mission.id, cycle.id),
      body: { status: "continue", summary: "First report.", plan: [], state: {} },
    }));
    expect(await first.json()).toMatchObject({ stored: true });

    const second = await callPost(mission.id, reportRequest(mission.id, {
      token: tokenFor(mission.id, cycle.id),
      body: {
        status: "wait",
        summary: "Second report.",
        wake_at: "2099-01-01T00:00:00Z",
        plan: [],
        state: {},
      },
    }));
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ ok: true, stored: false });

    const stored = await getMissionCycle(cycle.id);
    expect(stored?.report).toMatchObject({ summary: "First report." });
  });
});
