/**
 * Shared machinery for the agent-addressed knowledge curation routes.
 * These routes CURATE the agent's corpus only — the corpus is the KB the
 * agent is (or was) attached to, resolved per request; uploads and
 * deletes NEVER touch any agent's config. Pointing an agent's config at
 * a knowledge base is the explicit attachment operation
 * (app/api/agents/[id]/knowledge/attachment + lib/agents/kb-attachment.ts).
 */
import { NextResponse } from "next/server";
import {
  getAgentosCurrentConfig,
  knowledgeCorpusName,
  knowledgeRefOf,
} from "@/lib/agents/builder";
import { getAgent } from "@/lib/agents/agent-store";
import { getKnowledgeBaseByStorageKey } from "@/lib/agents/kb-store";
import type { AgentEntry } from "@/lib/agents/agents.config";

/**
 * Resolve the agent for the author-gated curation routes — the builder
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

/**
 * Resolve the corpus name the agent-addressed content routes address —
 * never the bare component id (#374's keep-working bridge; these routes
 * are deleted in issue 5, the PR that stops calling them):
 *
 * 1. the config ref's `knowledge.name` — run truth, used verbatim
 *    (#373's contract: tackui resolves the address, the service never
 *    derives or rewrites it) — the explicit attachment writes exactly
 *    the attached KB's storage key here;
 * 2. else the agent's KB row via the store, looked up by the
 *    by-construction legacy name — the migration's backfill keyed legacy
 *    rows exactly that way, so this finds the row a detached (ref-absent)
 *    legacy agent's corpus was registered under;
 * 3. else the by-construction legacy name itself — the never-KB'd agent,
 *    whose first upload creates the corpus here; the author then attaches
 *    a KB (whose storage key the attach writes into the ref).
 *
 * A failed config read degrades to the local steps (the resolution picks
 * an ADDRESS — it does not gate on component liveness; the operation that
 * follows surfaces the service's own error, and an unknown corpus lists
 * empty there). A failed KB-row lookup propagates — the DB is already
 * proven up by the agent read.
 */
export async function resolveAgentCorpusName(
  agent: AgentEntry,
  orgId: string,
): Promise<string> {
  const config = await getAgentosCurrentConfig(agent.remoteAgentId!).catch(
    () => undefined,
  );
  const refName = config ? knowledgeRefOf(config)?.name : undefined;
  if (refName) return refName;
  const legacyName = knowledgeCorpusName(agent.remoteAgentId!);
  const kb = await getKnowledgeBaseByStorageKey(legacyName, orgId);
  return kb?.storageKey ?? legacyName;
}
