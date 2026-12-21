import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { searchMissionMemory } from "@/lib/missions/memory";
import { getMission, getMissionCycle } from "@/lib/missions/store";
import { createMissionCallbackToken } from "@/lib/missions/token";
import { POST } from "./route";

vi.mock("@/lib/missions/store", () => ({ getMission: vi.fn(), getMissionCycle: vi.fn() }));
vi.mock("@/lib/missions/memory", () => ({ searchMissionMemory: vi.fn() }));
vi.mock("@/lib/ratelimit/middleware", () => ({ checkUserLimit: vi.fn() }));

const missionId = "m1";
const cycleId = "c1";
const userId = "u1";
const orgId = "o1";

function post(body: unknown = { query: "shipping delays", kind: "lesson" }, options: {
  token?: string | null; id?: string;
} = {}) {
  const token = options.token === undefined
    ? createMissionCallbackToken({ missionId, cycleId, userId, orgId, ttlSeconds: 300 })
    : options.token;
  return POST(new Request("http://localhost/api/internal/missions/m1/memory", {
    method: "POST",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(body),
  }), { params: Promise.resolve({ id: options.id ?? missionId }) });
}

beforeEach(() => {
  vi.stubEnv("MISSION_CALLBACK_SECRET", "missions-memory-callback-test-secret-45chars");
  vi.clearAllMocks();
  vi.mocked(checkUserLimit).mockReturnValue(null);
  vi.mocked(getMission).mockResolvedValue({
    id: missionId, userId, orgId, status: "running", leaseExpiresAt: new Date(Date.now() + 30_000),
  } as NonNullable<Awaited<ReturnType<typeof getMission>>>);
  vi.mocked(getMissionCycle).mockResolvedValue({
    id: cycleId, missionId, status: "running",
  } as NonNullable<Awaited<ReturnType<typeof getMissionCycle>>>);
});

afterEach(() => vi.unstubAllEnvs());

describe("mission memory recall callback", () => {
  it("returns only matches for the token's mission and does not cache them", async () => {
    const memories = [{
      kind: "lesson" as const, text: "Check holiday shipping deadlines.",
      recordedAt: "2026-02-04T00:00:00.000Z", cycleId: "old",
    }];
    vi.mocked(searchMissionMemory).mockResolvedValue(memories);
    const response = await post();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ memories });
    expect(checkUserLimit).toHaveBeenCalledWith(userId, "missionCallback");
    expect(searchMissionMemory).toHaveBeenCalledWith(missionId, "shipping delays", "lesson");
  });

  it("rejects absent and invalid tokens, and refuses another mission", async () => {
    expect((await post(undefined, { token: null })).status).toBe(401);
    expect((await post(undefined, { token: "invalid" })).status).toBe(401);
    expect((await post(undefined, { id: "m2" })).status).toBe(403);
    const token = createMissionCallbackToken({ missionId, cycleId, userId, orgId: "other", ttlSeconds: 300 });
    expect((await post(undefined, { token })).status).toBe(403);
    expect(searchMissionMemory).not.toHaveBeenCalled();
  });

  it("rejects missing, unrelated or ended cycles", async () => {
    vi.mocked(getMissionCycle).mockResolvedValueOnce(null);
    expect((await post()).status).toBe(404);
    vi.mocked(getMissionCycle).mockImplementationOnce(async () => ({
      id: cycleId, missionId: "other", status: "running",
    } as NonNullable<Awaited<ReturnType<typeof getMissionCycle>>>));
    expect((await post()).status).toBe(403);
    vi.mocked(getMissionCycle).mockImplementationOnce(async () => ({
      id: cycleId, missionId, status: "completed",
    } as NonNullable<Awaited<ReturnType<typeof getMissionCycle>>>));
    expect((await post()).status).toBe(409);
    expect(searchMissionMemory).not.toHaveBeenCalled();
  });

  it("rejects missing missions and invalid arguments", async () => {
    vi.mocked(getMission).mockResolvedValueOnce(null);
    expect((await post()).status).toBe(404);
    for (const body of [{}, { query: "x".repeat(401) }, { query: "ok", missionId: "m2" }]) {
      expect((await post(body)).status).toBe(400);
    }
    expect(searchMissionMemory).not.toHaveBeenCalled();
  });
});
