/**
 * DELETE /api/agents/[id]/knowledge/[contentId] — remove one doc from the
 * agent's corpus. Author-only (the builder PATCH/DELETE semantics, shared
 * with the parent route). The service delete is idempotent (an unknown id
 * is still {ok: true}); after it succeeds, deleting the LAST doc runs the
 * detach lifecycle (the config's knowledge ref is dropped).
 *
 * The corpus is addressed by its RESOLVED name (resolveAgentCorpusName —
 * the config ref's `knowledge.name`, else the agent's KB row via the KB
 * store, else the by-construction legacy name) — never the bare component
 * id; the detach's corpus-list read rides the SAME resolved address.
 */
import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import {
  agentosErrorResponse,
  deleteKnowledgeContent,
} from "@/lib/agents/builder";
import {
  maybeDetachKnowledge,
  resolveAgentCorpusName,
  resolveCuratedAgent,
} from "../lifecycle";

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string; contentId: string }> },
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const limited = checkUserLimit(user.id, "knowledgeMutate");
  if (limited) return limited;

  const { id, contentId } = await params;
  const resolved = await resolveCuratedAgent(id, user.orgId, user.id);
  if ("error" in resolved) return resolved.error;
  const existing = resolved.agent;

  // One resolution per request: the delete and the post-delete detach
  // list must describe the same corpus.
  const corpusName = await resolveAgentCorpusName(existing, user.orgId);

  try {
    await deleteKnowledgeContent({
      componentId: corpusName,
      contentId,
    });
  } catch (err) {
    return agentosErrorResponse(err);
  }

  // Detach phase — the corpus list (fetched after the delete) decides
  // whether the config's knowledge ref goes with it.
  let detachError: NextResponse | null;
  try {
    detachError = await maybeDetachKnowledge(existing, user.orgId, corpusName);
  } catch (err) {
    return agentosErrorResponse(err);
  }
  if (detachError) return detachError;

  return NextResponse.json({ ok: true });
}
