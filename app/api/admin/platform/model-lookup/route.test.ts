import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ user: vi.fn(), limit: vi.fn(), lookup: vi.fn() }));
vi.mock("@/lib/auth/context", () => ({ getCurrentUser: mocks.user }));
vi.mock("@/lib/ratelimit/middleware", () => ({ checkUserLimit: mocks.limit }));
vi.mock("@/lib/agents/builder", async (load) => ({
  ...await load<typeof import("@/lib/agents/builder")>(),
  lookupPlatformModels: mocks.lookup,
}));

import { AgentosError } from "@/lib/agents/builder";
import { GET } from "./route";

function get(provider: string) {
  const url = new URL("http://localhost/api/admin/platform/model-lookup");
  url.searchParams.set("provider", provider);
  return GET(new Request(url) as NextRequest);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.user.mockResolvedValue({ id: "operator", role: "admin" });
});

describe("GET /api/admin/platform/model-lookup", () => {
  it("lists models for a valid provider using the admin rate limit", async () => {
    const models = [{ id: "provider-model", name: "Provider Model" }];
    mocks.lookup.mockResolvedValue({ models });
    const result = await get("openai-chat");
    expect(result.status).toBe(200);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect(await result.json()).toEqual({ models });
    expect(mocks.lookup).toHaveBeenCalledWith("openai-chat");
    expect(mocks.limit).toHaveBeenCalledWith("operator", "adminMutate");
  });

  it("rejects unauthenticated, non-admin and rate-limited callers before lookup", async () => {
    mocks.user.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "owner", role: "owner" });
    expect((await get("openai-chat")).status).toBe(401);
    expect((await get("openai-chat")).status).toBe(403);
    mocks.limit.mockReturnValueOnce(new Response(null, { status: 429 }));
    expect((await get("openai-chat")).status).toBe(429);
    expect(mocks.lookup).not.toHaveBeenCalled();
  });

  it("rejects paths and reports unavailable providers", async () => {
    expect((await get("https://example.test/models")).status).toBe(400);
    expect((await get("../tools")).status).toBe(400);
    expect(mocks.lookup).not.toHaveBeenCalled();
    mocks.lookup.mockRejectedValue(new AgentosError(404, "Unavailable", "Live lookup is unavailable."));
    const result = await get("azure-openai-chat");
    expect(result.status).toBe(404);
    expect(await result.json()).toEqual({ error: "Live lookup is unavailable." });
  });
});
