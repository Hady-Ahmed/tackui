import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";
import { GET } from "./route";
import { DIRECT_CHAT_ID } from "@/lib/agents/direct-chat";
import { PostgresAgentRunner } from "@/lib/agents/pg-runner";
import { runner } from "@/lib/agents/runner-instance";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";

vi.mock("@/lib/agents/runner-instance", () => ({ runner: { awaitRefreshed: vi.fn(), listThreads: vi.fn() } }));
vi.mock("@/lib/auth/context", () => ({ getCurrentUser: vi.fn() }));
vi.mock("@/lib/ratelimit/middleware", () => ({ checkUserLimit: vi.fn() }));

const user = { id: "u1", orgId: "o1", name: "Reader", email: null, role: "member" };

function request(params: Record<string, string> = { agentId: "writer" }) {
  return new Request(`http://localhost/api/threads?${new URLSearchParams(params)}`);
}

async function insertThread(
  id: string, updatedAt: string, { userId = user.id, orgId = user.orgId, agentId = "writer" } = {},
) {
  await query(
    `INSERT INTO thread_metadata (thread_id, agent_id, title, user_id, org_id) VALUES ($1, $2, $3, $4, $5)`,
    [id, agentId, `Title ${id}`, userId, orgId],
  );
  await query(
    `INSERT INTO agent_runs (thread_id, run_id, events, input, version, created_at) VALUES ($1, $2, '[]', '{}', 1, $3)`,
    [id, `run-${id}`, updatedAt],
  );
}

function useRealRunner() {
  const real = new PostgresAgentRunner();
  vi.mocked(runner.awaitRefreshed).mockImplementation(() => real.awaitRefreshed());
  vi.mocked(runner.listThreads).mockImplementation(() => real.listThreads());
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.mocked(getCurrentUser).mockResolvedValue(user);
  vi.mocked(checkUserLimit).mockReturnValue(null);
  await runMigrations();
  await query("DELETE FROM agent_runs");
  await query("DELETE FROM thread_metadata");
});

describe("GET /api/threads", () => {
  it("returns the newest 25 for the caller and agent, then pages across tied timestamps", async () => {
    for (let i = 0; i < 27; i++) {
      await insertThread(`t${String(i).padStart(2, "0")}`, "2026-10-01T00:00:00.000Z");
    }
    await insertThread("newer", "2026-10-02T00:00:00.000Z");
    await insertThread("foreign-user", "2026-10-03T00:00:00.000Z", { userId: "u2" });
    await insertThread("foreign-org", "2026-10-03T00:00:00.000Z", { orgId: "o2" });
    await insertThread("different-agent", "2026-10-03T00:00:00.000Z", { agentId: "reader" });
    useRealRunner();

    const first = await GET(request());
    expect(first.status).toBe(200);
    const { threads, nextCursor } = await first.json();
    expect(threads).toHaveLength(25);
    expect(threads.slice(0, 2)).toEqual([{ id: "newer", name: "Title newer" }, { id: "t26", name: "Title t26" }]);
    expect(threads.at(-1)).toEqual({ id: "t03", name: "Title t03" });

    const next = await GET(request({ agentId: "writer", cursor: nextCursor }));
    expect(await next.json()).toEqual({
      threads: ["t02", "t01", "t00"].map((id) => ({ id, name: `Title ${id}` })),
      nextCursor: null,
    });
    expect(checkUserLimit).toHaveBeenCalledWith(user.id, "threadRead");
  });

  it("returns an empty successful page for an agent without visible history", async () => {
    useRealRunner();
    const response = await GET(request({ agentId: "missing" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ threads: [], nextCursor: null });
  });

  it("looks up an exact conversation only within the caller, workspace and requested agent", async () => {
    const stamp = "2026-10-01T00:00:00.000Z";
    await insertThread("target", stamp);
    await insertThread("other", stamp);
    await insertThread("foreign-user", stamp, { userId: "u2" });
    await insertThread("foreign-org", stamp, { orgId: "o2" });
    await insertThread("different-agent", stamp, { agentId: "reader" });
    useRealRunner();

    expect(await (await GET(request({ agentId: "writer", threadId: "target" }))).json()).toEqual({
      threads: [{ id: "target", name: "Title target" }],
      nextCursor: null,
    });
    for (const threadId of ["foreign-user", "foreign-org", "different-agent", "missing"]) {
      expect(await (await GET(request({ agentId: "writer", threadId }))).json()).toEqual({
        threads: [],
        nextCursor: null,
      });
    }
  });

  it("lists and opens only the caller's direct conversations across workspaces", async () => {
    const stamp = "2026-10-01T00:00:00.000Z";
    await insertThread("direct-here", stamp, { agentId: DIRECT_CHAT_ID });
    await insertThread("direct-away", stamp, { agentId: DIRECT_CHAT_ID, orgId: "o2" });
    await insertThread("foreign-account", stamp, { agentId: DIRECT_CHAT_ID, userId: "u2" });
    await insertThread("ownerless", stamp, { agentId: DIRECT_CHAT_ID, userId: "" });
    await insertThread("agent-here", stamp);
    useRealRunner();

    const direct = { agentId: DIRECT_CHAT_ID };
    expect(await (await GET(request(direct))).json()).toEqual({
      threads: [
        { id: "direct-here", name: "Title direct-here" },
        { id: "direct-away", name: "Title direct-away" },
      ],
      nextCursor: null,
    });
    expect(await (await GET(request({ ...direct, threadId: "direct-away" }))).json()).toEqual({
      threads: [{ id: "direct-away", name: "Title direct-away" }],
      nextCursor: null,
    });
    for (const threadId of ["foreign-account", "ownerless", "agent-here"]) {
      expect(await (await GET(request({ ...direct, threadId }))).json()).toEqual({ threads: [], nextCursor: null });
    }
  });

  it.each(["", "agentId=writer&limit=101", "agentId=writer&cursor=%5B%5D"])(
    "rejects invalid parameters (%s) before reading the runner", async (search) => {
      const response = await GET(new Request(`http://localhost/api/threads?${search}`));
      expect(response.status).toBe(400);
      expect(runner.listThreads).not.toHaveBeenCalled();
    },
  );

  it("requires a user and respects the per-user limit", async () => {
    vi.mocked(getCurrentUser).mockResolvedValueOnce(null);
    expect((await GET(request())).status).toBe(401);
    vi.mocked(checkUserLimit).mockReturnValueOnce(NextResponse.json({}, { status: 429 }));
    expect((await GET(request())).status).toBe(429);
    expect(runner.listThreads).not.toHaveBeenCalled();
  });
});
