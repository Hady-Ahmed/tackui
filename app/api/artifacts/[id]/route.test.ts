/**
 * Authenticated artifact download. Real Postgres for the mission ownership
 * joins; the S3 client is mocked (no bucket in tests).
 */
import { randomUUID } from "node:crypto";
import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useRealPostgres } from "@/lib/db/test-postgres";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import { NextResponse } from "next/server";
import { createMission } from "@/lib/missions/store";
import { createMissionCallbackToken } from "@/lib/missions/token";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { getObject, isStorageConfigured, StorageNotConfiguredError } from "@/lib/storage/client";
import { GET } from "./route";

vi.mock("@/lib/auth/context", () => ({
  getCurrentUser: vi.fn(),
}));
vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));
vi.mock("@/lib/storage/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/storage/client")>();
  return {
    ...actual,
    getObject: vi.fn(),
    isStorageConfigured: vi.fn(),
  };
});

const USER = {
  id: "user-artifact-owner",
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

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01,
]);
const PDF = new TextEncoder().encode("%PDF-1.7\nreport");

let restorePg: (() => void) | null = null;
let pgStarted = false;

beforeAll(async () => {
  process.env.MISSION_CALLBACK_SECRET = "artifact-route-test-secret-".padEnd(48, "x");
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
  vi.mocked(isStorageConfigured).mockReset().mockReturnValue(true);
  vi.mocked(getObject).mockReset().mockImplementation(async () => ({
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(PNG);
        controller.close();
      },
    }),
  }));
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
  return mission;
}

async function seedArtifact(options: {
  missionId: string;
  mime?: string;
  name?: string;
  size?: number;
  userId?: string;
  orgId?: string;
  storageKey?: string;
}): Promise<string> {
  const id = randomUUID();
  await query(
    `INSERT INTO artifacts (id, org_id, user_id, mission_id, cycle_id, name,
       mime, size, storage_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      id,
      options.orgId ?? USER.orgId,
      options.userId ?? USER.id,
      options.missionId,
      "cycle-1",
      options.name ?? "draft.png",
      options.mime ?? "image/png",
      options.size ?? PNG.byteLength,
      options.storageKey ?? `missions/${options.missionId}/${randomUUID()}`,
    ],
  );
  return id;
}

function getRequest(id: string, token?: string): Request {
  return new Request(`http://localhost/api/artifacts/${id}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

function params(id: string) {
  return { params: Promise.resolve({ id }) };
}

describe("GET /api/artifacts/:id", () => {
  it("returns 404 for an unknown artifact", async () => {
    const res = await GET(getRequest("nope"), params("nope"));
    expect(res.status).toBe(404);
  });

  itPg("returns 401 without a session or token", async () => {
    const mission = await seedMission();
    const id = await seedArtifact({ missionId: mission.id });
    vi.mocked(getCurrentUser).mockResolvedValueOnce(null);

    const res = await GET(getRequest(id), params(id));

    expect(res.status).toBe(401);
  });

  it("rejects an invalid bearer token before looking the artifact up", async () => {
    const res = await GET(getRequest("unknown-id", "not-a-token"), params("unknown-id"));
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({
      code: "MISSION_TOKEN_INVALID",
    });
    expect(getObject).not.toHaveBeenCalled();
  });

  itPg("honors the per-user download limit for sessions and mission tokens", async () => {
    const mission = await seedMission();
    const id = await seedArtifact({ missionId: mission.id });
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      NextResponse.json({ error: "Too many requests" }, { status: 429 }),
    );
    expect((await GET(getRequest(id), params(id))).status).toBe(429);

    const token = createMissionCallbackToken({
      missionId: mission.id,
      cycleId: "cycle-1",
      orgId: USER.orgId,
      userId: USER.id,
      ttlSeconds: 600,
    });
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      NextResponse.json({ error: "Too many requests" }, { status: 429 }),
    );
    expect((await GET(getRequest(id, token), params(id))).status).toBe(429);
    expect(getObject).not.toHaveBeenCalled();
  });

  itPg("hides another user's artifact behind a 404", async () => {
    const mission = await seedMission();
    const id = await seedArtifact({ missionId: mission.id });
    vi.mocked(getCurrentUser).mockResolvedValueOnce(OTHER);

    const res = await GET(getRequest(id), params(id));

    expect(res.status).toBe(404);
  });

  itPg("serves an image inline or as a named download with hardening headers", async () => {
    const mission = await seedMission();
    const key = `missions/${mission.id}/image`;
    const id = await seedArtifact({ missionId: mission.id, storageKey: key });

    const res = await GET(getRequest(id), params(id));

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("Content-Length")).toBe(String(PNG.byteLength));
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Security-Policy")).toBe("sandbox");
    expect(res.headers.get("Content-Disposition")).toContain("inline");
    expect(res.headers.get("Content-Disposition")).toContain('filename="draft.png"');
    expect(getObject).toHaveBeenCalledWith(key);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);

    const download = await GET(new Request(`http://localhost/api/artifacts/${id}?download=1`), params(id));
    expect(download.status).toBe(200);
    expect(download.headers.get("Content-Disposition")).toBe("attachment; filename=\"draft.png\"; filename*=UTF-8''draft.png");
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(PNG);
  });

  itPg("sends non-images as attachments with RFC 5987 filenames", async () => {
    const mission = await seedMission();
    const id = await seedArtifact({
      missionId: mission.id,
      mime: "application/pdf",
      name: "résumé final.pdf",
      size: PDF.byteLength,
    });
    vi.mocked(getObject).mockResolvedValueOnce({
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(PDF);
          controller.close();
        },
      }),
    });

    const res = await GET(getRequest(id), params(id));

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toContain("attachment");
    expect(res.headers.get("Content-Disposition")).toContain(
      "filename*=UTF-8''r%C3%A9sum%C3%A9%20final.pdf",
    );
  });

  itPg("percent-encodes the RFC 5987 attr-char exclusions", async () => {
    const mission = await seedMission();
    const id = await seedArtifact({
      missionId: mission.id,
      mime: "application/pdf",
      name: "it's (final)*.pdf",
      size: PDF.byteLength,
    });
    const res = await GET(getRequest(id), params(id));
    expect(res.headers.get("Content-Disposition")).toContain(
      "filename*=UTF-8''it%27s%20%28final%29%2A.pdf",
    );
  });

  itPg("answers 503 when storage is not configured", async () => {
    const mission = await seedMission();
    const id = await seedArtifact({ missionId: mission.id });
    vi.mocked(isStorageConfigured).mockReturnValueOnce(false);

    const res = await GET(getRequest(id), params(id));

    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toMatchObject({
      code: "ARTIFACT_STORAGE_UNAVAILABLE",
    });
    expect(getObject).not.toHaveBeenCalled();
  });

  itPg("accepts a mission token bound to the artifact's mission", async () => {
    const mission = await seedMission();
    const id = await seedArtifact({ missionId: mission.id });
    const token = createMissionCallbackToken({
      missionId: mission.id,
      cycleId: "cycle-1",
      orgId: USER.orgId,
      userId: USER.id,
      ttlSeconds: 600,
    });
    vi.mocked(getCurrentUser).mockResolvedValueOnce(null);

    const res = await GET(getRequest(id, token), params(id));

    expect(res.status).toBe(200);
    expect(getCurrentUser).not.toHaveBeenCalled();
  });

  itPg("rejects a token minted for another mission", async () => {
    const mission = await seedMission();
    const id = await seedArtifact({ missionId: mission.id });
    const token = createMissionCallbackToken({
      missionId: "other-mission",
      cycleId: "cycle-1",
      orgId: USER.orgId,
      userId: USER.id,
      ttlSeconds: 600,
    });

    const res = await GET(getRequest(id, token), params(id));

    expect(res.status).toBe(403);
    expect(getObject).not.toHaveBeenCalled();
  });

  itPg("rejects a token for a cancelled mission", async () => {
    const mission = await seedMission({ status: "cancelled" });
    const id = await seedArtifact({ missionId: mission.id });
    const token = createMissionCallbackToken({
      missionId: mission.id,
      cycleId: "cycle-1",
      orgId: USER.orgId,
      userId: USER.id,
      ttlSeconds: 600,
    });

    const res = await GET(getRequest(id, token), params(id));

    expect(res.status).toBe(409);
  });

  itPg("maps a missing object to 404", async () => {
    const mission = await seedMission();
    const id = await seedArtifact({ missionId: mission.id });
    const missing = Object.assign(new Error("no such key"), {
      name: "NoSuchKey",
    });
    vi.mocked(getObject).mockRejectedValueOnce(missing);

    const res = await GET(getRequest(id), params(id));

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toMatchObject({ code: "ARTIFACT_MISSING" });
  });

  itPg("maps an unconfigured bucket discovered at read time to 503", async () => {
    const mission = await seedMission();
    const id = await seedArtifact({ missionId: mission.id });
    vi.mocked(getObject).mockRejectedValueOnce(new StorageNotConfiguredError());

    const res = await GET(getRequest(id), params(id));

    expect(res.status).toBe(503);
  });
});
