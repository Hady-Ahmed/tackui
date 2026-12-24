/**
 * KB route authz — the shared gate the KB-addressed routes resolve
 * through (the agent-addressed knowledge routes' resolveCuratedAgent
 * analogue). Two shapes, per the batch's pinned matrix:
 *
 * - resolveKb: the read gate — 404 for missing or foreign-org rows (the
 *   org-scoped lookup IS the gate; no existence oracle for foreign
 *   rows). Any org member reads.
 * - resolveCuratedKb: the curation gate — resolveKb, then owner + org
 *   admins: the KB's creator, or canManageAgents (platform admins and
 *   org owners/admins — the same "admins exempt" set the builder
 *   PATCH/DELETE routes use). 403 for any other authenticated member,
 *   with copy that names the gate and the remedy (never a bare
 *   "Forbidden"). A legacy backfilled row with no recorded owner is
 *   admin-curated only (there is no owner to exempt).
 *
 * canCurateKb is the curation predicate itself, shared with the
 * attachment GET so the UI's read-only posture and this gate can never
 * disagree (#384): one function answers "can this viewer curate", the
 * routes enforce it and the builder live view renders from it.
 */
import { NextResponse } from "next/server";
import { canManageAgents, type RequestUser } from "@/lib/auth/context";
import { getKnowledgeBase, type KbEntry } from "@/lib/agents/kb-store";
import { lockedKnowledgeResponse } from "@/lib/agents/knowledge-lock";

/** The curation gate's 403 body — names WHO may curate and WHAT to do;
 *  end-user-safe, no retry advice (a refusal isn't transient). */
export const KB_CURATE_FORBIDDEN_MESSAGE =
  "Only the knowledge base's owner and org admins can manage it — ask the owner or an org admin.";

/** The curation predicate behind resolveCuratedKb — the KB's owner, or
 *  canManageAgents. A legacy row with no recorded owner falls through
 *  to admin-only (there is no owner to exempt). */
export async function canCurateKb(
  kb: KbEntry,
  user: RequestUser,
): Promise<boolean> {
  return !kb.knowledgeLocked && canManageKb(kb, user);
}

async function canManageKb(kb: KbEntry, user: RequestUser): Promise<boolean> {
  return kb.createdBy === user.id || (await canManageAgents(user));
}

export async function resolveKb(
  id: string,
  orgId: string,
): Promise<{ error: NextResponse } | { kb: KbEntry }> {
  const kb = await getKnowledgeBase(id, orgId);
  if (!kb) {
    return {
      error: NextResponse.json(
        { error: "Knowledge base not found" },
        { status: 404 },
      ),
    };
  }
  return { kb };
}

export async function resolveCuratedKb(
  id: string,
  orgId: string,
  user: RequestUser,
  options?: { allowOrphanCleanup: true },
): Promise<{ error: NextResponse } | { kb: KbEntry }> {
  const resolved = await resolveKb(id, orgId);
  if ("error" in resolved) return resolved;
  if (resolved.kb.knowledgeLocked && !(options?.allowOrphanCleanup && resolved.kb.catalogCopyOrphaned)) {
    return { error: lockedKnowledgeResponse() };
  }
  if (!(await canManageKb(resolved.kb, user))) {
    return {
      error: NextResponse.json(
        { error: KB_CURATE_FORBIDDEN_MESSAGE },
        { status: 403 },
      ),
    };
  }
  return resolved;
}
