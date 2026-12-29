import { describe, it, expect, beforeEach, vi } from "vitest";

// Mock auth so tests can vary the caller; rate limiter always allows.
const mockGetCurrentUser = vi.fn();
vi.mock("@/lib/auth/context", () => ({
  getCurrentUser: (...a: unknown[]) => mockGetCurrentUser(...a),
}));

vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));

// Mock the AgentOS model fetch; keep the real AgentosError class so the
// route's instanceof branch is exercised.
const mockFetchAgentosModels = vi.fn();
vi.mock("@/lib/agents/builder", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/agents/builder")>();
  return {
    ...actual,
    fetchAgentosModels: (...a: unknown[]) => mockFetchAgentosModels(...a),
  };
});

const directChatConfig = vi.hoisted(() => ({ openRouterKey: "" }));
vi.mock("@/lib/config/agentos", () => ({
  DIRECT_CHAT_ENABLED: true,
  get DIRECT_CHAT_OPENROUTER_API_KEY() { return directChatConfig.openRouterKey; },
}));

import { GET } from "./route";
import { AgentosError } from "@/lib/agents/builder";

function memberUser() {
  return { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" };
}

beforeEach(() => {
  vi.clearAllMocks();
  directChatConfig.openRouterKey = "";
  mockGetCurrentUser.mockImplementation(async () => memberUser());
});

describe("GET /api/models", () => {
  it("returns 401 when not signed in", async () => {
    mockGetCurrentUser.mockImplementation(async () => null);
    const res = await GET();
    expect(res.status).toBe(401);
    expect(mockFetchAgentosModels).not.toHaveBeenCalled();
  });

  it("maps the AgentOS catalog to the client shape (platformTier + requiresKey)", async () => {
    mockFetchAgentosModels.mockResolvedValue([
      { provider: "openai", id: "gpt-4o-mini", platform_tier: true, requires_key: true },
      { provider: "ollama", id: "llama3", platform_tier: false, requires_key: false },
    ]);
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.models).toEqual([
      { provider: "openai", id: "gpt-4o-mini", platformTier: true, requiresKey: true },
      { provider: "ollama", id: "llama3", platformTier: false, requiresKey: false },
    ]);
  });

  it("reports free chat availability without adding a builder model or returning its credential", async () => {
    mockFetchAgentosModels.mockResolvedValue([]);
    expect(await (await GET()).json()).toEqual({ models: [], directChatFreeAvailable: false });
    directChatConfig.openRouterKey = "operator-key";
    expect(await (await GET()).json()).toEqual({ models: [], directChatFreeAvailable: true });
  });

  it("passes dep_key/name through for platforms that declare them (door support)", async () => {
    mockFetchAgentosModels.mockResolvedValue([
      {
        provider: "openai-responses",
        id: "gpt-4o-mini",
        platform_tier: false,
        requires_key: true,
        dep_key: "openai_api_key",
        name: "OpenAIResponses",
      },
    ]);
    const res = await GET();
    const body = await res.json();
    expect(body.models).toEqual([
      {
        provider: "openai-responses",
        id: "gpt-4o-mini",
        platformTier: false,
        requiresKey: true,
        depKey: "openai_api_key",
        name: "OpenAIResponses",
      },
    ]);
  });

  it("passes through AgentOS service errors with their status", async () => {
    mockFetchAgentosModels.mockRejectedValue(
      new AgentosError(503, "agentos down"),
    );
    const res = await GET();
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toBe("agentos down");
  });

  it("returns 502 for unexpected errors", async () => {
    mockFetchAgentosModels.mockRejectedValue(new Error("boom"));
    const res = await GET();
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error).toContain("unavailable");
  });
});
