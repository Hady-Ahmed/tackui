/**
 * Artifact metadata list for the mission Artifacts tab. Real Postgres for the
 * mission ownership check; the list itself is a plain metadata query.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";
import { useRealPostgres } from "@/lib/db/test-postgres";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import { createMission } from "@/lib/missions/store";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { GET } from "./route";

vi.mock("@/lib/auth/context", () => ({
  getCurrentUser: vi.fn(),
}));
vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));

const USER = {
  id: "user-artifact-list",
  role: "user",
  name: "Alice",
  email: "alice@example.com",
  orgId: "org-artifacts",
};
const OTHER = {
  id: "user-other",
  role: "user",
  name: "Bob",
  email: "bob@example.com",
  orgId: "org-artifacts",
};

let restorePg: (() => void) | null = null;
let pgStarted = false;

beforeAll(async () => {
  process.env.MISSION_CALLBACK_SECRET = "artifact-list-test-secret-".padEnd(48, "x");
  restorePg = await useRealPostgres();
  pgStarted = restorePg !== null;
});

afterAll(() => {
  restorePg?.();
  restorePg = null;
  delete process.env.MISSION_CALLBACK_SECRET;
});

beforeEach(async () => {
  vi.mocked(getCurrentUser).mockReset().mockResolvedValue(USER);
  vi.mocked(checkUserLimit).mockReturnValue(null);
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

async function seedMission(userId = USER.id) {
  return createMission({
    orgId: USER.orgId,
    userId,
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
}

async function seedArtifact(
  missionId: string,
  name: string,
  createdAt: string,
): Promise<string> {
  const id = randomUUID();
  await query(
    `INSERT INTO artifacts (id, org_id, user_id, mission_id, cycle_id, name,
       mime, size, storage_key, metadata, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)`,
    [
      id,
      USER.orgId,
      USER.id,
      missionId,
      "cycle-1",
      name,
      "image/png",
      1234,
      `missions/${missionId}/${id}`,
      JSON.stringify({ width: 2000 }),
      createdAt,
    ],
  );
  return id;
}

function params(id: string) {
  return { params: Promise.resolve({ id }) };
}

function getRequest(id: string): Request {
  return new Request(`http://localhost/api/missions/${id}/artifacts`);
}

describe("GET /api/missions/:id/artifacts", () => {
  it("returns 401 when unauthenticated", async () => {
    vi.mocked(getCurrentUser).mockResolvedValueOnce(null);
    const res = await GET(getRequest("m1"), params("m1"));
    expect(res.status).toBe(401);
  });

  it("returns 503 when missions are not configured", async () => {
    delete process.env.MISSION_CALLBACK_SECRET;
    try {
      const res = await GET(getRequest("m1"), params("m1"));
      expect(res.status).toBe(503);
      await expect(res.json()).resolves.toMatchObject({
        code: "MISSIONS_NOT_CONFIGURED",
      });
    } finally {
      process.env.MISSION_CALLBACK_SECRET = "artifact-list-test-secret-".padEnd(48, "x");
    }
  });

  it("passes a rate-limit rejection through", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      NextResponse.json({ error: "Too many requests" }, { status: 429 }),
    );
    const res = await GET(getRequest("m1"), params("m1"));
    expect(res.status).toBe(429);
  });

  itPg("returns 404 for another user's mission", async () => {
    const mission = await seedMission(OTHER.id);

    const res = await GET(getRequest(mission.id), params(mission.id));

    expect(res.status).toBe(404);
  });

  itPg("lists metadata newest first without exposing storage keys", async () => {
    const mission = await seedMission();
    const older = await seedArtifact(mission.id, "older.png", "2026-01-01T00:00:00Z");
    const newer = await seedArtifact(mission.id, "newer.png", "2026-01-02T00:00:00Z");

    const res = await GET(getRequest(mission.id), params(mission.id));

    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<Record<string, unknown>>;
    expect(body.map((artifact) => artifact.id)).toEqual([newer, older]);
    expect(body[0]).toMatchObject({
      name: "newer.png",
      mime: "image/png",
      size: 1234,
      metadata: { width: 2000 },
    });
    expect(body[0]).not.toHaveProperty("storageKey");
  });

  itPg("redacts secret-shaped metadata keys from stored rows", async () => {
    const mission = await seedMission();
    const id = randomUUID();
    await query(
      `INSERT INTO artifacts (id, org_id, user_id, mission_id, cycle_id, name,
         mime, size, storage_key, metadata)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`,
      [
        id,
        USER.orgId,
        USER.id,
        mission.id,
        "cycle-1",
        "legacy.png",
        "image/png",
        1234,
        `missions/${mission.id}/${id}`,
        JSON.stringify({ width: 2000, token: "legacy-secret" }),
      ],
    );

    const res = await GET(getRequest(mission.id), params(mission.id));

    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<Record<string, unknown>>;
    expect(body[0]?.metadata).toEqual({ width: 2000, token: "[redacted]" });
  });

  itPg("returns an empty list for a mission with no artifacts", async () => {
    const mission = await seedMission();

    const res = await GET(getRequest(mission.id), params(mission.id));

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual([]);
  });
});
