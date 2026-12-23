/**
 * Internal artifact callback. Real Postgres for the mission/cycle/token
 * bindings; the S3 client and outbound URL fetch are mocked.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";
import { useRealPostgres } from "@/lib/db/test-postgres";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import { createMission, getMission } from "@/lib/missions/store";
import { createMissionCallbackToken } from "@/lib/missions/token";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import {
  assertSafeUrl,
  fetchGuardedRedirects,
  UnsafeUrlError,
} from "@/lib/net/safe-fetch";
import { deleteObject, putObject } from "@/lib/storage/client";
import { POST } from "./route";

vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));
vi.mock("@/lib/net/safe-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/net/safe-fetch")>();
  return {
    ...actual,
    assertSafeUrl: vi.fn(),
    fetchGuardedRedirects: vi.fn(),
  };
});
vi.mock("@/lib/storage/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/storage/client")>();
  return {
    ...actual,
    putObject: vi.fn(),
    deleteObject: vi.fn(),
  };
});

const USER = {
  id: "user-callback",
  role: "user",
  name: "Alice",
  email: "alice@example.com",
  orgId: "org-artifacts",
};
const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01,
]);

let restorePg: (() => void) | null = null;
let pgStarted = false;

beforeAll(async () => {
  process.env.MISSION_CALLBACK_SECRET = "artifact-callback-test-secret-".padEnd(48, "x");
  restorePg = await useRealPostgres();
  pgStarted = restorePg !== null;
});

afterAll(() => {
  restorePg?.();
  restorePg = null;
  delete process.env.MISSION_CALLBACK_SECRET;
});

beforeEach(async () => {
  vi.mocked(checkUserLimit).mockReset().mockReturnValue(null);
  vi.mocked(putObject).mockReset().mockResolvedValue(undefined);
  vi.mocked(deleteObject).mockReset().mockResolvedValue(undefined);
  vi.mocked(assertSafeUrl).mockReset().mockResolvedValue(undefined);
  vi.mocked(fetchGuardedRedirects).mockReset();
  if (!pgStarted) return;
  await runMigrations();
  await query("DELETE FROM missions");
  await query("DELETE FROM thread_metadata");
});

function itPg(name: string, fn: () => Promise<void>): void {
  it(name, async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    await fn();
  });
}

async function seedMission(overrides: { status?: string } = {}) {
  const mission = await createMission({
    orgId: USER.orgId,
    userId: USER.id,
    userName: USER.name,
    userEmail: USER.email,
    userRole: USER.role,
    model: { provider: "openai", id: "gpt-4o" }, tools: [], ownerAlerts: false,
    threadId: `thread-${randomUUID()}`,
    title: "Mission: artifacts",
    goal: "Produce images.",
    successCriteria: null,
    constraints: null,
    maxCycles: 10,
    cycleTimeoutMinutes: 30,
    quietHours: null,
    minWakeMinutes: 5,
    emailNotifications: false,
  });
  if (overrides.status) {
    await query(`UPDATE missions SET status = $2 WHERE id = $1`, [
      mission.id,
      overrides.status,
    ]);
  }
  await query(
    `INSERT INTO mission_cycles (id, mission_id, seq, status, wake_reason)
     VALUES ($1,$2,1,'running','create')`,
    [`cycle-${mission.id}`, mission.id],
  );
  return mission;
}

function tokenFor(
  mission: { id: string; orgId: string; userId: string },
  cycleId: string,
): string {
  return createMissionCallbackToken({
    missionId: mission.id,
    cycleId,
    orgId: mission.orgId,
    userId: mission.userId,
    ttlSeconds: 600,
  });
}

function postRequest(
  missionId: string,
  body: unknown,
  token?: string,
  headers: Record<string, string> = {},
): Request {
  return new Request(
    `http://localhost/api/internal/missions/${missionId}/artifacts`,
    {
      method: "POST",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "Content-Type": "application/json",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
  );
}

function params(id: string) {
  return { params: Promise.resolve({ id }) };
}

const VALID = {
  name: "draft.png",
  mime: "image/png",
  base64: PNG.toString("base64"),
};

describe("POST /api/internal/missions/:id/artifacts", () => {
  it("returns 503 when mission callbacks are not configured", async () => {
    delete process.env.MISSION_CALLBACK_SECRET;
    try {
      const res = await POST(postRequest("m1", VALID), params("m1"));
      expect(res.status).toBe(503);
    } finally {
      process.env.MISSION_CALLBACK_SECRET = "artifact-callback-test-secret-".padEnd(48, "x");
    }
  });

  it("returns 401 without a bearer token", async () => {
    const res = await POST(postRequest("m1", VALID), params("m1"));
    expect(res.status).toBe(401);
  });

  itPg("passes a rate-limit rejection through", async () => {
    const mission = await seedMission();
    const token = tokenFor(mission, `cycle-${mission.id}`);
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      NextResponse.json({ error: "Too many requests" }, { status: 429 }),
    );

    const res = await POST(
      postRequest(mission.id, VALID, token),
      params(mission.id),
    );

    expect(res.status).toBe(429);
    expect(putObject).not.toHaveBeenCalled();
  });

  itPg("rejects a token minted for another mission", async () => {
    const mission = await seedMission();
    const otherCycle = "cycle-other";
    const token = createMissionCallbackToken({
      missionId: "other-mission",
      cycleId: otherCycle,
      orgId: USER.orgId,
      userId: USER.id,
      ttlSeconds: 600,
    });

    const res = await POST(
      postRequest(mission.id, VALID, token),
      params(mission.id),
    );

    expect(res.status).toBe(403);
    expect(putObject).not.toHaveBeenCalled();
  });

  itPg("rejects a token whose owner/org no longer matches the mission", async () => {
    const mission = await seedMission();
    const token = createMissionCallbackToken({
      missionId: mission.id,
      cycleId: `cycle-${mission.id}`,
      orgId: "other-org",
      userId: USER.id,
      ttlSeconds: 600,
    });

    const res = await POST(
      postRequest(mission.id, VALID, token),
      params(mission.id),
    );

    expect(res.status).toBe(403);
    expect(putObject).not.toHaveBeenCalled();
  });

  itPg("rejects a cycle that belongs to another mission", async () => {
    const first = await seedMission();
    const second = await seedMission();
    const token = tokenFor(second, `cycle-${first.id}`);

    const res = await POST(
      postRequest(second.id, VALID, token),
      params(second.id),
    );

    expect(res.status).toBe(403);
    expect(putObject).not.toHaveBeenCalled();
  });

  itPg("refuses a cancelled mission", async () => {
    const mission = await seedMission({ status: "cancelled" });
    const token = tokenFor(mission, `cycle-${mission.id}`);

    const res = await POST(
      postRequest(mission.id, VALID, token),
      params(mission.id),
    );

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({ code: "MISSION_CANCELLED" });
  });

  itPg("rejects an oversized content-length before reading the body", async () => {
    const mission = await seedMission();
    const token = tokenFor(mission, `cycle-${mission.id}`);
    const res = await POST(
      postRequest(mission.id, VALID, token, {
        "Content-Length": String(36 * 1024 * 1024),
      }),
      params(mission.id),
    );

    expect(res.status).toBe(413);
    expect(putObject).not.toHaveBeenCalled();
  });

  itPg("404s a deleted mission and a missing cycle", async () => {
    const mission = await seedMission();
    const token = tokenFor(mission, `cycle-${mission.id}`);
    await query(`DELETE FROM missions WHERE id = $1`, [mission.id]);

    const gone = await POST(
      postRequest(mission.id, VALID, token),
      params(mission.id),
    );
    expect(gone.status).toBe(404);
    await expect(gone.json()).resolves.toMatchObject({
      code: "MISSION_NOT_FOUND",
    });

    const alive = await seedMission();
    const missingCycle = await POST(
      postRequest(alive.id, VALID, tokenFor(alive, "cycle-does-not-exist")),
      params(alive.id),
    );
    expect(missingCycle.status).toBe(404);
    await expect(missingCycle.json()).resolves.toMatchObject({
      code: "MISSION_CYCLE_NOT_FOUND",
    });
  });

  itPg("rejects a streamed body past the cap even without content-length", async () => {
    const mission = await seedMission();
    const token = tokenFor(mission, `cycle-${mission.id}`);
    const megabyte = new TextEncoder().encode("x".repeat(1024 * 1024));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let index = 0; index < 36; index += 1) {
          controller.enqueue(megabyte);
        }
        controller.close();
      },
    });
    const request = new Request(
      `http://localhost/api/internal/missions/${mission.id}/artifacts`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: stream,
        duplex: "half",
      } as RequestInit & { duplex: "half" },
    );

    const res = await POST(request, params(mission.id));
    expect(res.status).toBe(413);
    expect(putObject).not.toHaveBeenCalled();
  });

  itPg("rejects invalid JSON and invalid artifact arguments", async () => {
    const mission = await seedMission();
    const token = tokenFor(mission, `cycle-${mission.id}`);

    const badJson = await POST(
      postRequest(mission.id, "{not-json", token),
      params(mission.id),
    );
    expect(badJson.status).toBe(400);

    const badArgs = await POST(
      postRequest(
        mission.id,
        { name: "x.png", mime: "image/svg+xml", base64: "aGVsbG8=" },
        token,
      ),
      params(mission.id),
    );
    expect(badArgs.status).toBe(400);
    expect(putObject).not.toHaveBeenCalled();
  });

  itPg("rejects a private URL before uploading", async () => {
    const mission = await seedMission();
    const token = tokenFor(mission, `cycle-${mission.id}`);
    vi.mocked(assertSafeUrl).mockRejectedValueOnce(
      new UnsafeUrlError("private address"),
    );

    const res = await POST(
      postRequest(
        mission.id,
        {
          name: "meta.png",
          mime: "image/png",
          url: "https://169.254.169.254/latest/meta-data",
        },
        token,
      ),
      params(mission.id),
    );

    expect(res.status).toBe(400);
    expect(putObject).not.toHaveBeenCalled();
  });

  itPg("rejects a MIME / magic-byte mismatch", async () => {
    const mission = await seedMission();
    const token = tokenFor(mission, `cycle-${mission.id}`);

    const res = await POST(
      postRequest(
        mission.id,
        {
          name: "fake.png",
          mime: "image/png",
          base64: Buffer.from("hello").toString("base64"),
        },
        token,
      ),
      params(mission.id),
    );

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ code: "ARTIFACT_INVALID" });
    expect(putObject).not.toHaveBeenCalled();
  });

  itPg("saves an artifact and returns only its id", async () => {
    const mission = await seedMission();
    const token = tokenFor(mission, `cycle-${mission.id}`);

    const res = await POST(
      postRequest(mission.id, VALID, token),
      params(mission.id),
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["artifact_id"]);
    expect(typeof body.artifact_id).toBe("string");
    expect(putObject).toHaveBeenCalledTimes(1);

    const row = await query<{ mission_id: string; name: string }>(
      `SELECT mission_id, name FROM artifacts WHERE id = $1`,
      [body.artifact_id],
    );
    expect(row.rows[0]).toEqual({ mission_id: mission.id, name: "draft.png" });
  });

  itPg("accepts a late upload for a settled cycle", async () => {
    const mission = await seedMission();
    await query(
      `UPDATE mission_cycles SET status='completed', ended_at=now()
       WHERE mission_id=$1`,
      [mission.id],
    );
    const token = tokenFor(mission, `cycle-${mission.id}`);

    const res = await POST(
      postRequest(mission.id, VALID, token),
      params(mission.id),
    );

    expect(res.status).toBe(200);
    expect(await getMission(mission.id)).not.toBeNull();
  });
});
