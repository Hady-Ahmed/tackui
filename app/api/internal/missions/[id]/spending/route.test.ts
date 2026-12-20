import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { reserveMissionSpending } from "@/lib/missions/spending";
import { createMissionCallbackToken } from "@/lib/missions/token";
import { POST } from "./route";

vi.mock("@/lib/ratelimit/middleware", () => ({ checkUserLimit: vi.fn() }));
vi.mock("@/lib/missions/spending", () => ({ reserveMissionSpending: vi.fn() }));

const claims = { missionId: "m1", cycleId: "c1", userId: "u1", orgId: "o1" };
const operation = { operationId: randomUUID(), runId: "r1", kind: "tool", name: "mcp_paid" };

function post(body: unknown = operation, token?: string | null, id = "m1") {
  const auth = token === undefined ? createMissionCallbackToken({ ...claims, ttlSeconds: 60 }) : token;
  return POST(new Request("http://localhost/api/internal/missions/m1/spending", {
    method: "POST",
    headers: auth ? { Authorization: `Bearer ${auth}` } : {},
    body: JSON.stringify(body),
  }), { params: Promise.resolve({ id }) });
}

beforeEach(() => {
  vi.stubEnv("MISSION_CALLBACK_SECRET", "spending-test-secret-long-enough-for-missions");
  vi.clearAllMocks();
  vi.mocked(checkUserLimit).mockReturnValue(null);
});

afterEach(() => vi.unstubAllEnvs());

describe("mission spending reservation", () => {
  it("uses the token scope and the stored reservation amount", async () => {
    vi.mocked(reserveMissionSpending).mockResolvedValueOnce({ status: "authorized", amount: 72 });
    const response = await post();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ authorized: true, amount: 72 });
    expect(reserveMissionSpending).toHaveBeenCalledWith(expect.objectContaining(claims), operation);
    expect(checkUserLimit).toHaveBeenCalledWith("u1", "missionCallback");
  });

  it("refuses missing or forged tokens, cross-mission access and caller-supplied amounts", async () => {
    expect((await post(undefined, null)).status).toBe(401);
    expect((await post(undefined, "forged")).status).toBe(401);
    expect((await post(undefined, undefined, "m2")).status).toBe(403);
    expect((await post({ ...operation, amount: 0 })).status).toBe(400);
    expect(reserveMissionSpending).not.toHaveBeenCalled();
  });

  it("surfaces a budget refusal and refuses inactive runs", async () => {
    vi.mocked(reserveMissionSpending).mockResolvedValueOnce({ status: "limit" });
    const refused = await post();
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ code: "MISSION_SPENDING_LIMIT" });
    vi.mocked(reserveMissionSpending).mockResolvedValueOnce({ status: "inactive" });
    expect((await post()).status).toBe(409);
  });
});
