/**
 * Builder agent update/delete route — PATCH + DELETE /api/agents/builder/[id].
 *
 * Author-only (authorUserId === user.id — no admin override; the plan keeps
 * builder agents under their creator's control). Members can READ via the
 * org's GET /api/agents; only the author can edit or delete.
 *
 * PATCH is two-phase (local row first, AgentOS second) with a compensating
 * revert when the AgentOS half fails, so the local projection never leads
 * the AgentOS. Config changes (instructions/model/tools) publish a new
 * component version guarded with the component's current_version; a 409
 * from the AgentOS means a concurrent edit landed first.
 */
import { NextResponse } from "next/server";
import {
  getAgent,
  updateAgent,
  deleteAgent,
  stampAgentComponentVersion,
  toPublicAgent,
} from "@/lib/agents/agent-store";
import {
  builderUpdateBodySchema,
  buildComponentConfig,
  buildRequirements,
  type AgentosModel,
  fetchAgentosModels,
  fetchBuilderTools,
  fetchKnowledgeConfig,
  getAgentosComponent,
  getAgentosCurrentConfig,
  resolveBuilderModel,
  updateAgentosComponentMeta,
  updateAgentosConfig,
  deleteAgentosComponent,
  deriveRequirementsFromConfig,
  knowledgeRefOf,
  AgentosError,
  BuilderValidationError,
} from "@/lib/agents/builder";
import type { AgentRequirements } from "@/lib/agents/agents.config";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import {
  getConnectorsByIds,
  getConnectorsByNames,
  listConnectors,
} from "@/lib/connectors/connector-store";
import { ensurePlatformConnectors } from "@/lib/connectors/platform-sync";
import type { UpdateBuilderAgentInput } from "@/lib/agents/agent-store";
import { agentosErrorResponse } from "@/lib/agents/builder";
import { logError } from "@/lib/log/error";
import { validationFailedResponse } from "@/lib/api/validation";
import {
  unpublishBuilderTemplate,
  getBuilderTemplateBySourceAgentId,
  isListingForOrg,
} from "@/lib/catalog/template-store";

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
  // Author-only edits; non-builder agents are not addressable here at all.
  if (existing.origin !== "builder" || !existing.remoteAgentId) {
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }
  if (existing.authorUserId !== user.id) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  // Sealed installs (#442): a row stamped with source_template_id is an
  // installed copy — the recipe is the listing author's, and the sync
  // route (POST /api/agents/builder/[id]/sync) is the ONLY sanctioned
  // config writer. Installs stamp author_user_id = the installer, so the
  // author gate above passes them by construction: without this check a
  // direct API caller could rewrite the sealed recipe and publish it to
  // their copy. Removal is not sealed — the agents page's standard-route
  // DELETE still works.
  if (existing.sourceTemplateId) {
    return NextResponse.json(
      {
        error:
          "This agent was installed from the agent catalog and its recipe is sealed — updates arrive only through the listing's sync. Remove it from your workspace instead if you no longer want it.",
        code: "AGENT_BUILDER_MANAGED",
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
  const parsed = builderUpdateBodySchema.safeParse(body);
  if (!parsed.success) {
    return validationFailedResponse(parsed.error);
  }
  const patch = parsed.data;

  // Guard source for both AgentOS writes — one GET before any writes.
  // SAFE to reuse one version across both writes: agno's component meta
  // PATCH (name/description) does NOT bump the version — only config
  // publishes create versions. If an agno upgrade ever changes that, the
  // second write 409s and the compensating revert below silently discards
  // the user's edit — re-fetch the component between the writes in that
  // case. (Verified against agno's components router at the spike.)
  let component;
  try {
    component = await getAgentosComponent(existing.remoteAgentId);
  } catch (err) {
    return agentosErrorResponse(err);
  }
  if (component.deleted_at) {
    return NextResponse.json(
      { error: "Agent not found" },
      { status: 404 },
    );
  }

  const metaChanged = patch.name !== undefined || patch.description !== undefined;
  const configChanged =
    patch.instructions !== undefined ||
    patch.model !== undefined ||
    patch.tools !== undefined ||
    patch.connectors !== undefined;

  // Resolve the next local-row values (the compensating revert needs the
  // existing ones regardless).
  const nextLocal = {
    name: patch.name ?? existing.name,
    description: patch.description ?? existing.description,
  };
  let nextRequirements = existing.requirements;
  let nextConfig: Record<string, unknown> | undefined;
  // The effective connector set (resolved rows) — used for the
  // belt-and-braces registry re-upsert at publish time. Empty unless the
  // patch changed the config.
  let referencedConnectors: Array<{ id: string; url: string; name: string }> = [];

  if (configChanged) {
    // The current config is read on EVERY config-publishing PATCH: the
    // knowledge ref lives ONLY in the stored config (run truth — the
    // local snapshot carries the embedding contract, never the corpus
    // name) and must be carried through VERBATIM, or every unrelated
    // edit would silently detach the corpus — or, worse since explicit
    // attachment, re-point the agent at a corpus its KB row doesn't name
    // (a derivation from the component id is wrong for KB-scoped storage
    // keys). The instructions fallback below reuses this same read.
    let currentConfig: Record<string, unknown> | undefined;
    try {
      currentConfig = await getAgentosCurrentConfig(existing.remoteAgentId);
    } catch (err) {
      return agentosErrorResponse(err);
    }
    const knowledgeRef = knowledgeRefOf(currentConfig ?? {});

    // Config changes re-derive platformTier from the catalog + tool
    // parameters from the registry (same trust posture as create).
    let models, platformTools;
    try {
      [models, platformTools] = await Promise.all([
        fetchAgentosModels(),
        fetchBuilderTools(),
      ]);
    } catch (err) {
      return agentosErrorResponse(err);
    }

    // Model/tools/connectors replace wholesale when present; instructions
    // must come from the current config when not patched (it is not stored
    // locally — only the AgentOS component config holds it).
    let resolvedInstructions: string;
    if (patch.instructions === undefined) {
      // The read above already fetched the config — no second roundtrip.
      const currentEntries = currentConfig?.instructions;
      // An empty instructions array is as unusable as a missing one —
      // builder agents always carry a system prompt (min 1 char at create).
      const currentInstructions =
        Array.isArray(currentEntries) && currentEntries.length > 0
          ? currentEntries.join("\n")
          : undefined;
      if (currentInstructions === undefined) {
        return NextResponse.json(
          { error: "Cannot update the agent without its current instructions." },
          { status: 409 },
        );
      }
      resolvedInstructions = currentInstructions;
    } else {
      resolvedInstructions = patch.instructions;
    }

    // Model resolution against the catalog — client input, so a 400 (not a
    // 500) on an unknown model. This also covers the unpatched-model path:
    // if the agent's stored model has since left the catalog, a config
    // patch can't proceed without re-resolving it.
    let model: AgentosModel;
    try {
      if (patch.model) {
        model = resolveBuilderModel(patch.model, models);
      } else if (existing.requirements) {
        model = resolveBuilderModel(existing.requirements.model, models);
      } else {
        // No snapshot to re-resolve from — the config can't be rebuilt.
        // The row predates the snapshot column; ask the author to re-save
        // the model with the patch.
        return NextResponse.json(
          { error: "This agent's saved model could not be resolved — pick a model in this update and try again." },
          { status: 409 },
        );
      }
    } catch (err) {
      if (err instanceof BuilderValidationError) {
        return NextResponse.json({ error: err.message }, { status: 400 });
      }
      throw err;
    }

    // A snapshot-less row can only be config-patched with a FULL config
    // (model + tools + connectors): anything left unpatched can't be
    // re-derived, and defaulting it to [] would publish a config that
    // silently drops the agent's real tools/connectors — the same rule
    // the model 409 above applies to the model half. Unreachable through
    // the app (every builder create writes a snapshot); this guards
    // hand-edited rows and future create paths.
    if (
      !existing.requirements &&
      (patch.tools === undefined || patch.connectors === undefined)
    ) {
      return NextResponse.json(
        {
          error:
            "This agent's saved configuration is incomplete — include its model, tools, and connectors in this update.",
        },
        { status: 409 },
      );
    }
    // Reaching here with no snapshot means the patch supplied the full
    // config — the `?? []` fallbacks can no longer fire.
    const tools = patch.tools ?? existing.requirements?.tools.map((t) => ({ name: t.name })) ?? [];

    // Effective connector refs. Two sources with different shapes: a
    // PATCHED connector list arrives as org-facing NAMES (resolve against
    // the org's store); a preserved list comes from the snapshot as
    // {id, name} pairs and is verified BY ID — a deleted-and-recreated
    // connector keeps its name but gets a NEW id, and the stored config
    // declares the old one. Silently delivering the new connector's token
    // under the preserved name would publish a config the dispatcher
    // refuses at run time; blocking the update makes the re-link
    // explicit.
    let connectorRefs: Array<{ id: string; name: string }> = [];
    if (patch.connectors !== undefined) {
      const orgConnectors = await getConnectorsByNames(user.orgId, patch.connectors);
      const missing = patch.connectors.filter((name) => !orgConnectors.has(name));
      if (missing.length) {
        return NextResponse.json(
          { error: `Unknown connector${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}` },
          { status: 400 },
        );
      }
      connectorRefs = patch.connectors.map((name) => {
        const row = orgConnectors.get(name)!;
        return { id: row.id, name: row.name };
      });
      referencedConnectors = patch.connectors.map((name) => {
        const row = orgConnectors.get(name)!;
        return { id: row.id, url: row.url, name: row.name };
      });
    } else {
      const preserved = existing.requirements?.connectors ?? [];
      const orgConnectors = await getConnectorsByIds(
        user.orgId,
        preserved.map((c) => c.id),
      );
      const missing = preserved.filter((c) => !orgConnectors.has(c.id));
      if (missing.length) {
        return NextResponse.json(
          {
            error: `This agent's ${missing.map((c) => c.name).join(" and ")} connector${missing.length > 1 ? "s were" : " was"} deleted or re-created since it was saved — include connectors in this update to re-link ${missing.length > 1 ? "them" : "it"}.`,
          },
          { status: 409 },
        );
      }
      connectorRefs = preserved;
      referencedConnectors = preserved.map((c) => {
        const row = orgConnectors.get(c.id)!;
        return { id: row.id, url: row.url, name: row.name };
      });
    }
    const connectorIds = referencedConnectors.map((row) => row.id);

    const spec = {
      name: nextLocal.name,
      instructions: resolvedInstructions,
      tools,
      connectors: connectorRefs,
    };
    // Knowledge ref preservation: the ref read from the current config
    // rides the published config verbatim, and the snapshot keeps its
    // embedding contract exactly while the ref is present. The config is
    // the authority: a ref it no longer carries means the snapshot's
    // contract goes with it (one consistent detach). A ref carried without
    // a local contract — the crash-window divergence (snapshot write
    // landed, publish didn't) — keeps the ref (run truth) AND re-freezes
    // the contract from the capability signal, so the run gate regains its
    // key demand; the read fails the PATCH the same way the config read
    // above it does (the publish it precedes needs the same service).
    let knowledge = knowledgeRef ? existing.requirements?.knowledge : undefined;
    if (knowledgeRef && !knowledge) {
      let signal;
      try {
        signal = await fetchKnowledgeConfig();
      } catch (err) {
        return agentosErrorResponse(err);
      }
      if (signal.enabled) {
        knowledge = { provider: signal.provider, model: signal.model };
      }
    }
    try {
      nextConfig = buildComponentConfig(
        existing.remoteAgentId,
        { ...spec, connectorIds, ...(knowledgeRef ? { knowledgeRef } : {}) },
        model,
        platformTools,
      );
      // Same tool validation as buildComponentConfig — guarded too so a
      // stale tool name can never escape as a raw 500.
      nextRequirements = buildRequirements(
        { ...spec, ...(knowledge ? { knowledge } : {}) },
        model,
        platformTools,
      );
    } catch (err) {
      if (err instanceof BuilderValidationError) {
        return NextResponse.json({ error: err.message }, { status: 400 });
      }
      throw err;
    }
  }

  // 1) Local row first, with a compensating revert below if the AgentOS
  //    half fails (the local projection never leads the AgentOS).
  let updated;
  try {
    updated = await updateAgent(
      id,
      {
        name: nextLocal.name,
        description: nextLocal.description,
        ...(nextRequirements ? { requirements: nextRequirements } : {}),
      },
      user.orgId,
    );
  } catch (err) {
    // Same guard as the create route — a zod failure on a merged legacy
    // row or a transient DB error must not escape as a raw stack-trace 500.
    logError("[builder] local update failed", err, {
      agentId: id,
      orgId: user.orgId,
    });
    return NextResponse.json(
      { error: "Couldn't update the agent — please try again." },
      { status: 500 },
    );
  }
  if (!updated) {
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }

  let metaApplied = false;
  try {
    if (metaChanged) {
      await updateAgentosComponentMeta(
        existing.remoteAgentId,
        {
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.description !== undefined ? { description: patch.description } : {}),
        },
        component.current_version ?? 0,
      );
      metaApplied = true;
    }
    if (configChanged && nextConfig) {
      // Belt-and-braces connector registration (same rationale as the
      // create route): re-upsert the effective connector set so a
      // restored/wiped platform database can't leave the published config
      // referencing ids the registry lost. Idempotent; a failure
      // compensates like any other platform failure below.
      if (referencedConnectors.length) {
        await ensurePlatformConnectors(referencedConnectors);
      }
      await updateAgentosConfig(
        existing.remoteAgentId,
        nextConfig,
        component.current_version ?? 0,
      );
    }
  } catch (err) {
    // Compensating revert — restore ONLY the fields this PATCH actually
    // wrote locally. A wholesale revert to the pre-patch snapshot would
    // also clobber fields this request never touched (e.g. a concurrent
    // meta edit landing between our read and our revert).
    //
    // Runs on a 409 too: the AgentOS write was refused, so the local row
    // currently LEADS the AgentOS — restoring our pre-patch values
    // re-converges the projection for any concurrent edit to a disjoint
    // field. A concurrent edit to the SAME field diverges either way
    // (the retry-after-reload path fixes it); reverting is never worse.
    // Restore ONLY the fields this PATCH actually wrote. requirements is
    // restored from the platform's CURRENT config when it can be
    // re-derived: a 409 means a concurrent edit won the version race and
    // the platform now serves THEIR config — restoring the pre-patch
    // snapshot would leave the projection describing a config that no
    // longer exists (stale model binding → the run gate gates the wrong
    // credential). When re-derivation fails (platform unreachable, odd
    // shape), fall back to the pre-patch snapshot — null included for a
    // snapshot-less row, which keeps the projection from leading the
    // AgentOS and the amber banner pointing at the truth.
    const revert: UpdateBuilderAgentInput = {};
    if (patch.name !== undefined) revert.name = existing.name;
    if (patch.description !== undefined) revert.description = existing.description;
    if (configChanged) {
      // The platform is the truth about the current config — a 409 means
      // a concurrent editor's config is what it now serves. Re-derive the
      // snapshot from it; on any failure fall back to the pre-patch
      // snapshot below.
      let rederived: AgentRequirements | null = null;
      if (existing.remoteAgentId) {
        try {
          // Catalogs are re-fetched here (the main flow's copies are
          // block-scoped): on a 409 the concurrent editor may have also
          // changed what models/tools exist, and this is a failure path —
          // one extra round trip is the right price for a correct revert.
          const [currentConfig, models, tools, connectors] = await Promise.all([
            getAgentosCurrentConfig(existing.remoteAgentId),
            fetchAgentosModels(),
            fetchBuilderTools(),
            listConnectors(user.orgId),
          ]);
          rederived = deriveRequirementsFromConfig(
            currentConfig,
            models,
            tools,
            new Map(connectors.map((c) => [c.id, c.name] as const)),
            // The knowledge contract rides the snapshot: when the
            // platform's current config references the corpus, the
            // re-derived snapshot must carry the embedding contract (a
            // ref without it refuses the derivation — the fallback
            // below then preserves the pre-patch snapshot, which is
            // exactly the "pre-patch shape intact" contract).
            existing.requirements?.knowledge,
          );
        } catch (err) {
          logError(
            "[builder] snapshot re-derivation skipped (platform unreachable)",
            err,
          );
        }
      }
      revert.requirements = rederived ?? existing.requirements ?? null;
    }
    if (Object.keys(revert).length > 0) {
      await updateAgent(id, revert, user.orgId).catch((revertErr) => {
        logError("[builder] compensating local revert failed", revertErr, {
          agentId: id,
          orgId: user.orgId,
        });
      });
    }
    if (metaApplied) {
      // The meta write succeeded before the config publish failed: the
      // component now keeps the NEW name/description while the local row
      // reverted to the old ones (local LAGS the AgentOS). Left alone, a
      // later instructions-only PATCH publishes config.name from the
      // stale local name and clobbers the component. Best-effort re-PATCH
      // the component metadata back to the pre-patch values, reading the
      // component first for the post-meta-write CAS version. A concurrent
      // meta edit in this window diverges either way (same tradeoff the
      // local revert makes); log-and-continue like the delete path.
      try {
        const fresh = await getAgentosComponent(existing.remoteAgentId);
        await updateAgentosComponentMeta(
          existing.remoteAgentId,
          {
            ...(patch.name !== undefined ? { name: existing.name } : {}),
            ...(patch.description !== undefined ? { description: existing.description } : {}),
          },
          fresh.current_version ?? 0,
        );
      } catch (metaRevertErr) {
        logError("[builder] compensating component-meta revert failed", metaRevertErr, {
          agentId: id,
          remoteAgentId: existing.remoteAgentId,
        });
      }
    }
    if (err instanceof AgentosError && err.status === 409) {
      return NextResponse.json(
        { error: "This agent was just updated by someone else — reload and try again." },
        { status: 409 },
      );
    }
    return agentosErrorResponse(err);
  }

  // The config publish just created a new version on the component —
  // stamp the row's component_version with the platform's new current
  // version (#446). The stamp is the sync badge's source-side marker and
  // moves ONLY here (a config publish): the meta-only path above never
  // reaches it, so a rename/re-description badges no installer. The
  // publish response carries no version, so it is learned by re-reading
  // the component. Best-effort: the publish landed, so a failed stamp
  // only delays installers' badges until the next publish — it must
  // never fail the PATCH (and deliberately sits OUTSIDE the revert's
  // try: reverting a landed publish over a stamp hiccup would be wrong).
  if (configChanged && nextConfig) {
    try {
      const published = await getAgentosComponent(existing.remoteAgentId);
      if (published.current_version !== null) {
        await stampAgentComponentVersion(
          id,
          user.orgId,
          published.current_version,
        );
      }
    } catch (stampErr) {
      logError("[builder] component-version stamp failed", stampErr, {
        agentId: id,
        orgId: user.orgId,
        remoteAgentId: existing.remoteAgentId,
      });
    }
  }

  return NextResponse.json(toPublicAgent(updated));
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
  const existing = await getAgent(id, user.orgId);
  if (!existing) {
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }
  if (existing.origin !== "builder" || !existing.remoteAgentId) {
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }
  if (existing.authorUserId !== user.id) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  // Sealed installs (#442): installed copies are never deleted through
  // this route — the installer removes them via the standard
  // DELETE /api/agents/[id] (the agents page's Remove flow), which keeps
  // the local row + component cleanup without ever touching the recipe.
  // Refusing here (before the auto-unpublish cascade below) also keeps
  // the installed row from racing the listing lifecycle it doesn't own —
  // an installed row has no listing of its own to unpublish.
  if (existing.sourceTemplateId) {
    return NextResponse.json(
      {
        error:
          "This agent was installed from the agent catalog and its recipe is sealed — remove it from your workspace on the agents page instead.",
        code: "AGENT_BUILDER_MANAGED",
      },
      { status: 400 },
    );
  }

  // Auto-unpublish (#416): live-tracking needs a live source — a listing
  // must not stay published behind a deleted agent. The flip runs FIRST
  // (before the AgentOS + local deletes) and is abortable: nothing else
  // has happened yet, so a transient failure 500s a retry-safe request.
  // Any other ordering could leave a LIVE listing behind a deleted agent
  // (the one unrecoverable outcome — re-publish needs the live agent
  // row, 404 once deleted, so the orphaned listing would sit live with
  // no way to correct it). Unpublishing an already-unpublished listing
  // is a no-op; no listing at all skips the write.
  // tombstoneInstalls (#481): the author's agent is being DELETED, so the
  // listing can never be re-published — installed copies must not sit in
  // the recoverable "Paused — it may come back" state forever. The stamp
  // lands them in the existing Removed state (deleteTemplate's machinery,
  // atomic with the flip) while the listing row survives for attribution.
  try {
    // #439 re-proof — the same predicate the publish routes run before
    // reading or writing a listing. The listing resolves GLOBALLY by
    // source_agent_id while agent rows are keyed (id, org_id), so under
    // the theoretical twin-org id collision the row resolved here could
    // be a foreign org's listing. A mismatch reads as no-listing: the
    // unpublish AND the tombstone stamp are skipped entirely and only
    // the local delete proceeds. The flip below resolves the same key
    // this read just proved, and one listing per source agent is a DB
    // invariant (0019's partial unique index), so it can only hit the
    // row the proof checked.
    const listing = await getBuilderTemplateBySourceAgentId(id);
    if (listing && isListingForOrg(listing, existing.orgId)) {
      // The deleting actor rides along for the report queue's bookkeeping
      // (#415): the flip auto-resolves the listing's open reports as
      // 'taken_down', stamped with whoever deleted the agent.
      await unpublishBuilderTemplate(id, {
        actorUserId: user.id,
        tombstoneInstalls: true,
      });
    }
  } catch (err) {
    logError("[builder] listing auto-unpublish failed", err, {
      agentId: id,
      orgId: user.orgId,
    });
    return NextResponse.json(
      { error: "Couldn't delete the agent — please try again." },
      { status: 500 },
    );
  }

  // AgentOS soft-delete best-effort: when it fails the local row is still
  // removed (the registry stops resolving it → no more runs), and the
  // orphaned component is logged for platform-side cleanup. A 404 (already
  // deleted) is fine.
  try {
    await deleteAgentosComponent(existing.remoteAgentId);
  } catch (err) {
    if (!(err instanceof AgentosError) || err.status !== 404) {
      logError("[builder] AgentOS delete failed (local row still removed)", err, {
        agentId: id,
        remoteAgentId: existing.remoteAgentId,
      });
    }
  }

  // Same local-write guard as every sibling path in this file: a
  // transient DB failure must not escape as a raw 500 AFTER the platform
  // component was already soft-deleted (the user needs a retryable,
  // honest error, not a stack trace — and the retry is safe because the
  // platform delete above treats an already-deleted 404 as success).
  let deleted;
  try {
    deleted = await deleteAgent(id, user.orgId);
  } catch (err) {
    logError("[builder] local delete failed", err, {
      agentId: id,
      orgId: user.orgId,
    });
    return NextResponse.json(
      { error: "Couldn't delete the agent — please try again." },
      { status: 500 },
    );
  }
  if (!deleted) {
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }
  return NextResponse.json({ ok: true });
}
