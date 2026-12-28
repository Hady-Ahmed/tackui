import type { AgentRequirements } from "@/lib/agents/agents.config";
import { canonicalApprovalPolicy, type ToolOverrides } from "@/lib/tools/permissions";
import { getConnectorsByIds, listConnectors } from "@/lib/connectors/connector-store";
import type { McpSelections, McpServerContract, McpSetup, McpToolContract } from "@/lib/connectors/mcp-contract";
import { approvedMcpConnectorId, approvedMcpForUrl, listApprovedMcpServers } from "@/lib/connectors/approved-mcp";
import { ensurePlatformConnectors } from "@/lib/connectors/platform-sync";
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

export async function resolveCatalogMcp(
  refs: ConnectorRefs,
  authorOrgId: string,
  askFirst: string[] = [],
  mcpTools: Record<string, ToolOverrides> = {},
): Promise<ConnectorRefs> {
  if (!refs.length) return [];
  const [sourceServers, curated] = await Promise.all([
    getConnectorsByIds(authorOrgId, refs.map(({ id }) => id)),
    listApprovedMcpServers(),
  ]);
  const byUrl = new Map(curated.map((server) => [server.url, server]));
  const approved = refs.map(({ id, name }) => {
    const server = approvedMcpForUrl(byUrl, sourceServers.get(id)?.url);
    if (!server) {
      throw new CatalogMcpContractUnavailable(name, "This listing needs an MCP server that is no longer approved for the catalog. Ask the author to update the listing.");
    }
    return { ...server, id: approvedMcpConnectorId(server.id), serverId: server.id, sourceConnectorId: id };
  });
  const byId = new Map<string, (typeof approved)[number]>();
  for (const server of approved) {
    // Two workspace bindings may point at the same curated server.
    const previous = byId.get(server.id);
    if (previous) {
      const existing = mcpTools[previous.sourceConnectorId] ?? {};
      const incoming = mcpTools[server.sourceConnectorId] ?? {};
      if (Object.keys(existing).length || Object.keys(incoming).length) {
        const policy = (id: string, overrides: ToolOverrides) => canonicalApprovalPolicy({
          tools: [], connectors: askFirst.includes(id) ? ["server"] : [], mcpTools: { server: overrides },
        });
        if (policy(previous.sourceConnectorId, existing) !== policy(server.sourceConnectorId, incoming)) {
          throw new CatalogMcpContractUnavailable(server.name, "This listing references the same MCP endpoint with different tool permissions. Use one binding or match their permissions before publishing.");
        }
      }
    }
    if (previous && askFirst.includes(previous.sourceConnectorId) && !askFirst.includes(server.sourceConnectorId)) {
      continue;
    }
    byId.set(server.id, server);
  }
  const unique = [...byId.values()];
  await ensurePlatformConnectors(unique);
  return unique.map(({ id, name, serverId, sourceConnectorId }) => ({
    id, name, approvedMcp: { serverId, sourceConnectorId },
  }));
}

/** Previous installs can repair their saved workspace bindings without pulling a new recipe. */
export function legacyMcpContracts(refs: ConnectorRefs): McpServerContract[] {
  return refs.flatMap(({ catalogMcp }) => catalogMcp ? [catalogMcp] : []);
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

export function setConfigMcpServers(
  config: Record<string, unknown>,
  refs: ConnectorRefs,
  approvals?: AgentRequirements["approvals"],
) {
  if (refs.length) config.connectors = refs.map(({ id }) => id);
  else delete config.connectors;
  if (approvals) config.tool_approvals = approvals;
}

/** Preserve approval policy when an install or repair replaces an MCP ID. */
export function withCatalogMcpSettings(
  requirements: AgentRequirements,
  refs: ConnectorRefs,
): AgentRequirements {
  const next = { ...requirements, connectors: refs };
  if (requirements.approvals) {
    const previousByContract = new Map(requirements.connectors.map((ref) => [ref.catalogMcp?.id, ref.id]));
    const approvedIds = new Set(requirements.approvals.connectors);
    function previousId(ref: ConnectorRefs[number]) {
      return ref.catalogMcp ? previousByContract.get(ref.catalogMcp.id) : ref.approvedMcp?.sourceConnectorId;
    }
    const mcpTools = Object.fromEntries(refs.flatMap((ref) => {
      const groups = requirements.approvals?.mcpTools;
      const overrides = groups?.[previousId(ref) ?? ref.id] ?? groups?.[ref.id];
      return overrides ? [[ref.id, overrides]] : [];
    }));
    next.approvals = {
      ...requirements.approvals,
      connectors: refs.filter((ref) => {
        return approvedIds.has(ref.id) || approvedIds.has(previousId(ref) ?? "");
      }).map(({ id }) => id),
      ...(requirements.approvals.mcpTools ? { mcpTools } : {}),
    };
  }
  return next;
}
