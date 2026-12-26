import type { PublicAgent } from "./agents.config";

export interface FirstAgentOptions {
  canBrowseCatalog: boolean;
  canBuild: boolean;
  canConnect: boolean;
}

export function canEditOwnBuilderAgent(agent: PublicAgent, userId: string | null): boolean {
  return Boolean(userId) && agent.origin === "builder" && agent.authorUserId === userId && !agent.sourceTemplateId;
}

export function canChangeInstalledKnowledge(agent: PublicAgent, userId: string | null): boolean {
  return Boolean(userId && agent.authorUserId === userId && agent.origin === "builder" &&
    agent.sourceTemplateId && !agent.templateRemovedAt && !agent.knowledgeLocked);
}

export function installedKnowledgeHref(agentId: string): string {
  return `/agents?knowledge=${encodeURIComponent(agentId)}`;
}

export function canConfigureInstalledMcp(agent: PublicAgent, userId: string | null): boolean {
  return Boolean(userId && agent.authorUserId === userId && agent.origin === "builder" &&
    agent.sourceTemplateId && !agent.templateRemovedAt && !agent.templateUnpublished && agent.requirements?.connectors.some(({ catalogMcp }) => catalogMcp));
}

export function installedMcpHref(agentId: string, threadId?: string | null): string {
  const params = new URLSearchParams({ mcp: agentId });
  if (threadId) {
    params.set("fromAgent", agentId);
    params.set("fromThread", threadId);
  }
  return `/agents?${params}`;
}

export function chatHref(agentId: string, threadId?: string | null): string {
  const params = new URLSearchParams({ agent: agentId });
  if (threadId) params.set("thread", threadId);
  return `/app?${params}`;
}
