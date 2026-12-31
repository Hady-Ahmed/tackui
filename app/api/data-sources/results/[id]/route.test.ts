import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentosError, agentosRequest } from "@/lib/agents/builder";
import { getCurrentUser } from "@/lib/auth/context";
import { query } from "@/lib/db/pg";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { GET } from "./route";

vi.mock("@/lib/agents/builder", () => ({
  AgentosError: class extends Error {
    constructor(readonly status: number, message: string) { super(message); }
  },
  agentosRequest: vi.fn(),
}));
vi.mock("@/lib/auth/context", () => ({ getCurrentUser: vi.fn() }));
vi.mock("@/lib/db/pg", () => ({ query: vi.fn() }));
vi.mock("@/lib/ratelimit/middleware", () => ({ checkUserLimit: vi.fn() }));

const id = "83f9f41c-6e2c-42c3-a728-8ec70cbcb1ca";
const context = { params: Promise.resolve({ id }) };
const user = { id: "owner", orgId: "workspace", role: "user", name: "Owner", email: null };
const request = (suffix = "") => new Request(`http://localhost/api/data-sources/results/${id}?thread=chat${suffix}`);
const payload = { source: "Reporting", columns: ["well"], rows: [{ well: "=12+4" }], row_count: 1, truncated: false };
const expired = { status: "expired", queried_at: "2026-12-29T12:00:00+00:00", expires_at: "2026-12-30T12:00:00+00:00" };

beforeEach(() => {
  vi.mocked(getCurrentUser).mockResolvedValue(user);
  vi.mocked(query).mockResolvedValue({ rows: [], rowCount: 0, command: "SELECT", oid: 0, fields: [] });
  vi.mocked(checkUserLimit).mockReturnValue(null);
  vi.mocked(agentosRequest).mockResolvedValue(payload);
});
afterEach(() => vi.resetAllMocks());

describe("GET /api/data-sources/results/[id]", () => {
  it("reads a page and chart using the authenticated actor, even if another owner is in the URL", async () => {
    const response = await GET(request("&page=2&chart=1&user_id=other&org_id=other"), context);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual(payload);
    expect(agentosRequest).toHaveBeenCalledWith("POST", `/platform/data-source-results/${id}`, {
      org_id: user.orgId, user_id: user.id, thread_id: "chat", page: 2, include_chart: true, export: false,
    });
  });

  it("downloads all 500 stored rows with table labels and formula-like text escaped", async () => {
    vi.mocked(agentosRequest).mockResolvedValue({
      ...payload,
      columns: ["c0_order_number", "c1_amount", "c2_order_note"],
      rows: Array.from({ length: 500 }, (_, index) => ({
        c0_order_number: index + 1, c1_amount: (index + 1) * 2, c2_order_note: "=12+4",
      })),
      row_count: 500,
    });
    const response = await GET(request("&download=1"), context);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="query-results.csv"');
    expect((await response.text()).trimEnd().split("\r\n")).toEqual([
      "order number,amount,order note",
      ...Array.from({ length: 500 }, (_, index) => `${index + 1},${(index + 1) * 2},'=12+4`),
    ]);
    expect(checkUserLimit).toHaveBeenCalledWith(user.id, "dataSourceResultExport");
  });

  it("refuses invalid requests and limits reads before calling AgentOS", async () => {
    expect((await GET(request("&page=11"), context)).status).toBe(400);
    vi.mocked(checkUserLimit).mockReturnValue(Response.json({ error: "Limit" }, { status: 429 }) as ReturnType<typeof checkUserLimit>);
    expect((await GET(request(), context)).status).toBe(429);
    expect(agentosRequest).not.toHaveBeenCalled();
  });

  it("refuses anonymous requests and deleted conversations before accessing the result", async () => {
    vi.mocked(getCurrentUser).mockResolvedValueOnce(null);
    expect((await GET(request(), context)).status).toBe(401);
    vi.mocked(query).mockResolvedValue({ rows: [{}], rowCount: 1, command: "SELECT", oid: 0, fields: [] });
    expect((await GET(request(), context)).status).toBe(404);
    expect(agentosRequest).not.toHaveBeenCalled();
  });

  it("returns not found when the result and its timestamps are unavailable", async () => {
    vi.mocked(agentosRequest).mockRejectedValue(new AgentosError(404, "Not found"));
    expect((await GET(request(), context)).status).toBe(404);
  });

  it("returns only the expired timestamps for an existing conversation owned by the caller", async () => {
    vi.mocked(agentosRequest).mockResolvedValue({ ...payload, ...expired });
    vi.mocked(query).mockResolvedValueOnce({ rows: [], rowCount: 0, command: "SELECT", oid: 0, fields: [] })
      .mockResolvedValueOnce({ rows: [{}], rowCount: 1, command: "SELECT", oid: 0, fields: [] });
    const response = await GET(request("&chart=1"), context);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual(expired);
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining("FROM thread_metadata"), ["chat", user.orgId, user.id]);
  });

  it("withholds historical timestamps when the conversation is missing or belongs to another user", async () => {
    vi.mocked(agentosRequest).mockResolvedValue(expired);
    const response = await GET(request(), context);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "This query result is unavailable or has expired." });
  });

  it("keeps exports on the version the browser was showing", async () => {
    const version = "2026-12-31T12:00:00+00:00";
    vi.mocked(agentosRequest).mockRejectedValue(new AgentosError(409, "Refreshed"));
    const response = await GET(request(`&download=1&expiresAt=${encodeURIComponent(version)}`), context);
    expect(response.status).toBe(409);
    expect(agentosRequest).toHaveBeenCalledWith("POST", `/platform/data-source-results/${id}`, {
      org_id: user.orgId, user_id: user.id, thread_id: "chat", page: 1, include_chart: false, export: true,
      expected_expires_at: version,
    });
  });
});
