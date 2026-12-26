/**
 * Builder publish routes — GET / POST / PATCH / DELETE on
 * /api/agents/builder/[id]/publish.
 *
 * GET is the publish STATE read (#414): `{ listing: <public listing
 * | null> }` — the read that lets a surface render the
 * publish/unpublish affordance per listing state without a listing-id
 * handle ever reaching the UI (the route is addressed by the AGENT id,
 * the publish subresource). Gated to the AUTHOR OR THE ORG'S MANAGERS
 * (#502): `authorUserId === user.id || canManageAgents(user)` — the
 * widening admits the same set the standard `/api/agents/[id]` DELETE
 * admits, because the
 * read exists to warn a deleter about the installer blast radius before
 * they trigger it, and an org admin deleting a member's published agent
 * is exactly when that warning matters most (the deleter didn't publish
 * the listing). Publication itself stays with the author: POST and
 * PATCH keep the strict author gate (admins govern listings via
 * unpublish/takedown, never publication or copy edits), and a plain
 * member peer / outsider still learns nothing (403 / no-oracle 404).
 *
 * Publish (POST) creates the builder-origin catalog listing that
 * live-tracks this agent (migration 0019). Gate: THE AUTHOR ONLY —
 * `authorUserId === user.id`, the exact predicate builder PATCH/DELETE
 * uses ("no admin override; the plan keeps builder agents under their
 * creator's control"). Org admins get governance via unpublish/takedown,
 * never publication. Installed copies are refused outright (#457): the
 * seal (`sourceTemplateId`) answers 400 AGENT_BUILDER_MANAGED after the
 * gates — installs stamp the installer as the copy's author, so the
 * author gate alone would let a sealed recipe be minted into a live
 * listing under the installer's name; the sync route stays the copy's
 * only sanctioned channel.
 *
 * Unpublish (DELETE) is the reversible kill switch with THREE authorities
 * (canUnpublish in lib/catalog/template-store.ts): the author (ownership),
 * the platform admin (moderation), an admin of the listing's
 * author_org_id (governance — the org's name is on the listing). It sets
 * the catalog's existing unpublished-status machinery (is_active = FALSE —
 * installed copies 402 AGENT_UNPUBLISHED until re-published, history stays
 * viewable) and never touches installed copies (the rows are never
 * tombstoned). The author re-publishes via POST.
 *
 * Edit listing copy (PATCH, #431) — the author-only update of the card
 * copy (name/tagline/description/icon) on the EXISTING listing row,
 * applied in place: slug immutable (the public /catalog#slug anchor),
 * is_active untouched (live-tracking governs CONFIG, not copy — a
 * one-word tagline fix must never impose the unpublish pause on every
 * installer's agent), updated_at bumps. Same body schema as POST
 * (builderPublishBodySchema). The card name is listing metadata: the
 * agent's own row is never written here (card copy vs config). 404 with
 * the same no-existence-oracle wording as DELETE when no listing exists.
 *
 * The route is addressed by the AGENT id (the publish subresource of the
 * builder agent), not by listing id: the author-side surface is the agent,
 * the unpublish authorities are evaluated on the listing resolved from
 * `source_agent_id`, and no listing-id handle ever needs to reach the
 * author's UI. Unpublish does NOT gate on the agent through the caller's
 * org — a platform admin's active org doesn't contain the author's agent,
 * and the listing row is the resource the three authorities are evaluated
 * against (#439: it only compares orgs when the caller's org DOES hold an
 * agent with the addressed id — a cross-org collision reads as no-listing
 * instead of riding the foreign listing's authorities).
 *
 * No SSRF guard: nothing here accepts a backend URL (the card copy is
 * name/tagline/description/icon; the listing's endpoint column is a
 * platform-model concept builder rows never set).
 */
import { catalogMcpEligibility } from "@/lib/catalog/mcp-publication";
import { NextResponse } from "next/server";
import { getAgent } from "@/lib/agents/agent-store";
import {
  getAgentosComponent,
  getAgentosCurrentConfig,
  fetchAgentosModels,
  knowledgeRefOf,
  resolveBuilderModel,
  BuilderValidationError,
  agentosErrorResponse,
} from "@/lib/agents/builder";
import {
  builderPublishBodySchema,
  publishBuilderTemplate,
  unpublishBuilderTemplate,
  updateBuilderTemplate,
  getBuilderTemplateBySourceAgentId,
  isListingForOrg,
  canUnpublish,
  toPublicBuilderListing,
} from "@/lib/catalog/template-store";
import { getCurrentUser, canManageAgents } from "@/lib/auth/context";
import { getKnowledgeBaseByStorageKey } from "@/lib/agents/kb-store";
import type { AgentTemplate } from "@/lib/catalog/catalog.config";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { logError } from "@/lib/log/error";
import { validationFailedResponse } from "@/lib/api/validation";

function toAuthorListing(listing: AgentTemplate) {
  return {
    ...toPublicBuilderListing(listing),
    ...(listing.sharedKnowledgeBaseId ? { sharedKnowledgeBaseId: listing.sharedKnowledgeBaseId } : {}),
  };
}

async function validateKnowledgeSharing(
  kbId: string | null | undefined,
  config: Record<string, unknown> | undefined,
  orgId: string,
  authorId: string,
) {
  if (!kbId) return null;
  const ref = config && knowledgeRefOf(config);
  const kb = ref ? await getKnowledgeBaseByStorageKey(ref.name, orgId) : null;
  if (kb?.id !== kbId || kb.createdBy !== authorId || kb.knowledgeLocked) {
    return NextResponse.json(
      { error: "You can only share documents from the currently attached knowledge base you own. Reopen the listing to check its attachment." },
      { status: 409 },
    );
  }
  return null;
}

/**
 * GET — the publish state: `{ listing: <PublicBuilderListing|null> }`.
 * Null = the agent has never been published; an unpublished-but-existing
 * listing reports `isActive: false` (the re-publish case — the row still
 * holds the author's card copy). The cheap one-query read behind the
 * /agents rows' publish affordance (#414) AND the delete confirm's
 * installer blast-radius line (#432): the gate is the AUTHOR OR THE ORG'S
 * MANAGERS (#502) — `canManageAgents`, the exact predicate the standard
 * `/api/agents/[id]` DELETE admits, so whoever can already trigger the
 * delete cascade can see what it will do to installers. Publication
 * (POST/PATCH) stays author-only; the `agentRead` bucket rides like the
 * section's other state reads.
 */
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
  const existing = await getAgent(id, user.orgId);
  if (!existing) {
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }
  // Builder-origin state only; non-builder agents are not addressable
  // here at all (same 404/403 posture as POST — a non-manager learns
  // nothing).
  if (existing.origin !== "builder" || !existing.remoteAgentId) {
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }
  // Author OR org-manager (#502) — the DELETE route's own gate, so the
  // read answers for exactly the set that can already delete the row and
  // trigger the #481 installer cascade. A plain member peer still gets
  // 403 (the widening must not leak listing state to non-managers), and
  // an outsider never resolves the row at all (the 404 above).
  if (
    existing.authorUserId !== user.id &&
    !(await canManageAgents(user))
  ) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  let listing;
  let blockedMcpServers: string[];
  let catalogTokenServers: string[];
  try {
    const [currentListing, [eligibility]] = await Promise.all([
      getBuilderTemplateBySourceAgentId(id),
      catalogMcpEligibility([{ orgId: existing.orgId, connectors: existing.requirements?.connectors ?? [] }]),
    ]);
    listing = currentListing;
    blockedMcpServers = eligibility.blocked;
    catalogTokenServers = existing.authorUserId === user.id
      ? eligibility.approved.filter(({ authMode }) => authMode === "bearer").map(({ name }) => name)
      : [];
  } catch (err) {
    logError("[builder] publish state read failed", err, {
      agentId: id,
      orgId: user.orgId,
    });
    return NextResponse.json(
      { error: "Couldn't load the publish state — please try again." },
      { status: 500 },
    );
  }
  // #439: the lookup is global by source_agent_id — a cross-org agent-id
  // collision must read as this org's never-published shape.
  if (listing && !isListingForOrg(listing, existing.orgId)) {
    listing = null;
  }
  return NextResponse.json({
    ...(blockedMcpServers.length && { blockedMcpServers }),
    ...(catalogTokenServers.length && { catalogTokenServers }),
    listing: listing
      ? (existing.authorUserId === user.id ? toAuthorListing(listing) : toPublicBuilderListing(listing))
      : null,
  });
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const limited = checkUserLimit(user.id, "agentMutate");
  if (limited) return limited;

  const { id } = await params;
  const existing = await getAgent(id, user.orgId);
  if (!existing) {
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }
  // Author-only publish; non-builder agents are not addressable here at
  // all (404, not 403 — no existence oracle for foreign rows).
  if (existing.origin !== "builder" || !existing.remoteAgentId) {
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }
  if (existing.authorUserId !== user.id) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  // Sealed installs (#442, #457): a row stamped with source_template_id is
  // an installed copy — its recipe is the listing author's, and POST would
  // mint a LIVE listing carrying that recipe under the installer's name,
  // outside the original author's governance (their unpublish can't reach
  // it, the plan gates don't ride along, the sync lineage re-roots).
  // Installs stamp author_user_id = the installer, so the author gate
  // above passes them by construction — only this seal stands in the way.
  // An installed copy never owns a listing; the sync route is its only
  // sanctioned channel.
  if (existing.sourceTemplateId) {
    return NextResponse.json(
      {
        error:
          "This agent was installed from the agent catalog and its recipe is sealed — an installed copy can't be published as a listing. The recipe belongs to its original author; updates arrive only through the listing's sync.",
        code: "AGENT_BUILDER_MANAGED",
      },
      { status: 400 },
    );
  }

  // #439: the store's alreadyPublished check resolves the listing
  // globally by source_agent_id — a cross-org agent-id collision would
  // leak the foreign listing's name/slug in the 409 copy (or reactivate
  // its row). The mismatch answers POST's no-existence-oracle posture
  // instead of reaching the store. The pre-check races the store's own
  // re-resolve by design: a foreign listing created inside that window
  // is an accepted residual (closing it fully needs store-level
  // scoping, declined for this fix — the collision itself is
  // astronomically unlikely).
  let colliding;
  try {
    colliding = await getBuilderTemplateBySourceAgentId(id);
  } catch (err) {
    logError("[builder] publish state read failed", err, {
      agentId: id,
      orgId: user.orgId,
    });
    return NextResponse.json(
      { error: "Couldn't publish the agent — please try again." },
      { status: 500 },
    );
  }
  if (colliding && !isListingForOrg(colliding, existing.orgId)) {
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = builderPublishBodySchema.safeParse(body);
  if (!parsed.success) {
    return validationFailedResponse(parsed.error);
  }

  // Publishable state — the same bar as create: the agent's current
  // config must RESOLVE (model still in the platform catalog, instructions
  // non-empty). The AgentOS is run truth for both, so this reads the live
  // component + config rather than trusting the local snapshot. Failures
  // are 409 with actionable copy (fix it in the agent builder) — a
  // platform UNREACHABILITY is not a state problem and stays 502/503.
  let component;
  try {
    component = await getAgentosComponent(existing.remoteAgentId);
  } catch (err) {
    return agentosErrorResponse(err);
  }
  if (component.deleted_at) {
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }

  let models, currentConfig;
  try {
    [models, currentConfig] = await Promise.all([
      fetchAgentosModels(),
      getAgentosCurrentConfig(existing.remoteAgentId),
    ]);
  } catch (err) {
    return agentosErrorResponse(err);
  }

  if (!existing.requirements) {
    return NextResponse.json(
      {
        error:
          "This agent's saved configuration is incomplete — re-save it in the agent builder before publishing.",
      },
      { status: 409 },
    );
  }
  try {
    resolveBuilderModel(existing.requirements.model, models);
  } catch (err) {
    if (err instanceof BuilderValidationError) {
      return NextResponse.json(
        {
          error:
            "This agent's model is no longer available — pick a model in the agent builder, then publish.",
        },
        { status: 409 },
      );
    }
    throw err;
  }
  const entries = currentConfig?.instructions;
  const instructions =
    Array.isArray(entries) && entries.length > 0 ? entries.join("\n") : "";
  if (!instructions.trim()) {
    return NextResponse.json(
      {
        error:
          "This agent has no instructions — add a system prompt in the agent builder before publishing.",
      },
      { status: 409 },
    );
  }

  try {
    const [{ blocked: blockedMcpServers }] = await catalogMcpEligibility([
      { orgId: existing.orgId, connectors: existing.requirements?.connectors ?? [] },
    ]);
    if (blockedMcpServers.length) {
      return NextResponse.json({
        code: "CATALOG_MCP_NOT_APPROVED",
        error: "Catalog agents can only use platform-approved MCP servers. Replace or remove the listed servers in the agent editor before publishing.",
        blockedMcpServers,
      }, { status: 409 });
    }

    const configured = Array.isArray(currentConfig?.connectors) ? currentConfig.connectors : [];
    const saved = new Set(existing.requirements.connectors.map(({ id }) => id));
    if (configured.some((id) => typeof id !== "string" || !saved.has(id))) {
      return NextResponse.json({
        error: "This agent’s MCP setup has changed. Save the agent in the editor before publishing.",
      }, { status: 409 });
    }

    const sharingError = await validateKnowledgeSharing(parsed.data.sharedKnowledgeBaseId, currentConfig, user.orgId, user.id);
    if (sharingError) return sharingError;
    const result = await publishBuilderTemplate({
      sourceAgentId: id,
      authorUserId: user.id,
      authorOrgId: user.orgId,
      card: parsed.data,
    });
    if (result.status === "alreadyPublished") {
      // Documented choice (#416): re-publishing an agent whose listing is
      // LIVE is a 409 naming the existing listing — not a silent 200
      // no-op. The author may genuinely not know a listing is live
      // (a concurrent publish, a stale client), and the response names
      // where it lives so the UI can route there. Re-publishing after an
      // UNPUBLISH is the separate, documented 200 "republished" path
      // (reactivates + applies the submitted card copy).
      return NextResponse.json(
        {
          error: `This agent is already published as "${result.listing.name}" (/catalog#${result.listing.slug}). Use Edit listing to change its card copy — the slug stays as first published.`,
          listing: toAuthorListing(result.listing),
        },
        { status: 409 },
      );
    }
    return NextResponse.json(toAuthorListing(result.listing), {
      status: result.status === "created" ? 201 : 200,
    });
  } catch (err) {
    logError("[builder] publish failed", err, {
      agentId: id,
      orgId: user.orgId,
    });
    return NextResponse.json(
      { error: "Couldn't publish the agent — please try again." },
      { status: 500 },
    );
  }
}

/**
 * PATCH — the author edits the LIVE listing's card copy (#431): same
 * body schema as POST, applied to the existing row IN PLACE by
 * updateBuilderTemplate (slug immutable, is_active untouched,
 * updated_at bumps). Same author-only gate + 403/404 posture as POST —
 * a non-builder or foreign agent is 404 (no existence oracle), a
 * non-author 403 (no admin override, exactly as POST). No listing →
 * the DELETE wording ("This agent has no published listing." — same
 * no-existence-oracle line, so a non-author can't distinguish either).
 * An INSTALLED copy also answers that 404 rather than the #457 seal
 * 400 POST gives: PATCH can edit only a pre-existing listing, never
 * mint one, so it cannot launder — the seal belongs to the channel
 * that creates listings, and "no published listing" is literally true
 * of a copy.
 * Deliberately NO publishability re-check (the config-resolution gate
 * is POST's create/re-publish bar): editing copy doesn't re-run it.
 * The card name is listing metadata — the source agent's row is never
 * written here.
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const limited = checkUserLimit(user.id, "agentMutate");
  if (limited) return limited;

  const { id } = await params;
  const existing = await getAgent(id, user.orgId);
  if (!existing) {
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }
  // Author-only edit; non-builder agents are not addressable here at
  // all (same 404/403 posture as POST — a non-author learns nothing).
  if (existing.origin !== "builder" || !existing.remoteAgentId) {
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }
  if (existing.authorUserId !== user.id) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = builderPublishBodySchema.safeParse(body);
  if (!parsed.success) {
    return validationFailedResponse(parsed.error);
  }

  try {
    // #439: the update writes by source_agent_id alone — a cross-org
    // agent-id collision must read as this handler's no-listing posture,
    // never touch a foreign-org listing's copy.
    const listing = await getBuilderTemplateBySourceAgentId(id);
    if (!listing || !isListingForOrg(listing, existing.orgId)) {
      return NextResponse.json(
        { error: "This agent has no published listing." },
        { status: 404 },
      );
    }
    if (parsed.data.sharedKnowledgeBaseId) {
      let config;
      try {
        config = await getAgentosCurrentConfig(existing.remoteAgentId);
      } catch (err) {
        return agentosErrorResponse(err);
      }
      const sharingError = await validateKnowledgeSharing(parsed.data.sharedKnowledgeBaseId, config, user.orgId, user.id);
      if (sharingError) return sharingError;
    }
    const updated = await updateBuilderTemplate(id, parsed.data);
    if (!updated) {
      return NextResponse.json(
        { error: "This agent has no published listing." },
        { status: 404 },
      );
    }
    return NextResponse.json(toAuthorListing(updated));
  } catch (err) {
    logError("[builder] listing update failed", err, {
      agentId: id,
      orgId: user.orgId,
    });
    return NextResponse.json(
      { error: "Couldn't update the listing — please try again." },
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

  const limited = checkUserLimit(user.id, "agentMutate");
  if (limited) return limited;

  const { id } = await params;
  // The listing is the resource; the authorities are evaluated on it. No
  // listing and failed-authority answer IDENTICALLY (404, no existence
  // oracle): an unrelated actor learns nothing about the listing.
  let listing;
  try {
    listing = await getBuilderTemplateBySourceAgentId(id);
  } catch (err) {
    logError("[builder] publish state read failed", err, {
      agentId: id,
      orgId: user.orgId,
    });
    return NextResponse.json(
      { error: "Couldn't load the publish state — please try again." },
      { status: 500 },
    );
  }
  if (!listing) {
    return NextResponse.json(
      { error: "This agent has no published listing." },
      { status: 404 },
    );
  }
  // #439: the listing is resolved globally by source_agent_id. When the
  // caller's org DOES hold an agent with the addressed id, the listing
  // must be that agent's — a cross-org collision answers the same 404.
  // An org without the agent (the platform admin's takedown path — their
  // active org doesn't contain the author's agent) falls through to the
  // listing-side authorities unchanged.
  const addressed = await getAgent(id, user.orgId);
  if (addressed && !isListingForOrg(listing, addressed.orgId)) {
    return NextResponse.json(
      { error: "This agent has no published listing." },
      { status: 404 },
    );
  }
  if (!(await canUnpublish(listing, user))) {
    return NextResponse.json(
      { error: "This agent has no published listing." },
      { status: 404 },
    );
  }

  try {
    // The actor rides along for the report queue's bookkeeping (#415): a
    // successful takedown auto-resolves the listing's open reports as
    // 'taken_down', stamped with whoever flipped the switch.
    const unpublished = await unpublishBuilderTemplate(id, {
      actorUserId: user.id,
    });
    if (!unpublished) {
      // The listing vanished between the read and the flip (nothing in
      // this codebase deletes listing rows, but stay honest) — same 404.
      return NextResponse.json(
        { error: "This agent has no published listing." },
        { status: 404 },
      );
    }
    return NextResponse.json({
      ok: true,
      listing: unpublished.authorUserId === user.id ? toAuthorListing(unpublished) : toPublicBuilderListing(unpublished),
    });
  } catch (err) {
    logError("[builder] unpublish failed", err, {
      agentId: id,
      orgId: user.orgId,
    });
    return NextResponse.json(
      { error: "Couldn't unpublish the listing — please try again." },
      { status: 500 },
    );
  }
}
