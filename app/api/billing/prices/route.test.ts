import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getCurrentUser: vi.fn(),
  getPlanPriceLabels: vi.fn(),
  checkUserLimit: vi.fn(),
}));
vi.mock("@/lib/auth/context", () => ({ getCurrentUser: mocks.getCurrentUser }));
vi.mock("@/lib/billing/prices", () => ({ getPlanPriceLabels: mocks.getPlanPriceLabels }));
vi.mock("@/lib/ratelimit/middleware", () => ({ checkUserLimit: mocks.checkUserLimit }));

describe("GET /api/billing/prices", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("SAAS_MODE", "true");
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fixture");
    mocks.getCurrentUser.mockReset().mockResolvedValue({ id: "u1" });
    mocks.getPlanPriceLabels.mockReset().mockResolvedValue({ pro: "$10/mo", team: null });
    mocks.checkUserLimit.mockReset().mockReturnValue(null);
  });

  afterEach(() => vi.unstubAllEnvs());

  it("returns 404 when billing is disabled", async () => {
    vi.stubEnv("SAAS_MODE", "false");
    const { GET } = await import("./route");
    expect((await GET()).status).toBe(404);
    expect(mocks.getPlanPriceLabels).not.toHaveBeenCalled();
  });

  it("requires sign-in before looking up prices", async () => {
    mocks.getCurrentUser.mockResolvedValue(null);
    const { GET } = await import("./route");
    expect((await GET()).status).toBe(401);
    expect(mocks.getPlanPriceLabels).not.toHaveBeenCalled();
  });

  it("rate limits lookups per user", async () => {
    mocks.checkUserLimit.mockReturnValue(new Response(null, { status: 429 }));
    const { GET } = await import("./route");
    expect((await GET()).status).toBe(429);
    expect(mocks.checkUserLimit).toHaveBeenCalledWith("u1", "accountRead");
    expect(mocks.getPlanPriceLabels).not.toHaveBeenCalled();
  });

  it("returns display prices, including an unavailable plan, without client caching", async () => {
    const { GET } = await import("./route");
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ pro: "$10/mo", team: null });
  });
});
