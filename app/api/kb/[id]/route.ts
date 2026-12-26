/**
 * Knowledge-base detail routes — GET (detail), PATCH (rename / publish-
 * shareability toggle), DELETE on /api/kb/[id]. The KB row resolves
 * through the store; the corpus it names is addressed by the row's
 * storage_key, never a route-side derivation.
 *
 * Authz (the batch's pinned matrix): read = any org member; rename and
 * delete = KB owner + org admins (resolveCuratedKb); 404 for missing or
 * foreign-org rows (no existence oracle).
 *
 * DELETE is the all-or-nothing detach cascade (lib/agents/
 * kb-attachment.ts): every builder agent whose config references the
 * storage_key is detached first (any failed publish aborts the whole
 * deletion), then the corpus is deleted service-side, then the row. The
 * used-by scan and the cascade both read config refs (run truth).
 */
import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import {
  agentosErrorResponse,
  fetchKnowledgeList,
} from "@/lib/agents/builder";
import {
  renameKnowledgeBase,
  renameKnowledgeBaseInputSchema,
} from "@/lib/agents/kb-store";
import {
  cascadeDeleteKnowledgeBase,
  listKbUsedBy,
} from "@/lib/agents/kb-attachment";
import { validationFailedResponse } from "@/lib/api/validation";
import { resolveCuratedKb, resolveKb } from "../kb-authz";

/** GET /api/kb/[id] — the KB row, its corpus's doc list, and the used-by
 *  list (the ref-truth scan over knowledge-enabled builder agents'
 *  config refs), mapped to {id, name} per agent. */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const limited = checkUserLimit(user.id, "agentRead");
  if (limited) return limited;

  const { id } = await params;
  const resolved = await resolveKb(id, user.orgId);
  if ("error" in resolved) return resolved.error;
  const kb = resolved.kb;

  // The doc list is a service read (an unknown/empty corpus is []); the
  // used-by scan reads each knowledge-enabled agent's config (a service
  // read too). Both map failures through the same shaping — the count
  // must not understate usage, so an unreadable answer fails the request
  // rather than reporting 0.
  let docs;
  try {
    docs = await fetchKnowledgeList(kb.storageKey);
  } catch (err) {
    return agentosErrorResponse(err);
  }
  let usedBy;
  try {
    usedBy = await listKbUsedBy(kb.storageKey, kb.orgId, "detail");
  } catch (err) {
    return agentosErrorResponse(err);
  }

  // The full used-by list, not just a count: the KB page's delete-confirm
  // dialog must LIST every attached agent, and the count is the list's
  // length client-side. id + name only — the scan's remoteAgentId (the
  // platform publish handle) stays server-side, and agent names are
  // org-member-visible via GET /api/agents anyway (no new exposure).
  return NextResponse.json({
    kb,
    docs,
    usedBy: usedBy.map(({ id, name }) => ({ id, name })),
  });
}

/** PATCH /api/kb/[id] — rename and/or toggle publish-shareability
 *  (owner + org admins via resolveCuratedKb; storage_key stays the
 *  immutable corpus identity). */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const limited = checkUserLimit(user.id, "kbMutate");
  if (limited) return limited;

  const { id } = await params;
  const resolved = await resolveCuratedKb(id, user.orgId, user);
  if ("error" in resolved) return resolved.error;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = renameKnowledgeBaseInputSchema.safeParse(body);
  if (!parsed.success) {
    return validationFailedResponse(parsed.error);
  }

  // A plain UPDATE, not read-merge-write — null here is a concurrently
  // deleted row (the 404 gate above already passed), not an authz miss.
  const renamed = await renameKnowledgeBase(id, parsed.data, user.orgId);
  if (!renamed) {
    return NextResponse.json(
      { error: "Knowledge base not found" },
      { status: 404 },
    );
  }
  return NextResponse.json(renamed);
}

/** DELETE /api/kb/[id] — the all-or-nothing detach cascade: detach every
 *  referencing builder agent (any failed publish aborts), then delete the
 *  corpus service-side, then the row. */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const limited = checkUserLimit(user.id, "kbMutate");
  if (limited) return limited;

  const { id } = await params;
  const resolved = await resolveCuratedKb(id, user.orgId, user, { allowOrphanCleanup: true });
  if ("error" in resolved) return resolved.error;

  let error: NextResponse | null;
  try {
    error = await cascadeDeleteKnowledgeBase(resolved.kb);
  } catch (err) {
    return agentosErrorResponse(err);
  }
  if (error) return error;
  return NextResponse.json({ ok: true });
}
