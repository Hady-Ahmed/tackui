/**
 * Knowledge-base detail routes — GET (detail), PATCH (rename), DELETE on
 * /api/kb/[id]. The KB row resolves through the store; the corpus it
 * names is addressed by the row's storage_key, never a route-side
 * derivation.
 *
 * Authz (the batch's pinned matrix): read = any org member; rename and
 * delete = KB owner + org admins (resolveCuratedKb); 404 for missing or
 * foreign-org rows (no existence oracle). Delete is refused with 409
 * while any builder agent's config references the storage_key — the
 * corpus is run-truth for those agents, so deleting it under them would
 * strand their refs. (A later issue replaces this guard with the
 * all-or-nothing detach cascade.)
 */
import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import {
  agentosErrorResponse,
  fetchKnowledgeList,
} from "@/lib/agents/builder";
import {
  deleteKnowledgeBase,
  listKbUsedBy,
  renameKnowledgeBase,
  renameKnowledgeBaseInputSchema,
} from "@/lib/agents/kb-store";
import { validationFailedResponse } from "@/lib/api/validation";
import { resolveCuratedKb, resolveKb } from "../kb-authz";

/** GET /api/kb/[id] — the KB row, its corpus's doc list, and the used-by
 *  count (issue 1's store scan over builder agent config snapshots). */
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
  // used-by count is a local snapshot scan.
  let docs;
  try {
    docs = await fetchKnowledgeList(kb.storageKey);
  } catch (err) {
    return agentosErrorResponse(err);
  }
  const usedBy = await listKbUsedBy(kb.storageKey, kb.orgId);

  return NextResponse.json({
    kb,
    docs,
    usedByCount: usedBy.length,
  });
}

/** PATCH /api/kb/[id] — rename (display name only; storage_key is the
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
  const renamed = await renameKnowledgeBase(id, parsed.data.name, user.orgId);
  if (!renamed) {
    return NextResponse.json(
      { error: "Knowledge base not found" },
      { status: 404 },
    );
  }
  return NextResponse.json(renamed);
}

/** DELETE /api/kb/[id] — refused with 409 while any builder agent's
 *  config references the KB's storage_key. */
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
  const resolved = await resolveCuratedKb(id, user.orgId, user);
  if ("error" in resolved) return resolved.error;
  const kb = resolved.kb;

  // A scan failure surfaces as a plain 500 (every store read in these
  // routes behaves the same) — the destructive step below must not run
  // on an unreadable used-by answer.
  const usedBy = await listKbUsedBy(kb.storageKey, kb.orgId);
  if (usedBy.length > 0) {
    const n = usedBy.length;
    return NextResponse.json(
      {
        error: `This knowledge base is in use by ${n} agent${n === 1 ? "" : "s"} — remove it from those agents before deleting it.`,
      },
      { status: 409 },
    );
  }

  const deleted = await deleteKnowledgeBase(kb.id, user.orgId);
  if (!deleted) {
    // The 404 gate above already passed — a concurrently deleted row.
    return NextResponse.json(
      { error: "Knowledge base not found" },
      { status: 404 },
    );
  }
  return NextResponse.json({ ok: true });
}
