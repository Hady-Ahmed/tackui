/**
 * DELETE /api/kb/[id]/content/[contentId] — remove one doc from the KB's
 * corpus. KB owner + org admins (the shared resolveCuratedKb gate). The
 * service delete is idempotent (an unknown id is still {ok: true}); a
 * foreign-corpus id is a 404. No detach lifecycle here — these routes
 * curate the corpus; agents referencing it keep their config ref (agent
 * attach/detach is a separate agent-edit operation, a later issue).
 */
import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import {
  agentosErrorResponse,
  deleteKnowledgeContent,
} from "@/lib/agents/builder";
import { resolveCuratedKb } from "../../../kb-authz";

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
  const resolved = await resolveCuratedKb(id, user.orgId, user);
  if ("error" in resolved) return resolved.error;

  try {
    await deleteKnowledgeContent({
      componentId: resolved.kb.storageKey,
      contentId,
    });
  } catch (err) {
    return agentosErrorResponse(err);
  }

  return NextResponse.json({ ok: true });
}
