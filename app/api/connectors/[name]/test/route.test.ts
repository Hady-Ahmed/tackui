import { beforeEach, expect, it, vi } from "vitest";
import { canManageAgents, getCurrentUser } from "@/lib/auth/context";
import { getConnectorsByNames } from "@/lib/connectors/connector-store";
import { discoverMcpTools } from "@/lib/connectors/mcp-discovery";
import { POST } from "./route";

vi.mock("@/lib/auth/context", () => ({ canManageAgents: vi.fn(), getCurrentUser: vi.fn() }));
vi.mock("@/lib/connectors/connector-store", () => ({ getConnectorsByNames: vi.fn() }));
vi.mock("@/lib/connectors/mcp-discovery", () => ({ discoverMcpTools: vi.fn() }));
vi.mock("@/lib/ratelimit/middleware", () => ({ checkUserLimit: () => null }));

const server = {
  id: "workspace-search", name: "search", orgId: "workspace",
  url: "https://search.test/mcp", token: "demo-token", tokenUndecryptable: false, createdAt: "", updatedAt: "",
};

function testServer() {
  return POST(new Request("http://localhost", { method: "POST" }), { params: Promise.resolve({ name: "search" }) });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getCurrentUser).mockResolvedValue({ id: "person", orgId: "workspace", role: "user", name: "Person", email: null });
  vi.mocked(canManageAgents).mockResolvedValue(true);
  vi.mocked(getConnectorsByNames).mockResolvedValue(new Map([[server.name, server]]));
  vi.mocked(discoverMcpTools).mockResolvedValue([{ name: "find", signature: "a".repeat(64) }]);
});

it("tests a workspace server and returns tool names only", async () => {
  const response = await testServer();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ tools: ["find"] });
  expect(getConnectorsByNames).toHaveBeenCalledWith("workspace", ["search"]);
});

it("rejects anonymous and member requests before discovery", async () => {
  vi.mocked(getCurrentUser).mockResolvedValueOnce(null);
  expect((await testServer()).status).toBe(401);
  vi.mocked(canManageAgents).mockResolvedValueOnce(false);
  expect((await testServer()).status).toBe(403);
  expect(discoverMcpTools).not.toHaveBeenCalled();
});

it("distinguishes a missing server, unreadable token, and unreachable endpoint", async () => {
  vi.mocked(getConnectorsByNames).mockResolvedValueOnce(new Map());
  expect((await testServer()).status).toBe(404);
  vi.mocked(getConnectorsByNames).mockResolvedValueOnce(new Map([[server.name, { ...server, tokenUndecryptable: true }]]));
  expect((await testServer()).status).toBe(409);
  vi.mocked(discoverMcpTools).mockRejectedValueOnce(new Error("upstream detail"));
  const response = await testServer();
  expect(response.status).toBe(502);
  expect(await response.text()).not.toContain("upstream detail");
});
