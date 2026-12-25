import { describe, expect, it, vi } from "vitest";
import { agentosRequest } from "@/lib/agents/builder";
import type { Connector } from "./connector-store";
import { discoverMcpTools } from "./mcp-discovery";

vi.mock("@/lib/agents/builder", () => ({ agentosRequest: vi.fn() }));

const connector: Connector = {
  id: "local-search", name: "Search", orgId: "workspace", url: "https://search.test/mcp",
  token: "demo-token", tokenUndecryptable: false, createdAt: "", updatedAt: "",
};

describe("discoverMcpTools", () => {
  it("uses the registered endpoint and normalizes annotations and required fields", async () => {
    vi.mocked(agentosRequest).mockResolvedValueOnce({ tools: [{
      name: "search",
      parameters: { type: "object", required: ["query", "description"], properties: {
        query: { type: "string", description: "Original annotation" },
        description: { type: "string" },
      } },
    }] }).mockResolvedValueOnce({ tools: [{
      name: "search",
      parameters: { required: ["description", "query"], properties: {
        description: { type: "string" },
        query: { description: "Equivalent annotation", type: "string" },
      }, type: "object" },
    }] }).mockResolvedValueOnce({ tools: [{
      name: "search",
      parameters: { type: "object", required: ["query", "description"], properties: {
        query: { type: "number" }, description: { type: "string" },
      } },
    }] });
    const original = await discoverMcpTools(connector);
    expect(await discoverMcpTools(connector)).toEqual(original);
    expect(await discoverMcpTools(connector)).not.toEqual(original);
    expect(agentosRequest).toHaveBeenCalledWith("POST", "/platform/connectors/local-search/tools", {
      token: "demo-token", include_parameters: true,
    });
  });

  it("rejects an unreadable token and a service response without tool schemas", async () => {
    await expect(discoverMcpTools({ ...connector, tokenUndecryptable: true })).rejects.toThrow("saved token");
    vi.mocked(agentosRequest).mockResolvedValueOnce({ tools: [{ name: "search" }] });
    await expect(discoverMcpTools(connector)).rejects.toThrow();
  });
});
