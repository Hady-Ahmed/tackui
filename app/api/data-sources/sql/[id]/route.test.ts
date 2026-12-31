import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentosError, agentosResponse } from "@/lib/agents/builder";
import { getCurrentUser } from "@/lib/auth/context";
import { query } from "@/lib/db/pg";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { GET } from "./route";

vi.mock("@/lib/agents/builder", () => ({
  AgentosError: class extends Error {
    constructor(readonly status: number, message: string) { super(message); }
  },
  agentosResponse: vi.fn(),
}));
vi.mock("@/lib/auth/context", () => ({ getCurrentUser: vi.fn() }));
vi.mock("@/lib/db/pg", () => ({ query: vi.fn() }));
vi.mock("@/lib/ratelimit/middleware", () => ({ checkUserLimit: vi.fn() }));

const id = "83f9f41c-6e2c-42c3-a728-8ec70cbcb1ca";
const context = { params: Promise.resolve({ id }) };
const user = { id: "owner", orgId: "workspace", role: "user", name: "Owner", email: null };
const request = (search = "?thread=chat") => new Request(`http://localhost/api/data-sources/sql/${id}${search}`);

beforeEach(() => {
  vi.mocked(getCurrentUser).mockResolvedValue(user);
  vi.mocked(query).mockResolvedValue({ rows: [], rowCount: 0, command: "SELECT", oid: 0, fields: [] });
  vi.mocked(checkUserLimit).mockReturnValue(null);
});
afterEach(() => vi.resetAllMocks());

describe("GET /api/data-sources/sql/[id]", () => {
  it("streams the exact stored statement in a private attachment using the authenticated scope", async () => {
    const sql = `SELECT '${"é".repeat(9_000)}' LIMIT 500;`;
    vi.mocked(agentosResponse).mockResolvedValue(new Response(sql));
    const response = await GET(request("?thread=chat&user_id=other&org_id=other"), context);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="query.sql"');
    expect(await response.text()).toBe(sql);
    expect(agentosResponse).toHaveBeenCalledExactlyOnceWith("POST", `/platform/data-source-sql/${id}`, {
      org_id: user.orgId, user_id: user.id, thread_id: "chat",
    });
    expect(checkUserLimit).toHaveBeenCalledWith(user.id, "dataSourceResultExport");
  });

  it("rejects malformed, anonymous, rate-limited, and deleted-chat downloads before accessing storage", async () => {
    expect((await GET(request(""), context)).status).toBe(400);
    expect((await GET(request(), { params: Promise.resolve({ id: "invalid" }) })).status).toBe(400);
    vi.mocked(getCurrentUser).mockResolvedValueOnce(null);
    expect((await GET(request(), context)).status).toBe(401);
    vi.mocked(checkUserLimit).mockReturnValueOnce(Response.json({}, { status: 429 }) as ReturnType<typeof checkUserLimit>);
    expect((await GET(request(), context)).status).toBe(429);
    vi.mocked(query).mockResolvedValueOnce({ rows: [{}], rowCount: 1, command: "SELECT", oid: 0, fields: [] });
    expect((await GET(request(), context)).status).toBe(404);
    expect(agentosResponse).not.toHaveBeenCalled();
  });

  it("reports expired or inaccessible SQL as unavailable and treats an empty upstream response as a failure", async () => {
    vi.mocked(agentosResponse).mockRejectedValueOnce(new AgentosError(404, "Not found"));
    const missing = await GET(request(), context);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "This SQL download is unavailable or has expired." });
    vi.mocked(agentosResponse).mockResolvedValueOnce(new Response(null));
    expect((await GET(request(), context)).status).toBe(502);
  });
});
