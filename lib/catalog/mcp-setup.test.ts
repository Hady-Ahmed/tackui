import { beforeEach, describe, expect, it, vi } from "vitest";
import { discoverMcpTools } from "@/lib/connectors/mcp-discovery";
import { getConnectorsByIds, listConnectors, type Connector } from "@/lib/connectors/connector-store";
import { listApprovedMcpServers } from "@/lib/connectors/approved-mcp";
import { bindCatalogMcp, readMcpContracts, setConfigMcpServers } from "./mcp-setup";

vi.mock("@/lib/connectors/mcp-discovery", () => ({ discoverMcpTools: vi.fn() }));
vi.mock("@/lib/connectors/connector-store", () => ({ getConnectorsByIds: vi.fn(), listConnectors: vi.fn() }));

vi.mock("@/lib/connectors/approved-mcp", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/connectors/approved-mcp")>(), listApprovedMcpServers: vi.fn(),
}));

const tools = [{ name: "search_docs", signature: "a".repeat(64) }];
const required = { id: "author-docs", name: "Team docs", tools };
const local: Connector = {
  id: "workspace-docs", name: "Our search", orgId: "target", url: "https://our-search.test/mcp",
  token: "target-token", tokenUndecryptable: false, createdAt: "", updatedAt: "",
};
const approval = { id: "curated-docs", name: required.name, url: local.url, instructions: "" };
const author: Connector = { ...local, id: required.id, name: required.name, orgId: "author", token: "author-token" };

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getConnectorsByIds).mockResolvedValue(new Map([[author.id, author]]));
  vi.mocked(listConnectors).mockResolvedValue([local]);
  vi.mocked(listApprovedMcpServers).mockResolvedValue([approval]);
  vi.mocked(discoverMcpTools).mockResolvedValue(tools);
});

describe("catalog MCP setup", () => {
  it("discovers the author’s contract and exposes only the names needed to choose a server", async () => {
    const contracts = await readMcpContracts([{ id: author.id, name: author.name }], "author");
    expect(contracts).toEqual([{ ...required, approvedServerId: approval.id }]);
    expect(getConnectorsByIds).toHaveBeenCalledWith("author", [author.id]);
    expect(discoverMcpTools).toHaveBeenCalledWith(author);
    await expect(bindCatalogMcp(contracts, "target", { requireChoice: true })).rejects.toMatchObject({
      setup: {
        requirements: [{ id: required.id, name: required.name, tools: ["search_docs"], selectedId: local.id, approvedServerId: approval.id }],
        servers: [{ id: local.id, name: local.name }],
      },
    });
  });

  it("rejects a custom publisher endpoint before looking up any tools", async () => {
    vi.mocked(listApprovedMcpServers).mockResolvedValue([{ ...approval, url: "https://our-search.test/other" }]);
    await expect(readMcpContracts([{ id: author.id, name: author.name }], "author")).rejects.toThrow("no longer approved");
    expect(discoverMcpTools).not.toHaveBeenCalled();
  });

  it("rejects an arbitrary or foreign ID and rejects different inputs", async () => {
    await expect(bindCatalogMcp([required], "target", {
      selections: [{ requiredId: required.id, serverId: author.id }],
    })).rejects.toMatchObject({
      setup: { requirements: [{ error: "This server is no longer available in your workspace." }] },
    });
    expect(discoverMcpTools).not.toHaveBeenCalled();
    vi.mocked(discoverMcpTools).mockResolvedValueOnce([{ name: tools[0].name, signature: "b".repeat(64) }]);
    await expect(bindCatalogMcp([required], "target", {
      selections: [{ requiredId: required.id, serverId: local.id }],
    })).rejects.toMatchObject({ setup: { requirements: [{ error: "Different tool inputs for search_docs." }] } });
  });

  it("keeps a verified workspace binding on update and writes only local IDs to the config", async () => {
    const binding = { id: local.id, name: local.name, catalogMcp: required };
    expect(await bindCatalogMcp([required], "target", { current: [binding] })).toEqual([binding]);
    expect(discoverMcpTools).toHaveBeenCalledWith(local);
    const config = { connectors: [author.id], instructions: ["Recipe"] };
    setConfigMcpServers(config, [binding]);
    expect(config).toEqual({ connectors: [local.id], instructions: ["Recipe"] });
    setConfigMcpServers(config, []);
    expect(config).toEqual({ instructions: ["Recipe"] });
  });

  it("uses a stored contract when repairing a copy whose original server changed", async () => {
    const binding = { id: local.id, name: local.name, catalogMcp: required };
    expect(await readMcpContracts([binding], "author")).toEqual([required]);
    expect(discoverMcpTools).not.toHaveBeenCalled();
  });
});
