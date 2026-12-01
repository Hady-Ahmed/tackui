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
 *   PATCH/DELETE routes use). 403 for any other authenticated member.
 *   A legacy backfilled row with no recorded owner is admin-curated
 *   only (there is no owner to exempt).
 */
import { NextResponse } from "next/server";
import { canManageAgents, type RequestUser } from "@/lib/auth/context";
import { getKnowledgeBase, type KbEntry } from "@/lib/agents/kb-store";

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
): Promise<{ error: NextResponse } | { kb: KbEntry }> {
  const resolved = await resolveKb(id, orgId);
  if ("error" in resolved) return resolved;
  const isOwner = resolved.kb.createdBy === user.id;
  if (!isOwner && !(await canManageAgents(user))) {
    return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
  }
  return resolved;
}
