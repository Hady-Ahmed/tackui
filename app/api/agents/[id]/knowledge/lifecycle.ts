/**
 * Shared machinery for the agent-addressed knowledge routes. These routes
 * address a builder agent's knowledge attachment only — the corpus itself
 * is curated through the KB-addressed routes (app/api/kb/[id]/content),
 * which never touch any agent's config. Pointing an agent's config at a
 * knowledge base is the explicit attachment operation
 * (app/api/agents/[id]/knowledge/attachment + lib/agents/kb-attachment.ts).
 */
import { NextResponse } from "next/server";
import { getAgent } from "@/lib/agents/agent-store";
import type { AgentEntry } from "@/lib/agents/agents.config";

/**
 * Resolve the agent for the author-gated attachment routes — the builder
 * PATCH/DELETE semantics: 404 for missing/non-builder rows (no existence
 * oracle for foreign rows), 403 for anyone-but-author (no admin override).
 * Returns the response to short-circuit with, or the row.
 */
export async function resolveCuratedAgent(
  id: string,
  orgId: string,
  userId: string,
): Promise<{ error: NextResponse } | { agent: AgentEntry }> {
  const existing = await getAgent(id, orgId);
  if (!existing) {
    return { error: NextResponse.json({ error: "Agent not found" }, { status: 404 }) };
  }
  if (existing.origin !== "builder" || !existing.remoteAgentId) {
    return { error: NextResponse.json({ error: "Agent not found" }, { status: 404 }) };
  }
  if (existing.authorUserId !== userId) {
    return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
  }
  return { agent: existing };
}
