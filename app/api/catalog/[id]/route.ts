import { NextResponse } from "next/server";
import {
  getTemplate,
  updateTemplate,
  deleteTemplate,
  updateTemplateBodySchema,
  toPublicTemplate,
  toPublicBuilderListing,
  countTemplateInstalls,
  getBuilderListingKnowledgeState,
  canUnpublish,
  BuilderSourceUnavailableError,
} from "@/lib/catalog/template-store";
import { agentosErrorResponse, AgentosError } from "@/lib/agents/builder";
import { getCurrentUser } from "@/lib/auth/context";
import { assertSafeUrl, UnsafeUrlError } from "@/lib/net/safe-fetch";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { SSRF_REJECTION_MESSAGE } from "@/lib/config/saas";
import { logError } from "@/lib/log/error";
import { validationFailedResponse } from "@/lib/api/validation";
import { KeyedLockUnavailableError } from "@/lib/db/keyed-lock";

function isPlatformAdmin(role: string): boolean {
  return role === "admin";
}

/**
 * GET /api/catalog/[id] — template detail.
 *
 * PLATFORM templates: platform admin only, + the install count (the
 * delete confirmation's "N workspaces have this installed" blast-radius
 * warning).
 *
 * BUILDER-origin listings: any signed-in member — the installer card's
 * surface. The response is the listing's public card copy plus the
 * three-state knowledge preview evaluated live (the source config's ref →
 * the deployment's capability signal → the source KB's shareable flag, the
 * same resolution the install will run): `copied` (name + doc count + the
 * embedding-key requirement), `empty` (name + the requirement — the
 * install creates an empty KB), or `none` (nothing exposed). An
 * INACTIVE listing answers 404 to members (it is not publicly visible
 * anymore); a listing whose source is gone answers 400 "no longer
 * available".
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;
  const template = await getTemplate(id);
  if (!template) {
    return NextResponse.json({ error: "Template not found" }, { status: 404 });
  }

  if (template.origin === "builder") {
    const limited = checkUserLimit(user.id, "agentRead");
    if (limited) return limited;
    if (!template.isActive) {
      return NextResponse.json({ error: "Template not found" }, { status: 404 });
    }
    try {
      // The server-derived takedown bit (#415) — canUnpublish VERBATIM,
      // computed once per request (the #384 canCurate pattern: one
      // predicate, two consumers — the unpublish route's gate and this
      // bit — no drift). Carried with the source AGENT id only when the
      // viewer holds an authority; a non-authority gets neither field.
      const canTakedown = await canUnpublish(template, user);
      const knowledge = await getBuilderListingKnowledgeState(template);
      return NextResponse.json({
        ...toPublicBuilderListing(template),
        knowledge,
        ...(canTakedown && template.sourceAgentId
          ? { canTakedown: true, sourceAgentId: template.sourceAgentId }
          : {}),
      });
    } catch (err) {
      if (err instanceof BuilderSourceUnavailableError) {
        return NextResponse.json({ error: err.message }, { status: 400 });
      }
      if (err instanceof AgentosError) {
        return agentosErrorResponse(err);
      }
      logError("[catalog] builder listing detail failed", err, {
        templateId: id,
      });
      return NextResponse.json(
        { error: "Couldn't load the listing — please try again." },
        { status: 500 },
      );
    }
  }

  if (!isPlatformAdmin(user.role)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const limited = checkUserLimit(user.id, "agentRead");
  if (limited) return limited;
  const installCount = await countTemplateInstalls(id);
  return NextResponse.json({ ...toPublicTemplate(template), installCount });
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!isPlatformAdmin(user.role)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const limited = checkUserLimit(user.id, "agentMutate");
  if (limited) return limited;

  const { id } = await params;
  const template = await getTemplate(id);
  if (!template) {
    return NextResponse.json({ error: "Template not found" }, { status: 404 });
  }
  if (template.origin === "builder") {
    // Builder-origin listings are managed by their author through the
    // builder publish routes — the catalog-admin form is platform-only.
    // updateTemplate's merged-row validation is platform-shaped anyway
    // (endpoint is a required URL), so a builder row must never reach it.
    return NextResponse.json(
      {
        error:
          "This listing is managed by its author — platform admins can't edit it here.",
        code: "BUILDER_MANAGED",
      },
      { status: 400 },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = updateTemplateBodySchema.safeParse(body);
  if (!parsed.success) {
    return validationFailedResponse(parsed.error);
  }

  // SSRF guard: only when the endpoint is being changed (same rule as
  // agent PATCH — editing other fields never re-triggers the guard).
  if (parsed.data.endpoint !== undefined) {
    try {
      await assertSafeUrl(parsed.data.endpoint);
    } catch (err) {
      if (err instanceof UnsafeUrlError) {
        return NextResponse.json({ error: SSRF_REJECTION_MESSAGE }, { status: 400 });
      }
      throw err;
    }
  }

  try {
    const updated = await updateTemplate(id, parsed.data);
    if (!updated) {
      return NextResponse.json({ error: "Template not found" }, { status: 404 });
    }
    return NextResponse.json(toPublicTemplate(updated));
  } catch (err) {
    if ((err as { code?: string }).code === "23505") {
      return NextResponse.json(
        { error: "A template with that slug already exists." },
        { status: 409 },
      );
    }
    // The lock's bounded-wait failure (waiter timeout / queue cap, #153)
    // is retryable contention, not a server fault — 503 with the same
    // "please try again" copy, never the generic 500.
    if (err instanceof KeyedLockUnavailableError) {
      return NextResponse.json(
        { error: "Couldn't update the template — please try again." },
        { status: 503 },
      );
    }
    logError("[catalog] update failed", err, {
      templateId: id,
    });
    return NextResponse.json(
      { error: "Couldn't update the template — please try again." },
      { status: 500 },
    );
  }
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!isPlatformAdmin(user.role)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const limited = checkUserLimit(user.id, "agentMutate");
  if (limited) return limited;

  const { id } = await params;
  const template = await getTemplate(id);
  if (!template) {
    return NextResponse.json({ error: "Template not found" }, { status: 404 });
  }
  if (template.origin === "builder") {
    // Builder-origin listings can't be platform-deleted: the platform
    // delete tombstones installed copies ("Removed by the publisher" —
    // managed-plugin semantics), which is wrong for builder installs
    // (their rows are never tombstoned, though runs 402 while the
    // listing is unpublished). Builder listing
    // lifecycle is unpublish (reversible, three authorities) + the
    // auto-unpublish on the author deleting their agent; irreversible
    // removal is moderation territory (#415).
    return NextResponse.json(
      {
        error:
          "This listing is managed by its author — platform admins can't delete it here.",
        code: "BUILDER_MANAGED",
      },
      { status: 400 },
    );
  }
  const ok = await deleteTemplate(id);
  if (!ok) {
    return NextResponse.json({ error: "Template not found" }, { status: 404 });
  }
  // Installed copies are deliberately NOT deleted — they belong to the
  // orgs that installed them (see countTemplateInstalls for the UI's
  // blast-radius warning before this fires).
  return new NextResponse(null, { status: 204 });
}
