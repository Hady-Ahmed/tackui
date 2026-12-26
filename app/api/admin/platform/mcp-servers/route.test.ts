import { beforeEach, describe, expect, it, vi } from "vitest";
import { runMigrations } from "@/lib/db/migrate";
import { listApprovedMcpServers, removeApprovedMcpServer } from "@/lib/connectors/approved-mcp";
import { getCurrentUser } from "@/lib/auth/context";
import { assertSafeUrl, UnsafeUrlError } from "@/lib/net/safe-fetch";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { GET, POST, PATCH, DELETE } from "./route";

vi.mock("@/lib/auth/context", () => ({ getCurrentUser: vi.fn() }));
vi.mock("@/lib/ratelimit/middleware", () => ({ checkUserLimit: vi.fn() }));
vi.mock("@/lib/net/safe-fetch", () => ({
  assertSafeUrl: vi.fn(),
  UnsafeUrlError: class UnsafeUrlError extends Error {},
}));

const admin = { id: "admin", orgId: "org", role: "admin", name: "Admin", email: "admin@test.local" };
const fields = { name: "Document search", url: "https://Search.test:443/mcp", instructions: "Add a workspace token." };

function body(method: string, data: unknown) {
  return new Request("http://localhost/api/admin/platform/mcp-servers", {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  });
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.mocked(getCurrentUser).mockResolvedValue(admin);
  await runMigrations();
  for (const { id } of await listApprovedMcpServers()) await removeApprovedMcpServer(id);
});

describe("platform MCP approvals", () => {
  it("lists, approves, edits, and removes an endpoint", async () => {
    expect(await (await GET()).json()).toEqual({ approvedServers: [] });
    const created = await POST(body("POST", fields));
    expect(created.status).toBe(201);
    const entry = await created.json();
    expect(entry).toMatchObject({ ...fields, url: "https://search.test/mcp" });
    expect(assertSafeUrl).toHaveBeenCalledWith(entry.url);
    expect((await POST(body("POST", fields))).status).toBe(409);

    const updated = await PATCH(body("PATCH", { ...entry, name: "Docs", url: "https://different.test/mcp" }));
    expect(await updated.json()).toMatchObject({ name: "Docs", url: entry.url });
    expect(await (await GET()).json()).toMatchObject({ approvedServers: [{ name: "Docs" }] });
    expect((await DELETE(body("DELETE", { id: entry.id }))).status).toBe(200);
    expect((await DELETE(body("DELETE", { id: entry.id }))).status).toBe(404);
    expect((await PATCH(body("PATCH", entry))).status).toBe(404);
    const restored = await POST(body("POST", { ...fields, authMode: "bearer" }));
    expect(restored.status).toBe(201);
    expect(await restored.json()).toMatchObject({ id: entry.id, authMode: "bearer" });
  });

  it("requires a platform admin for each operation and applies the mutation rate limit", async () => {
    vi.mocked(getCurrentUser).mockResolvedValueOnce(null);
    expect((await GET()).status).toBe(401);
    vi.mocked(getCurrentUser).mockResolvedValue({ ...admin, role: "user" });
    expect((await GET()).status).toBe(403);
    expect((await POST(body("POST", fields))).status).toBe(403);
    expect((await PATCH(body("PATCH", fields))).status).toBe(403);
    expect((await DELETE(body("DELETE", fields))).status).toBe(403);
    expect(assertSafeUrl).not.toHaveBeenCalled();
    vi.mocked(getCurrentUser).mockResolvedValue(admin);
    vi.mocked(checkUserLimit).mockReturnValue(Response.json({}, { status: 429 }) as ReturnType<typeof checkUserLimit>);
    expect((await POST(body("POST", fields))).status).toBe(429);
  });

  it("rejects invalid, credential-bearing, and unsafe URLs without storing anything", async () => {
    for (const url of ["unparseable", "https://user:secret@search.test/mcp", "https://search.test/mcp?secret=value"]) {
      expect((await POST(body("POST", { ...fields, url }))).status).toBe(400);
    }
    expect((await PATCH(body("PATCH", fields))).status).toBe(400);
    expect((await DELETE(body("DELETE", fields))).status).toBe(400);
    expect(assertSafeUrl).not.toHaveBeenCalled();
    vi.mocked(assertSafeUrl).mockRejectedValue(new UnsafeUrlError("unsafe address"));
    expect((await POST(body("POST", fields))).status).toBe(400);
    expect(await listApprovedMcpServers()).toEqual([]);
  });
});
