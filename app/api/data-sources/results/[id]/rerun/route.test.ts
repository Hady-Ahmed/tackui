import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentosError, agentosRequest } from "@/lib/agents/builder";
import { getCurrentUser } from "@/lib/auth/context";
import { query } from "@/lib/db/pg";
import { GET, POST } from "./route";

const { getAgent, loadSource, userLimit } = vi.hoisted(() => ({
  getAgent: vi.fn(), loadSource: vi.fn(), userLimit: vi.fn(),
}));
vi.mock("@/lib/agents/agent-store", () => ({ getAgent }));
vi.mock("@/lib/data-sources/store", () => ({ loadDataSource: loadSource }));
vi.mock("@/lib/agents/builder", () => ({
  AgentosError: class extends Error {
    constructor(readonly status: number, message: string) { super(message); }
  },
  agentosRequest: vi.fn(),
}));
vi.mock("@/lib/auth/context", () => ({ getCurrentUser: vi.fn() }));
vi.mock("@/lib/db/pg", () => ({ query: vi.fn() }));
vi.mock("@/lib/ratelimit/middleware", () => ({ checkUserLimit: userLimit }));

const id = "83f9f41c-6e2c-42c3-a728-8ec70cbcb1ca";
const source_id = "1254e71e-e344-4df4-852f-0fac9708896b";
const user = { id: "owner", orgId: "workspace", role: "user", name: "Owner", email: null };
const body = { thread: "chat", runId: "run", toolCallId: "saved" };
const original = {
  source_id,
  query: { table: { name: "orders", schema_name: "reporting" }, select: [{ column: { column: "store" } }], limit: 500 },
  chart: { kind: "bar", title: "Orders", x_index: 0, series_indices: [1] },
};
const result = {
  result_id: id, thread_id: body.thread, expires_at: "2026-12-31T12:00:00+00:00",
  source: "Reporting", columns: ["store"], row_count: 500, truncated: false,
};
const args = JSON.stringify(original);
const events = [
  { type: "TOOL_CALL_START", toolCallId: body.toolCallId, toolCallName: "save_data_source_result" },
  { type: "TOOL_CALL_ARGS", toolCallId: body.toolCallId, delta: args.slice(0, 30) },
  { type: "TOOL_CALL_ARGS", toolCallId: body.toolCallId, delta: args.slice(30) },
  { type: "TOOL_CALL_END", toolCallId: body.toolCallId },
  { type: "TOOL_CALL_RESULT", toolCallId: body.toolCallId, content: JSON.stringify(result) },
];
const source = { id: source_id, name: "Reporting", settings: { engine: "postgres" }, secret: "current-key" };
const context = { params: Promise.resolve({ id }) };
const request = (data: object = body, origin = "http://localhost") => new Request(
  `http://localhost/api/data-sources/results/${id}/rerun`,
  { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(data) },
);

function storedRun(stored: unknown[] = events) {
  vi.mocked(query).mockResolvedValue({ rows: [{ agent_id: "agent", events: stored }], rowCount: 1, command: "SELECT", oid: 0, fields: [] });
}

function readinessRequest(data = new URLSearchParams(body)) {
  return new Request(`http://localhost/api/data-sources/results/${id}/rerun?${data}`);
}

beforeEach(() => {
  vi.stubEnv("BETTER_AUTH_URL", "http://localhost");
  vi.mocked(getCurrentUser).mockResolvedValue(user);
  storedRun();
  getAgent.mockResolvedValue({ origin: "builder", dataSourceIds: [source_id] });
  loadSource.mockResolvedValue(source);
  vi.mocked(agentosRequest).mockResolvedValue(result);
});
afterEach(() => { vi.resetAllMocks(); vi.unstubAllEnvs(); });

describe("GET /api/data-sources/results/[id]/rerun", () => {
  it("confirms the matching query is saved without contacting the data source", async () => {
    const response = await GET(readinessRequest(), context);
    expect(response.status).toBe(204);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.text()).toBe("");
    expect(userLimit).toHaveBeenCalledWith(user.id, "dataSourceResultRead");
    expect(query).toHaveBeenCalledWith(expect.stringContaining("tm.user_id = $2 AND tm.org_id = $3"), [
      body.thread, user.id, user.orgId, body.runId,
    ]);
    expect(getAgent).not.toHaveBeenCalled();
    expect(loadSource).not.toHaveBeenCalled();
    expect(agentosRequest).not.toHaveBeenCalled();
  });

  it("withholds readiness until the matching tool result is in the stored conversation", async () => {
    vi.mocked(query).mockResolvedValueOnce({ rows: [], rowCount: 0, command: "SELECT", oid: 0, fields: [] });
    expect((await GET(readinessRequest(), context)).status).toBe(404);
    storedRun(events.slice(0, -1));
    expect((await GET(readinessRequest(), context)).status).toBe(404);
    storedRun([...events.slice(0, -1), { ...events[4], content: JSON.stringify({ ...result, result_id: source_id }) }]);
    expect((await GET(readinessRequest(), context)).status).toBe(404);
    storedRun();
    expect((await GET(readinessRequest(), context)).status).toBe(204);
  });

  it("rejects anonymous, invalid, and rate-limited requests before loading the query", async () => {
    vi.mocked(getCurrentUser).mockResolvedValueOnce(null);
    expect((await GET(readinessRequest(), context)).status).toBe(401);
    expect((await GET(readinessRequest(new URLSearchParams({ thread: "chat" })), context)).status).toBe(400);
    userLimit.mockReturnValueOnce(Response.json({ error: "Limit" }, { status: 429 }));
    expect((await GET(readinessRequest(), context)).status).toBe(429);
    expect(query).not.toHaveBeenCalled();
  });
});

describe("POST /api/data-sources/results/[id]/rerun", () => {
  it("reconstructs the original query and chart from the owner's saved events", async () => {
    const response = await POST(request({ ...body, expiresAt: result.expires_at }), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(result);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("tm.user_id = $2 AND tm.org_id = $3"), [
      body.thread, user.id, user.orgId, body.runId,
    ]);
    expect(loadSource).toHaveBeenCalledWith(user.orgId, source_id);
    expect(agentosRequest).toHaveBeenCalledWith("POST", `/platform/data-source-results/${id}/rerun`, {
      org_id: user.orgId, user_id: user.id, thread_id: body.thread, source, query: original.query, chart: original.chart,
      expected_expires_at: result.expires_at,
    }, { timeoutMs: 45_000 });
  });

  it("finds legacy tool results without a run ID in the same conversation", async () => {
    expect((await POST(request({ thread: body.thread, toolCallId: body.toolCallId }), context)).status).toBe(200);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("ar.events @> $4::jsonb"), [
      body.thread, user.id, user.orgId, JSON.stringify([{ type: "TOOL_CALL_RESULT", toolCallId: body.toolCallId }]),
    ]);
  });

  it("refuses cross-origin requests and ignores attempts to supply a different query", async () => {
    expect((await POST(request(body, "http://other.test"), context)).status).toBe(403);
    expect((await POST(request({ ...body, query: { limit: 500 } }), context)).status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });

  it("refuses other users' runs and mismatched result IDs before loading credentials", async () => {
    vi.mocked(query).mockResolvedValueOnce({ rows: [], rowCount: 0, command: "SELECT", oid: 0, fields: [] });
    expect((await POST(request(), context)).status).toBe(404);
    storedRun([...events.slice(0, -1), { ...events[4], content: JSON.stringify({ ...result, result_id: source_id }) }]);
    expect((await POST(request(), context)).status).toBe(404);
    expect(loadSource).not.toHaveBeenCalled();
    expect(agentosRequest).not.toHaveBeenCalled();
  });

  it("refuses detached sources and forwards a safe rate-limit response", async () => {
    getAgent.mockResolvedValueOnce({ origin: "builder", dataSourceIds: [] });
    expect((await POST(request(), context)).status).toBe(404);
    expect(loadSource).not.toHaveBeenCalled();
    vi.mocked(agentosRequest).mockRejectedValueOnce(new AgentosError(429, "Too many"));
    expect((await POST(request(), context)).status).toBe(429);
  });
});
