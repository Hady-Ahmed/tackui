import type { PublicAgent } from "./agents.config";

export function canEditOwnBuilderAgent(agent: PublicAgent, userId: string | null): boolean {
  return Boolean(userId) && agent.origin === "builder" && agent.authorUserId === userId && !agent.sourceTemplateId;
}

export function chatHref(agentId: string, threadId?: string | null): string {
  const params = new URLSearchParams({ agent: agentId });
  if (threadId) params.set("thread", threadId);
  return `/app?${params}`;
}
