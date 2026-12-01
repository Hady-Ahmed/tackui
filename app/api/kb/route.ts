/**
 * Knowledge-base registry routes — GET (org list) + POST (create) on
 * /api/kb. The KB is the org-scoped entity that makes a builder agent's
 * vector-store corpus reusable (migration 0018); its identity is the
 * server-generated `storage_key`, which routes NEVER derive or reshape —
 * `createKnowledgeBase` resolves it (issue 1's store).
 *
 * Authz (the batch's pinned matrix): create = any org member (the creator
 * becomes the owner via `createdBy`, server-stamped from the session);
 * read = any org member. There is no admin gate on create — a member
 * curating their own corpus is the point of the entity.
 */
import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import {
  createKnowledgeBase,
  createKnowledgeBaseBodySchema,
  listKnowledgeBases,
} from "@/lib/agents/kb-store";
import { validationFailedResponse } from "@/lib/api/validation";
import { logError } from "@/lib/log/error";

/** GET /api/kb — the org's KB list, oldest first. */
export async function GET() {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const limited = checkUserLimit(user.id, "agentRead");
  if (limited) return limited;

  return NextResponse.json(await listKnowledgeBases(user.orgId));
}

/** POST /api/kb — create a KB (any org member; creator becomes owner). */
export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const limited = checkUserLimit(user.id, "kbMutate");
  if (limited) return limited;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = createKnowledgeBaseBodySchema.safeParse(body);
  if (!parsed.success) {
    return validationFailedResponse(parsed.error);
  }

  try {
    // id and storage_key are server-generated; createdBy is the session
    // user; orgId is the session org — none are client-supplied, so a
    // 23505 on the storage_key unique index is the astronomically-unlikely
    // id collision, not a retryable race (same stance as agent ids).
    const created = await createKnowledgeBase(
      { name: parsed.data.name, createdBy: user.id },
      user.orgId,
    );
    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    logError("[kb] create failed", err, { orgId: user.orgId });
    return NextResponse.json(
      { error: "Couldn't create the knowledge base — please try again." },
      { status: 500 },
    );
  }
}
