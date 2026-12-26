import { beforeEach, describe, expect, it, vi } from "vitest";
import { planSatisfies } from "@/lib/billing/plans";
import { GET } from "./route";

const mocks = vi.hoisted(() => ({
  user: vi.fn(),
  canManage: vi.fn(),
  checkLimit: vi.fn(),
  models: vi.fn(),
  tools: vi.fn(),
  catalog: vi.fn(),
  enforcement: vi.fn(),
  logError: vi.fn(),
}));

vi.mock("@/lib/auth/context", () => ({
  getCurrentUser: mocks.user,
  canManageAgents: mocks.canManage,
}));
vi.mock("@/lib/config/agentos", () => ({ AGENTOS_ENABLED: true, AGENTOS_MISCONFIGURED: false }));
vi.mock("@/lib/agents/builder", () => ({
  AgentosError: class extends Error {},
  fetchAgentosModels: mocks.models,
  fetchBuilderTools: mocks.tools,
}));
vi.mock("@/lib/catalog/template-store", () => ({ listCatalogSurface: mocks.catalog }));
vi.mock("@/lib/plans/enforcement", () => ({
  getEnforcementLimits: mocks.enforcement,
  planSatisfies,
}));
vi.mock("@/lib/ratelimit/middleware", () => ({ checkUserLimit: mocks.checkLimit }));
vi.mock("@/lib/log/error", () => ({ logError: mocks.logError }));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.user.mockResolvedValue({ id: "user-1", orgId: "org-1" });
  mocks.canManage.mockResolvedValue(true);
  mocks.checkLimit.mockReturnValue(null);
  mocks.models.mockResolvedValue([{ id: "model-1" }]);
  mocks.tools.mockResolvedValue([]);
  mocks.catalog.mockResolvedValue([]);
  mocks.enforcement.mockResolvedValue({ plan: "free" });
});

describe("GET /api/agents/onboarding", () => {
  it("requires a session and applies the agent read limit before checking availability", async () => {
    mocks.user.mockResolvedValueOnce(null);
    expect((await GET()).status).toBe(401);
    expect(mocks.checkLimit).not.toHaveBeenCalled();

    mocks.checkLimit.mockReturnValueOnce(new Response(null, { status: 429 }));
    expect((await GET()).status).toBe(429);
    expect(mocks.checkLimit).toHaveBeenCalledWith("user-1", "agentRead");
    expect(mocks.models).not.toHaveBeenCalled();
  });

  it("offers starter setup and connecting an endpoint when the catalog is empty", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({
      canBrowseCatalog: false,
      canBuild: true,
      canConnect: true,
    });
  });

  it("only offers catalog setup for a listing available on the workspace plan", async () => {
    mocks.models.mockResolvedValue([]);
    mocks.catalog.mockResolvedValue([
      { origin: "builder" },
      { origin: "platform", requiredPlan: "pro" },
    ]);

    expect(await (await GET()).json()).toEqual({
      canBrowseCatalog: false,
      canBuild: false,
      canConnect: true,
    });
    mocks.enforcement.mockResolvedValue({ plan: "pro" });
    expect(await (await GET()).json()).toMatchObject({ canBrowseCatalog: true });
  });

  it("offers builder listings when the builder is available", async () => {
    mocks.catalog.mockResolvedValue([{ origin: "builder" }]);
    expect(await (await GET()).json()).toMatchObject({ canBrowseCatalog: true });
  });

  it("allows a member to build without advertising admin-only paths", async () => {
    mocks.canManage.mockResolvedValue(false);
    expect(await (await GET()).json()).toEqual({
      canBrowseCatalog: false,
      canBuild: true,
      canConnect: false,
    });
    expect(mocks.catalog).not.toHaveBeenCalled();
  });

  it("keeps the connection option when the builder service is unavailable", async () => {
    mocks.tools.mockRejectedValue(new Error("connection lost"));
    expect(await (await GET()).json()).toEqual({
      canBrowseCatalog: false,
      canBuild: false,
      canConnect: true,
    });
  });

  it("returns a retryable error when workspace catalog availability cannot be checked", async () => {
    mocks.catalog.mockRejectedValue(new Error("storage offline"));
    const response = await GET();
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "Couldn’t load agent setup options." });
  });
});
