import { beforeEach, expect, it, vi } from "vitest";
import { getCurrentUser } from "@/lib/auth/context";
import { agentosRequest } from "@/lib/agents/builder";
import { listConnectors } from "@/lib/connectors/connector-store";
import { GET } from "./route";

vi.mock("@/lib/auth/context", () => ({ getCurrentUser: vi.fn() }));
vi.mock("@/lib/ratelimit/middleware", () => ({ checkUserLimit: vi.fn(() => null) }));
vi.mock("@/lib/agents/builder", () => ({ agentosRequest: vi.fn() }));
vi.mock("@/lib/connectors/connector-store", () => ({ listConnectors: vi.fn() }));

const owner = { id: "user", orgId: "org", name: "Owner", email: null, role: "user" };
const connector = {
  id: "connector", orgId: owner.orgId, name: "Orders", token: "fixture-token", url: "https://connector.test",
  tokenUndecryptable: false, createdAt: "", updatedAt: "",
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("MISSION_CALLBACK_SECRET", "disposable-mission-callback-secret-0000000000");
  vi.mocked(getCurrentUser).mockResolvedValue(owner);
  vi.mocked(listConnectors).mockResolvedValue([connector]);
});

it("requires a workspace session before discovering connector tools", async () => {
  vi.mocked(getCurrentUser).mockResolvedValueOnce(null);
  expect((await GET()).status).toBe(401);
  expect(listConnectors).not.toHaveBeenCalled();
  expect(agentosRequest).not.toHaveBeenCalled();
});

it("lists only the current workspace's connector functions and keeps credentials server-side", async () => {
  vi.mocked(agentosRequest).mockResolvedValueOnce({ tools: [{ name: "read_order", description: "Look up an order" }] });
  const response = await GET();
  expect(response.status).toBe(200);
  expect(listConnectors).toHaveBeenCalledWith(owner.orgId);
  expect(agentosRequest).toHaveBeenCalledWith("POST", "/platform/connectors/connector/tools", { token: connector.token });
  expect(await response.json()).toEqual({ connectors: [{
    id: connector.id, name: connector.name, tools: [{ name: "read_order", description: "Look up an order" }],
  }] });
});

it("reports discovery failures without exposing connector data", async () => {
  vi.mocked(agentosRequest).mockResolvedValueOnce({ tools: [{ name: "invalid function name" }] });
  const response = await GET();
  expect(await response.json()).toEqual({ connectors: [{
    id: connector.id, name: connector.name, tools: [], error: "Could not list tools from this connector.",
  }] });
});
