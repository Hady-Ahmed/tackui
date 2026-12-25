import { describe, it, expect, beforeEach, vi } from "vitest";

const mockGetCurrentUser = vi.fn();
vi.mock("@/lib/auth/context", () => ({
  getCurrentUser: (...a: unknown[]) => mockGetCurrentUser(...a),
}));

vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));

const mockTestPlatformModel = vi.fn();
vi.mock("@/lib/agents/builder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agents/builder")>();
  return {
    ...actual,
    testPlatformModel: (...a: unknown[]) => mockTestPlatformModel(...a),
  };
});

import { POST } from "./route";
import { AgentosError } from "@/lib/agents/builder";
import type { NextRequest } from "next/server";

function user(id: string, role = "user") {
  return { id, email: null, name: id, role, orgId: `org-${id}` };
}

function post(body: unknown) {
  return POST(
    new Request("http://localhost:3000/api/admin/platform/test-model", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }) as NextRequest,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetCurrentUser.mockImplementation(async () => user("admin-user", "admin"));
  mockTestPlatformModel.mockResolvedValue({ ok: true, reply: "Hi there!" });
});

describe("POST /api/admin/platform/test-model", () => {
  it("proxies the entry and returns only the pass status from a legacy AgentOS reply", async () => {
    const res = await post({ entry: "openai:gpt-4o-mini" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mockTestPlatformModel).toHaveBeenCalledWith("openai:gpt-4o-mini");
  });

  it("rejects a missing entry (400)", async () => {
    const res = await post({});
    expect(res.status).toBe(400);
    expect(mockTestPlatformModel).not.toHaveBeenCalled();
  });

  it("maps an AgentOS error to the clean message + the upstream detail (the platform key reason rides in detail)", async () => {
    mockTestPlatformModel.mockRejectedValue(
      new AgentosError(
        502,
        "The agent builder is unavailable right now — please try again shortly.",
        "test failed: provider 'openai' rejected the request (401)",
      ),
    );
    const res = await post({ entry: "openai:gpt-4o-mini" });
    expect(res.status).toBe(502);
    const data = await res.json();
    expect(data.error).toBe("The agent builder is unavailable right now — please try again shortly.");
    expect(data.detail).toContain("401");
  });

  it("returns 401 without a user and 403 for a non-platform-admin", async () => {
    mockGetCurrentUser.mockImplementation(async () => null);
    expect((await post({ entry: "openai:gpt-4o-mini" })).status).toBe(401);
    mockGetCurrentUser.mockImplementation(async () => user("org-admin", "owner"));
    expect((await post({ entry: "openai:gpt-4o-mini" })).status).toBe(403);
    expect(mockTestPlatformModel).not.toHaveBeenCalled();
  });

  it("enforces the adminMutate rate limit", async () => {
    const { checkUserLimit } = await import("@/lib/ratelimit/middleware");
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      new Response("Rate limited", { status: 429 }) as never,
    );
    const res = await post({ entry: "openai:gpt-4o-mini" });
    expect(res.status).toBe(429);
    // The admin routes must draw from their own bucket — sharing the
    // member-facing agentMutate budget 429'd legitimate admin iteration
    // (fix-and-resave validation loops + per-row model tests).
    expect(vi.mocked(checkUserLimit)).toHaveBeenCalledWith(
      "admin-user",
      "adminMutate",
    );
  });
});
