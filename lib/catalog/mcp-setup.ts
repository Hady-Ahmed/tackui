import type { AgentRequirements } from "@/lib/agents/agents.config";
import { getConnectorsByIds, listConnectors } from "@/lib/connectors/connector-store";
import type { McpSelections, McpServerContract, McpSetup, McpToolContract } from "@/lib/connectors/mcp-contract";
import { approvedMcpForUrl, listApprovedMcpServers } from "@/lib/connectors/approved-mcp";
import { discoverMcpTools } from "@/lib/connectors/mcp-discovery";

type ConnectorRefs = AgentRequirements["connectors"];

export class CatalogMcpSetupRequired extends Error {
  constructor(readonly setup: McpSetup) {
    super("Choose a workspace MCP server for each requirement.");
  }
}

export class CatalogMcpContractUnavailable extends Error {
  constructor(name: string, message?: string) {
    super(message ?? `Couldn’t verify the tools on ${name}. Ask the listing’s author to check that MCP server, then try again.`);
  }
}

export async function readMcpContracts(refs: ConnectorRefs, authorOrgId: string): Promise<McpServerContract[]> {
  const unknown = refs.filter(({ catalogMcp }) => !catalogMcp);
  const [sourceServers, curated] = await Promise.all([
    getConnectorsByIds(authorOrgId, unknown.map(({ id }) => id)),
    unknown.length ? listApprovedMcpServers() : [],
  ]);
  const byUrl = new Map(curated.map((server) => [server.url, server]));
  return Promise.all(refs.map(async ({ id, name, catalogMcp }) => {
    if (catalogMcp) return catalogMcp;
    const server = sourceServers.get(id);
    const approved = approvedMcpForUrl(byUrl, server?.url);
    if (!server || !approved) {
      throw new CatalogMcpContractUnavailable(name, "This listing needs an MCP server that is no longer approved for the catalog. Ask the author to update the listing.");
    }
    let tools: McpToolContract[];
    try {
      tools = await discoverMcpTools(server);
    } catch {
      throw new CatalogMcpContractUnavailable(name);
    }
    if (!tools.length) throw new CatalogMcpContractUnavailable(name);
    return { id, name: approved.name, approvedServerId: approved.id, tools };
  }));
}

function compatibilityError(expected: McpToolContract[], available: McpToolContract[]): string | undefined {
  const actual = new Map(available.map(({ name, signature }) => [name, signature]));
  const missing = expected.filter(({ name }) => !actual.has(name));
  const different = expected.filter(({ name, signature }) => actual.has(name) && actual.get(name) !== signature);
  const format = (tools: McpToolContract[]) =>
    tools.slice(0, 3).map(({ name }) => name).join(", ") + (tools.length > 3 ? ` and ${tools.length - 3} more` : "");
  const messages = [
    missing.length ? `Missing required tools: ${format(missing)}.` : "",
    different.length ? `Different tool inputs for ${format(different)}.` : "",
  ].filter(Boolean);
  return messages.length ? messages.join(" ") : undefined;
}

/** Bind a sealed recipe to local server IDs without copying the author's URL or credentials. */
export async function bindCatalogMcp(
  contracts: McpServerContract[],
  orgId: string,
  options: { selections?: McpSelections; current?: ConnectorRefs; requireChoice?: boolean } = {},
): Promise<ConnectorRefs> {
  if (!contracts.length) return [];
  const [servers, curated] = await Promise.all([
    listConnectors(orgId),
    contracts.some(({ approvedServerId }) => approvedServerId) ? listApprovedMcpServers() : [],
  ]);
  const approvedById = new Map(curated.map((server) => [server.id, server]));
  const serverById = new Map(servers.map((server) => [server.id, server]));
  const current = new Map(options.current?.map((ref) => [ref.catalogMcp?.id ?? ref.id, ref.id]));
  const selected = new Map(options.selections?.map(({ requiredId, serverId }) => [requiredId, serverId]));
  const inputIds = new Set(contracts.map(({ id }) => id));
  const unknownSelection = [...selected.keys()].some((id) => !inputIds.has(id));
  const needsChoice = !options.selections && options.requireChoice;
  const discovery = new Map<string, Promise<McpToolContract[]>>();

  const checked = await Promise.all(contracts.map(async (contract) => {
    const { id, name, tools, approvedServerId } = contract;
    const approved = approvedServerId ? approvedById.get(approvedServerId) : undefined;
    const matches = needsChoice && approved
      ? servers.filter((server) => URL.canParse(server.url) && new URL(server.url).href === approved.url)
      : [];
    const selectedId = options.selections
      ? selected.get(id)
      : current.get(id) ?? (serverById.has(id) ? id : undefined) ?? (matches.length === 1 ? matches[0].id : undefined);
    const server = selectedId ? serverById.get(selectedId) : undefined;
    const requirement: McpSetup["requirements"][number] = {
      id, name, tools: tools.map((tool) => tool.name), selectedId: server?.id,
      ...(approved && { approvedServerId: approved.id }),
    };
    if (unknownSelection) return { requirement };
    if (!server) {
      if (!needsChoice && selectedId) requirement.error = "This server is no longer available in your workspace.";
      return { requirement };
    }
    if (needsChoice) return { requirement };
    if (server.tokenUndecryptable) {
      requirement.error = "The saved token needs to be entered again in MCP servers.";
      return { requirement };
    }
    try {
      let request = discovery.get(server.id);
      if (!request) {
        request = discoverMcpTools(server);
        discovery.set(server.id, request);
      }
      requirement.error = compatibilityError(tools, await request);
    } catch {
      requirement.error = "Couldn’t connect to this server. Check its URL and token in MCP servers.";
    }
    return {
      requirement,
      binding: requirement.error ? undefined : { id: server.id, name: server.name, catalogMcp: contract },
    };
  }));

  const bindings = checked.flatMap(({ binding }) => binding ? [binding] : []);
  const duplicate = new Set(bindings.map(({ id }) => id)).size !== bindings.length;
  if (bindings.length !== contracts.length || duplicate) {
    const requirements = checked.map(({ requirement }) => requirement);
    if (duplicate) {
      const used = new Set<string>();
      for (const item of requirements) {
        if (item.selectedId && used.has(item.selectedId)) {
          item.error = "Choose a different server for this requirement.";
        }
        if (item.selectedId) used.add(item.selectedId);
      }
    }
    throw new CatalogMcpSetupRequired({ requirements, servers: servers.map(({ id, name }) => ({ id, name })) });
  }
  return bindings;
}

export function setConfigMcpServers(config: Record<string, unknown>, refs: ConnectorRefs) {
  if (refs.length) config.connectors = refs.map(({ id }) => id);
  else delete config.connectors;
}
