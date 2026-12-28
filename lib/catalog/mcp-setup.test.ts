import { beforeEach, describe, expect, it, vi } from "vitest";
import { ensurePlatformConnectors } from "@/lib/connectors/platform-sync";
import { discoverMcpTools } from "@/lib/connectors/mcp-discovery";
import { getConnectorsByIds, listConnectors, type Connector } from "@/lib/connectors/connector-store";
import { listApprovedMcpServers } from "@/lib/connectors/approved-mcp";
import { bindCatalogMcp, legacyMcpContracts, resolveCatalogMcp, setConfigMcpServers, withCatalogMcpSettings } from "./mcp-setup";

vi.mock("@/lib/connectors/platform-sync", () => ({ ensurePlatformConnectors: vi.fn() }));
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
const approval = { id: "curated-docs", name: "Approved search", url: local.url, instructions: "", authMode: "none" as const };
const author: Connector = { ...local, id: required.id, name: required.name, orgId: "author", token: "author-token" };

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getConnectorsByIds).mockResolvedValue(new Map([[author.id, author]]));
  vi.mocked(listConnectors).mockResolvedValue([local]);
  vi.mocked(listApprovedMcpServers).mockResolvedValue([approval]);
  vi.mocked(discoverMcpTools).mockResolvedValue(tools);
});

describe("catalog MCP setup", () => {
  it("registers the curated endpoint and saves no workspace server or credentials from the publisher", async () => {
    const refs = await resolveCatalogMcp([{ id: author.id, name: author.name }], "author");
    expect(refs).toEqual([{
      id: "approved-curated-docs", name: "Approved search",
      approvedMcp: { serverId: "curated-docs", sourceConnectorId: author.id },
    }]);
    expect(ensurePlatformConnectors).toHaveBeenCalledWith([expect.objectContaining({
      id: "approved-curated-docs", url: approval.url,
    })]);
    expect(JSON.stringify(vi.mocked(ensurePlatformConnectors).mock.calls)).not.toContain("author-token");
    expect(getConnectorsByIds).toHaveBeenCalledWith("author", [author.id]);
    expect(listConnectors).not.toHaveBeenCalled();
    expect(discoverMcpTools).not.toHaveBeenCalled();
  });

  it("rejects a custom publisher endpoint before it can be registered", async () => {
    vi.mocked(listApprovedMcpServers).mockResolvedValue([{ ...approval, url: "https://our-search.test/other" }]);
    await expect(resolveCatalogMcp([{ id: author.id, name: author.name }], "author")).rejects.toThrow("no longer approved");
    expect(ensurePlatformConnectors).not.toHaveBeenCalled();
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

  it("carries Ask first to the curated binding even when two connectors share the same endpoint", async () => {
    const second = { ...author, id: "author-docs-alt" };
    vi.mocked(getConnectorsByIds).mockResolvedValue(new Map([[author.id, author], [second.id, second]]));
    const source = {
      model: { provider: "ollama", id: "local", name: "Local", platformTier: false, depKey: null },
      tools: [],
      connectors: [author, second].map(({ id, name }) => ({ id, name })),
      approvals: { tools: [], connectors: [second.id] },
    };
    const refs = await resolveCatalogMcp(source.connectors, "author", source.approvals.connectors);
    const bound = withCatalogMcpSettings(source, refs);
    const config = {};
    setConfigMcpServers(config, bound.connectors, bound.approvals);
    expect(config).toEqual({
      connectors: ["approved-curated-docs"],
      tool_approvals: { tools: [], connectors: ["approved-curated-docs"] },
    });
  });

  it("uses a stored contract when repairing a copy whose original server changed", async () => {
    const binding = { id: local.id, name: local.name, catalogMcp: required };
    expect(legacyMcpContracts([binding])).toEqual([required]);
    expect(discoverMcpTools).not.toHaveBeenCalled();
  });

  it("remaps per-tool permissions to the installed connector", async () => {
    const source = {
      model: { provider: "ollama", id: "local", name: "Local", platformTier: false, depKey: null },
      tools: [],
      connectors: [{ id: author.id, name: author.name }],
      approvals: { tools: [], connectors: [], mcpTools: { [author.id]: { search_docs: "ask" as const } } },
    };
    const refs = await resolveCatalogMcp(source.connectors, "author", [], source.approvals.mcpTools);
    expect(withCatalogMcpSettings(source, refs).approvals?.mcpTools).toEqual({
      "approved-curated-docs": { search_docs: "ask" },
    });
  });
});
