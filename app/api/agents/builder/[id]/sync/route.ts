/**
 * Builder install config-sync route — POST /api/agents/builder/[id]/sync.
 *
 * The ONE update channel an installed builder copy gets (#434). Installed
 * copies are SEALED — the installer cannot read or edit the recipe — and
 * before this route the only update path was delete + reinstall, which
 * orphaned their threads (`thread_metadata` is keyed by the dead agent id)
 * and stranded their curated corpus wiring. The sync publishes the
 * author's CURRENT component config as the next VERSION on the
 * installer's EXISTING component (the same version-guard pattern as the
 * builder PATCH — 409 = a concurrent edit landed first): the agent row and
 * component id never change, so threads survive, the installer's knowledge
 * block survives, and old versions remain as history.
 *
 * Transplants: the author's instructions/model/tools/connectors.
 * NEVER transplants: the knowledge block — the config's `knowledge.name`
 * ref points at the INSTALLER's own corpus and the embedder contract must
 * stay matched to their existing vectors (switching embedders would
 * silently corrupt retrieval). The author's ref is stripped and the
 * installer's own ref re-attached; the local `requirements.knowledge` is
 * the installer's, byte-identical.
 *
 * Also refreshed: the local requirements snapshot (minus knowledge, per
 * above), `installed_template_updated_at` bumped to the source's current
 * `updated_at`, and `installed_source_version` recorded from the source
 * component's current version (#446 — the version pair the sync badge
 * compares). Display metadata (name/description) is untouched — it
 * already live-tracks the listing card via `annotateAgentTemplateState`.
 *
 * Optional author-documents merge (#436): the body may carry
 * `{ mergeDocuments: true }` (the update dialog's checkbox); the merge
 * pulls the AUTHOR's current corpus into the INSTALLER's existing one
 * through the SAME service call the install-time copy uses, with the
 * dedupe mode set — adds-only, content_hash dedupe, the installer's
 * storage key unchanged. The embedder gate is fail-closed (#450): the
 * merge refuses with a 409 unless BOTH sides' knowledge contracts are
 * known AND matching — mixed-embedder corpora corrupt retrieval, so an
 * unresolvable contract is refused like a mismatched one, never merged
 * unverified. Runs only on a gated-in sync (never on the up-to-date
 * no-op, never on a 409 refusal) — and BEFORE any write, so a failed
 * merge answers 503 with nothing landed and no half-merge stranded
 * behind a bumped stamp.
 *
 * Detection rides the agent read path (annotate-style): `updateAvailable`
 * = the source row's stamped `componentVersion` newer than the row's
 * recorded `installedSourceVersion` (#446 — version-based, so a
 * meta-only author edit badges nothing), computed in
 * `annotateAgentTemplateState` — this route is the only sync writer,
 * always installer-initiated (never automatic, never background).
 *
 * Placement: agent-addressed beside the `[id]/publish` subresource (the
 * family's house pattern) — the sync is addressed by the INSTALLER's
 * agent id (the row the update lands on), and the install endpoint stays
 * untouched: the install flow's "already installed" no-op answers without
 * touching the row and has no interplay with this route (the operator's
 * pinned amendment). No SSRF guard: nothing here accepts a backend URL.
 */
import { NextResponse } from "next/server";
import { approvalPolicyMatches } from "@/lib/tools/permissions";
import { z } from "zod";
import { getAgent, stampAgentComponentVersion, toPublicAgent } from "@/lib/agents/agent-store";
import {
  applyBuilderInstallSync,
  copyListingKnowledgeIfShared,
  getTemplate,
  syncRequirementsSnapshot,
} from "@/lib/catalog/template-store";
import {
  AgentosError,
  agentosErrorResponse,
  deriveRequirementsFromConfig,
  fetchAgentosModels,
  fetchBuilderTools,
  fetchKnowledgeConfig,
  getAgentosComponent,
  getAgentosCurrentConfig,
  knowledgeRefOf,
  resolveBuilderModel,
  updateAgentosConfig,
  BuilderValidationError,
} from "@/lib/agents/builder";
import { getCurrentUser } from "@/lib/auth/context";
import { getKnowledgeBaseByStorageKey } from "@/lib/agents/kb-store";
import { lockedKnowledgeResponse } from "@/lib/agents/knowledge-lock";
import { canCurateKb } from "../../../../kb/kb-authz";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { listConnectors } from "@/lib/connectors/connector-store";
import { logError } from "@/lib/log/error";
import { mcpSelectionsSchema, type McpSelections } from "@/lib/connectors/mcp-contract";
import {
  bindCatalogMcp,
  CatalogMcpContractUnavailable,
  CatalogMcpSetupRequired,
  legacyMcpContracts,
  resolveCatalogMcp,
  setConfigMcpServers,
  withCatalogMcpSettings,
} from "@/lib/catalog/mcp-setup";

/** The gate copy for every "the source can't be synced" state — the
 *  issue's "no update available", as 409 (the house posture for
 *  state-blocked actions with actionable copy; the caller is the row's
 *  author, so no existence oracle is at stake). */
const NO_UPDATE_AVAILABLE = "No update is available for this agent.";

/** The embedder-mismatch gate's refusal copy (#436): the author's corpus
 *  was embedded with a different model than the copy's own contract —
 *  mixed-embedder corpora corrupt retrieval and there is no filtering
 *  halfway. The dialog surfaces it verbatim (the state-block 409 path —
 *  no dialog change for the copy itself). */
const EMBEDDER_MISMATCH_COPY =
  "The author switched embedding models — your copy keeps its own.";

/** The embedder-unknown gate's refusal copy (#450): fail-closed. When
 *  either side's embedder contract can't be resolved at all, the merge
 *  cannot be verified safe — the exact mixed-embedder corruption the gate
 *  exists to prevent — so it refuses with its own copy instead of
 *  proceeding unverified. The dialog gates on both snapshots, so an
 *  unknown contract reaches the route only from a hand-built request or a
 *  snapshot drift since the dialog opened; refused either way, with
 *  nothing changed (this block runs before any write). */
const EMBEDDER_UNKNOWN_COPY =
  "The author's documents couldn't be added — it couldn't be verified that both knowledge bases use the same embedding model. Nothing was changed.";

/** The merge-failure copy (#436): the merge runs BEFORE any sync write, so
 *  this is literally true — nothing was changed. */
const MERGE_FAILED_COPY =
  "The author's documents couldn't be added — nothing was changed; please try again.";

/** The optional merge request (#436): the unchecked dialog POSTs NO body
 *  (byte-identical to #434's wire shape — absent, not false, so the schema
 *  is unchanged for every existing caller); a checked confirm POSTs
 *  `{"mergeDocuments": true}`. */
const syncMergeSchema = z.object({
  mergeDocuments: z.boolean().optional(),
  repairMcp: z.boolean().optional(),
  mcpServers: mcpSelectionsSchema.optional(),
}).refine((body) => !(body.mergeDocuments && body.repairMcp));

export async function POST(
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

  // The optional merge flag (#436). The unchecked dialog sends NO body —
  // the empty read is the flag-absent default (today's behavior,
  // byte-for-byte). A NON-EMPTY body that simply omits the flag parses
  // clean and syncs without merging (zod strips unknown keys) — forward-
  // compatible and harmless for the sole caller (the dialog sends either
  // nothing or exactly `{ mergeDocuments: true }`); a body that isn't
  // valid JSON, or whose `mergeDocuments` fails validation, answers 400.
  let mergeDocuments = false;
  let repairMcp = false;
  let mcpServers: McpSelections | undefined;
  const rawBody = await _request.text();
  if (rawBody.trim().length > 0) {
    let candidate: unknown;
    try {
      candidate = JSON.parse(rawBody);
    } catch {
      candidate = null;
    }
    const parsedMerge = syncMergeSchema.safeParse(candidate);
    if (!parsedMerge.success) {
      return NextResponse.json(
        { error: "The merge request couldn't be read — please try again." },
        { status: 400 },
      );
    }
    mergeDocuments = parsedMerge.data.mergeDocuments === true;
    repairMcp = parsedMerge.data.repairMcp === true;
    mcpServers = parsedMerge.data.mcpServers;
  }

  const row = await getAgent(id, user.orgId);
  if (!row) {
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }
  // Builder installs only — the sync acts on an OWNED COPY. The author's
  // own builder agents (no sourceTemplateId) and every other origin are
  // not addressable here at all (404, no existence oracle).
  if (
    row.origin !== "builder" ||
    !row.remoteAgentId ||
    !row.sourceTemplateId
  ) {
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }
  // The installer's own copy — the SAME predicate as Remove/builder
  // DELETE (authorUserId === user.id, no admin override): a non-author
  // learns nothing about the sync state.
  if (row.authorUserId !== user.id) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  if (mergeDocuments && row.knowledgeLocked) return lockedKnowledgeResponse();
  if (repairMcp && !row.requirements?.connectors.some(({ catalogMcp }) => catalogMcp)) {
    return NextResponse.json({ error: "This agent doesn’t need MCP servers." }, { status: 409 });
  }

  // ---- Source-side reads (no writes) ----
  const listing = await getTemplate(row.sourceTemplateId);
  if (!listing || !listing.sourceAgentId || !listing.authorOrgId) {
    return NextResponse.json({ error: NO_UPDATE_AVAILABLE }, { status: 409 });
  }
  const source = await getAgent(listing.sourceAgentId, listing.authorOrgId);
  // #439: the route trusts the LISTING's claimed (sourceAgentId,
  // authorOrgId) pair. The org side is by construction — getAgent is
  // org-scoped, so the resolved row IS the claimed org's; the author
  // side is the one claim left unchecked.
  if (
    !source ||
    source.origin !== "builder" ||
    !source.remoteAgentId ||
    source.authorUserId !== listing.authorUserId
  ) {
    // The source is gone — or not the listing author's agent (#439). No
    // update available.
    return NextResponse.json({ error: NO_UPDATE_AVAILABLE }, { status: 409 });
  }
  let sourceComponent;
  try {
    sourceComponent = await getAgentosComponent(source.remoteAgentId);
  } catch (err) {
    return agentosErrorResponse(err);
  }
  if (sourceComponent.deleted_at) {
    // The source component is soft-deleted — no update available.
    return NextResponse.json({ error: NO_UPDATE_AVAILABLE }, { status: 409 });
  }
  if (!listing.isActive) {
    // A paused row is already unusable; updating it is moot.
    return NextResponse.json(
      { error: "No update is available — the listing is currently paused." },
      { status: 409 },
    );
  }

  // Up-to-date no-op — the same comparison the read-path detection
  // (`builderUpdateAvailable`) computes, VERBATIM (#446): the row's
  // recorded `installedSourceVersion` against the source row's stamped
  // `componentVersion`. A stamp missing on EITHER side is a row with no
  // honest comparison to offer (a legacy source that has published
  // nothing version-tracked since migration 0021) — the no-op answers,
  // exactly as the badge stays silent. Meta-only author edits move no
  // version stamp, so they can no longer make this gate believe a pull
  // is possible. Checked BEFORE the model gate: an up-to-date row has
  // nothing to pull, so the author's model leaving the catalog is not
  // the installer's problem to answer.
  const sourceVersion = source.componentVersion;
  const recordedVersion = row.installedSourceVersion;
  if (!repairMcp && (
    sourceVersion === undefined ||
    recordedVersion === undefined ||
    recordedVersion >= sourceVersion
  )) {
    return NextResponse.json({
      updated: false,
      agent: toPublicAgent(row),
    });
  }

  // The author's model must still resolve against the platform catalog —
  // the sync transplants THEIR model, so a model that left the catalog
  // can't be pulled. NOT "pick it in the builder" — the installer cannot
  // edit a sealed copy; only the author can resolve this.
  const recipe = repairMcp ? row.requirements : source.requirements;
  if (!recipe) {
    // The publish gate's invariant: every live builder agent carries a
    // requirements snapshot (the sync transplants it — a snapshot-less
    // source would write an ungated copy).
    return NextResponse.json(
      {
        error:
          "The author's agent can't be synced — its saved configuration is incomplete.",
      },
      { status: 409 },
    );
  }
  if (!repairMcp) {
    try {
      resolveBuilderModel(recipe.model, await fetchAgentosModels());
    } catch (err) {
      if (err instanceof BuilderValidationError) {
        return NextResponse.json(
          { error: "The author's latest version uses a model that's no longer available — ask the author to update the listing." },
          { status: 409 },
        );
      }
      if (err instanceof AgentosError) return agentosErrorResponse(err);
      throw err;
    }
  }

  // ---- Transplant reads + build ----
  // The author's CURRENT config — the same read the builder PATCH path
  // uses for the author's own edits. This is the sync's transplant base.
  let sourceConfig: Record<string, unknown> | undefined;
  try {
    if (!repairMcp) sourceConfig = await getAgentosCurrentConfig(source.remoteAgentId);
  } catch (err) {
    return agentosErrorResponse(err);
  }
  if (!repairMcp && !sourceConfig) {
    return NextResponse.json({ error: NO_UPDATE_AVAILABLE }, { status: 409 });
  }

  // The installer's own component: the guard source for the config
  // publish (same version-guard pattern as the builder PATCH).
  let installerComponent;
  try {
    installerComponent = await getAgentosComponent(row.remoteAgentId);
  } catch (err) {
    return agentosErrorResponse(err);
  }
  if (installerComponent.deleted_at) {
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }
  // The installer's CURRENT config — the knowledge ref lives ONLY in the
  // stored config (run truth) and must survive the sync verbatim.
  let installerConfig: Record<string, unknown> | undefined;
  try {
    installerConfig = await getAgentosCurrentConfig(row.remoteAgentId);
  } catch (err) {
    return agentosErrorResponse(err);
  }
  if (repairMcp && !installerConfig) {
    return NextResponse.json({ error: "Couldn’t read this agent’s saved configuration." }, { status: 409 });
  }
  const installerRef = knowledgeRefOf(installerConfig ?? {});
  // The AUTHOR's corpus ref — their config's run-truth knowledge name.
  // The merge's SOURCE corpus (the sync itself never transplants it: the
  // next config below strips it).
  const sourceRef = knowledgeRefOf(sourceConfig ?? {});

  // The next config: the author's verbatim, re-stamped for the
  // installer's component (id + the row's name — the component identity,
  // exactly what the install created it with) and with the knowledge ref
  // REWRITTEN to the installer's own (the author's ref would point the
  // copy at the AUTHOR's corpus — a cross-org leak).
  const nextConfig: Record<string, unknown> = {
    ...(repairMcp ? installerConfig : sourceConfig),
    id: row.remoteAgentId,
    name: row.name,
  };
  if (!approvalPolicyMatches(nextConfig.tool_approvals, recipe.approvals)) {
    return NextResponse.json({ error: "This agent's approval settings are updating. Try again shortly." }, { status: 409 });
  }
  if (!repairMcp) {
    delete nextConfig.knowledge;
    if (installerRef) nextConfig.knowledge = installerRef;
  }

  // The knowledge contract rides the snapshot: the installer's existing
  // contract, byte-identical, while their config carries the ref. A ref
  // without a contract — the crash-window divergence — re-freezes the
  // contract from the capability signal (the builder PATCH's rule); a
  // disabled signal keeps the ref (run truth) and drops the contract,
  // one consistent degradation. No ref → the config is the authority and
  // the contract goes with it (one consistent detach).
  let knowledge = installerRef ? row.requirements?.knowledge : undefined;
  if (installerRef && !knowledge) {
    try {
      const signal = await fetchKnowledgeConfig();
      if (signal.enabled) {
        knowledge = { provider: signal.provider, model: signal.model };
      }
    } catch (err) {
      return agentosErrorResponse(err);
    }
  }
  let nextRequirements;
  try {
    const connectors = repairMcp
      ? [
          ...recipe.connectors.filter(({ catalogMcp }) => !catalogMcp),
          ...await bindCatalogMcp(legacyMcpContracts(recipe.connectors), user.orgId, {
            current: recipe.connectors, selections: mcpServers, requireChoice: true,
          }),
        ]
      : await resolveCatalogMcp(recipe.connectors, listing.authorOrgId, recipe.approvals?.connectors, recipe.approvals?.mcpTools);
    const bound = withCatalogMcpSettings(recipe, connectors);
    setConfigMcpServers(nextConfig, connectors, bound.approvals);
    nextRequirements = repairMcp ? bound : syncRequirementsSnapshot(bound, knowledge);
  } catch (err) {
    if (err instanceof CatalogMcpSetupRequired) {
      return NextResponse.json({ code: "MCP_SETUP_REQUIRED", error: err.message, mcpSetup: err.setup }, { status: 409 });
    }
    if (err instanceof CatalogMcpContractUnavailable) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    if (err instanceof AgentosError) return agentosErrorResponse(err);
    logError("[builder] sync snapshot validation failed", err, {
      agentId: id,
      orgId: user.orgId,
    });
    return NextResponse.json(
      { error: "Couldn't sync this agent — please try again." },
      { status: 500 },
    );
  }

  // ---- Optional author-documents merge (#436) ----
  // Gated in by the request flag and BOTH corpus refs existing at sync
  // time (the dialog's checkbox visibility rides the requirements
  // snapshots — a proxy; here the refs are run truth, so a state drifted
  // between opening the dialog and confirming — a corpus deleted since —
  // merges nothing and the sync still lands; the merge is an opt-in
  // ADDITION to the sync, and no rows can be half-moved). Runs BEFORE any
  // write, on purpose: every refusal path (the up-to-date no-op, the
  // listing/author/model gates, the embedder gate below) has answered by
  // the time this block is reached, so a FAILED merge answers 503 with
  // NOTHING landed — no half-merge stranded behind a bumped stamp (a
  // merge that ran after the sync's writes could never be retried: the
  // bump makes the next sync answer the up-to-date no-op). The merge is
  // idempotent service-side (content_hash dedupe), so the one inherited
  // window — merge landed, then the config transplant 409s on a
  // concurrent edit — leaves the installer's own corpus correctly richer
  // and the retried sync converges with nothing double-copied.
  if (
    mergeDocuments &&
    sourceRef &&
    installerRef &&
    sourceRef.name !== installerRef.name
  ) {
    // The embedder gate: refuse unless BOTH contracts are known AND
    // matching. The comparison is the sync's RESOLVED installer contract
    // (`knowledge` — the row's stored contract, or the re-frozen
    // capability signal in the crash-window case: the only knowable
    // stand-in for what embedded the copy's vectors) against the author's
    // snapshot contract. Fail-closed (#450): a KNOWN mismatch refuses
    // with the mismatch copy; EITHER contract unresolvable (the
    // installer's ref whose snapshot carries no contract while the
    // capability signal is disabled, or the author's snapshot without
    // its contract) refuses with the unknown copy — a merge that cannot
    // be verified safe is the mixed-embedder risk itself, so unknown
    // means refuse, never proceed unverified. Both refusals answer
    // BEFORE any vector row is copied — and before any sync write — with
    // copy the dialog surfaces verbatim; the installer can retry with
    // the box unchecked. The SERVICE cannot gate this as a backstop:
    // vector rows carry no model stamp (embeddings are opaque vectors;
    // the embedder is platform-fixed per deployment and the per-corpus
    // contracts live only in these snapshots), so the web contract
    // comparison is the only knowable gate — no heuristic is invented
    // server-side.
    const authorContract = source.requirements?.knowledge;
    if (!knowledge || !authorContract) {
      return NextResponse.json(
        { error: EMBEDDER_UNKNOWN_COPY },
        { status: 409 },
      );
    }
    if (
      knowledge.provider !== authorContract.provider ||
      knowledge.model !== authorContract.model
    ) {
      return NextResponse.json(
        { error: EMBEDDER_MISMATCH_COPY },
        { status: 409 },
      );
    }
    try {
      const target = await getKnowledgeBaseByStorageKey(installerRef.name, user.orgId);
      if (!target || !(await canCurateKb(target, user))) {
        return NextResponse.json(
          { error: "Choose a knowledge base you can manage before adding the author’s documents." },
          { status: 409 },
        );
      }
      // The SAME service call the install-time copy uses — the dedupe
      // mode set, never a second client. A missing SOURCE corpus (the
      // author's KB deleted, or never uploaded to) is the zero-corpus
      // no-op — the same state the install treats as a zero-row copy.
      const copied = await copyListingKnowledgeIfShared(listing.id, sourceRef.name, installerRef.name, {
        dedupe: true,
      });
      if (!copied) {
        return NextResponse.json(
          {
            error: "This listing no longer shares these documents. Update the agent without adding documents.",
            code: "KNOWLEDGE_SHARING_DISABLED",
          },
          { status: 409 },
        );
      }
    } catch (err) {
      if (err instanceof AgentosError && err.status === 404) {
        // Nothing to add — the merge is an adds-only pull; an empty
        // source adds an empty set. The sync proceeds.
      } else {
        // Anything else (a 5xx, the transport, a lockstep-stale service's
        // 409) — nothing has landed (this block runs before any write),
        // so the honest answer is a retryable 503. Logged loudly: a
        // lockstep split (a web deploy shipping the flag against a
        // service without the dedupe mode) surfaces here as the plain
        // copy's target-exists 409.
        logError("[builder] sync author-documents merge failed", err, {
          agentId: id,
          orgId: user.orgId,
        });
        return NextResponse.json(
          { error: MERGE_FAILED_COPY },
          { status: 503 },
        );
      }
    }
  }

  // ---- Writes: local first, platform second (the builder PATCH's
  //      posture — the local projection never leads the AgentOS) ----
  const nextStamp = repairMcp
    ? row.installedTemplateUpdatedAt ? new Date(row.installedTemplateUpdatedAt) : null
    : new Date(source.updatedAt ?? listing.updatedAt);
  // The recorded source version (#446): the source component's
  // current_version as read at the top of this request — the value the
  // badge comparison will clear against. A live component reporting no
  // version is a platform contract violation: recording the neutral
  // floor here would pin the row's recorded stamp below its real
  // position forever (the badge could never clear), so the sync refuses
  // before any write and the retry re-reads. (The 0 floor is correct
  // only where nothing is recorded yet — the install-time default.)
  if (!repairMcp && sourceComponent.current_version == null) {
    return NextResponse.json(
      {
        error:
          "The sync couldn't verify the source's version — please try again.",
      },
      { status: 502 },
    );
  }
  const nextRecordedVersion = repairMcp ? recordedVersion ?? null : sourceComponent.current_version;
  let synced: boolean;
  try {
    synced = await applyBuilderInstallSync(
      row.id,
      user.orgId,
      nextRequirements,
      nextStamp,
      nextRecordedVersion,
    );
  } catch (err) {
    logError("[builder] sync local write failed", err, {
      agentId: id,
      orgId: user.orgId,
    });
    return NextResponse.json(
      { error: "Couldn't sync this agent — please try again." },
      { status: 500 },
    );
  }
  if (!synced) {
    // The row vanished mid-call — its org deleted the copy.
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }

  try {
    await updateAgentosConfig(
      row.remoteAgentId,
      nextConfig,
      installerComponent.current_version ?? 0,
    );
  } catch (err) {
    // Compensating revert — restore ONLY what this sync wrote locally
    // (the pre-sync snapshot + stamps), so the local projection never
    // leads the platform. On a 409 a concurrent edit won the version
    // race — the remaining writers on an installed copy's config are a
    // racing sync and a knowledge attach/detach (installed PATCHes are
    // refused, #442) — and the platform now serves THEIR config:
    // restoring the pre-sync snapshot would clobber that editor's local
    // write, so the snapshot is re-derived from the platform's current
    // config (the builder PATCH's revert rule). The stamp restore is
    // exact against a racing knowledge attach/detach (it writes the
    // copy's own component_version, never these two); a racing SYNC
    // writes both stamps, so the restore can clobber its winner's
    // values — the copy re-badges and the next sync re-pulls
    // (self-healing, the same shape the pre-#446 revert had). When
    // re-derivation fails (platform unreachable, odd
    // shape), fall back to the pre-sync values — the
    // retry-after-reload path heals the row either way.
    let revertRequirements = row.requirements ?? null;
    if (err instanceof AgentosError && err.status === 409) {
      try {
        const [freshConfig, freshModels, freshTools, connectors] =
          await Promise.all([
            getAgentosCurrentConfig(row.remoteAgentId),
            fetchAgentosModels(),
            fetchBuilderTools(),
            listConnectors(user.orgId),
          ]);
        const rederived = deriveRequirementsFromConfig(
          freshConfig,
          freshModels,
          freshTools,
          new Map(connectors.map((c) => [c.id, c.name] as const)),
          // The ref rides the config; the contract is the row's own
          // (the concurrent editor's divergence rules are their
          // PATCH's problem — this derivation only refuses when the
          // ref lacks a contract, falling back below).
          row.requirements?.knowledge,
        );
        if (rederived) {
          const previous = new Map(row.requirements?.connectors.map((item) => [item.id, item]));
          rederived.connectors = rederived.connectors.map((item) => previous.get(item.id) ?? item);
          revertRequirements = rederived;
        }
      } catch (rederiveErr) {
        logError(
          "[builder] sync revert re-derivation skipped (platform unreachable)",
          rederiveErr,
        );
      }
    }
    const revertStamp = row.installedTemplateUpdatedAt
      ? new Date(row.installedTemplateUpdatedAt)
      : null;
    await applyBuilderInstallSync(
      row.id,
      user.orgId,
      revertRequirements,
      revertStamp,
      // The pre-sync recorded version, restored verbatim (#446).
      row.installedSourceVersion ?? null,
    ).catch((revertErr) => {
      logError("[builder] compensating sync revert failed", revertErr, {
        agentId: id,
        orgId: user.orgId,
      });
    });
    if (err instanceof AgentosError && err.status === 409) {
      return NextResponse.json(
        {
          error:
            "This agent was just updated by someone else — reload and try again.",
          code: "AGENT_SYNC_CONFLICT",
        },
        { status: 409 },
      );
    }
    return agentosErrorResponse(err);
  }

  // The sync just published a new config version on the installer's OWN
  // component — stamp the row's component_version to the platform's new
  // current version (#446). Best-effort: the sync landed, so a failed
  // stamp (the re-read hiccups) only delays the copy's own badges until
  // its next publish — it must never fail the sync.
  try {
    const published = await getAgentosComponent(row.remoteAgentId);
    if (published.current_version !== null) {
      await stampAgentComponentVersion(
        row.id,
        user.orgId,
        published.current_version,
      );
    }
  } catch (stampErr) {
    logError("[builder] sync component-version stamp failed", stampErr, {
      agentId: id,
      orgId: user.orgId,
    });
  }

  const fresh = await getAgent(row.id, user.orgId);
  if (!fresh) {
    // The sync landed; the row was deleted before the response read.
    // The agent is gone — nothing left to describe.
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }
  return NextResponse.json({
    updated: true,
    agent: toPublicAgent(fresh),
  });
}
