import type { AgentRequirements } from "@/lib/agents/agents.config";
import { getConnectorsByIds } from "@/lib/connectors/connector-store";
import { approvedMcpForUrl, listApprovedMcpServers } from "@/lib/connectors/approved-mcp";

type Source = { orgId: string; connectors: AgentRequirements["connectors"] };

export async function mcpPublishingBlocks(sources: Source[]): Promise<string[][]> {
  const idsByOrg = new Map<string, Set<string>>();
  for (const { orgId, connectors } of sources) {
    if (!connectors.length) continue;
    const ids = idsByOrg.get(orgId) ?? new Set<string>();
    for (const { id } of connectors) ids.add(id);
    idsByOrg.set(orgId, ids);
  }
  if (!idsByOrg.size) return sources.map(() => []);
  const [approved, entries] = await Promise.all([
    listApprovedMcpServers(),
    Promise.all([...idsByOrg].map(async ([orgId, ids]) =>
      [orgId, await getConnectorsByIds(orgId, [...ids])] as const,
    )),
  ]);
  const byUrl = new Map(approved.map((server) => [server.url, server]));
  const byOrg = new Map(entries);
  return sources.map(({ orgId, connectors }) => {
    const available = byOrg.get(orgId);
    return connectors
      .filter(({ id }) => !approvedMcpForUrl(byUrl, available?.get(id)?.url))
      .map(({ name }) => name);
  });
}
