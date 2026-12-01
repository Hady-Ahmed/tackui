/**
 * The knowledge attach/detach lifecycle — the knowledge routes are
 * agent-mutation routes. An agent's stored config only references its
 * corpus while ≥1 document exists:
 *
 * - first upload on a knowledge-less agent → publish a new config version
 *   WITH the ref (`"knowledge": {"name": "kb-<component_id>"}`);
 * - deleting the last doc → publish the config WITHOUT the ref.
 *
 * Both directions reuse the builder PATCH flow's machinery
 * (app/api/agents/builder/[id]/route.ts): the two-phase local-first
 * ordering, the `current_version` CAS guard, the compensating revert, and
 * the snapshot re-derivation through deriveRequirementsFromConfig. The
 * config diff here is ONLY the knowledge key, so when full re-derivation
 * can't run (an odd config shape, a catalog row gone), the fallback
 * applies the same single-key diff to the existing snapshot — the PATCH
 * revert's "fall back to the pre-patch snapshot" posture, scoped to the
 * key this lifecycle actually changed.
 *
 * Failure posture: the uploaded doc is NEVER deleted as compensation. The
 * service dedupes re-uploads by content hash (the id is hash-derived), so
 * the author's retry re-runs the attach and converges; a compensating
 * delete would instead race the async processing (a just-202'd doc has no
 * contents row yet) and could not be made reliable.
 */
import { NextResponse } from "next/server";
import {
  AgentosError,
  agentosErrorResponse,
  deriveRequirementsFromConfig,
  fetchAgentosModels,
  fetchBuilderTools,
  fetchKnowledgeList,
  getAgentosComponent,
  getAgentosCurrentConfig,
  knowledgeCorpusName,
  updateAgentosConfig,
  type KnowledgeConfig,
  type KnowledgeContentRow,
} from "@/lib/agents/builder";
import { updateAgent, getAgent } from "@/lib/agents/agent-store";
import { getKnowledgeBaseByStorageKey } from "@/lib/agents/kb-store";
import { listConnectors } from "@/lib/connectors/connector-store";
import type { AgentEntry, AgentRequirements } from "@/lib/agents/agents.config";
import { logError } from "@/lib/log/error";

/** The existing concurrent-edit copy (shared with the builder PATCH route). */
const CONCURRENT_EDIT_MESSAGE =
  "This agent was just updated by someone else — reload and try again.";

/**
 * Resolve the agent for the author-gated curation routes — the builder
 * PATCH/DELETE semantics: 404 for missing/non-builder rows (no existence
 * oracle for foreign rows), 403 for anyone-but-author (no admin override).
 * Returns the response to short-circuit with, or the row.
 */
export async function resolveCuratedAgent(
  id: string,
  orgId: string,
  userId: string,
): Promise<{ error: NextResponse } | { agent: AgentEntry }> {
  const existing = await getAgent(id, orgId);
  if (!existing) {
    return { error: NextResponse.json({ error: "Agent not found" }, { status: 404 }) };
  }
  if (existing.origin !== "builder" || !existing.remoteAgentId) {
    return { error: NextResponse.json({ error: "Agent not found" }, { status: 404 }) };
  }
  if (existing.authorUserId !== userId) {
    return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
  }
  return { agent: existing };
}

/**
 * The corpus name the agent-addressed content routes address — resolved,
 * never the bare component id (#374's keep-working bridge; these routes
 * are deleted in issue 5, the PR that stops calling them):
 *
 * 1. the config ref's `knowledge.name` — run truth, used verbatim
 *    (#373's contract: tackui resolves the address, the service never
 *    derives or rewrites it), whatever name the attach wrote;
 * 2. else the agent's KB row via the store, looked up by the
 *    by-construction legacy name — the migration's backfill keyed legacy
 *    rows exactly that way, so this finds the row a detached (ref-absent)
 *    legacy agent's corpus was registered under;
 * 3. else the by-construction legacy name itself — the never-KB'd agent,
 *    whose first upload creates the corpus here; the attach then writes
 *    exactly this name, so ref and corpus agree.
 *
 * A failed config read degrades to the local steps (the resolution picks
 * an ADDRESS — it does not gate on component liveness; the operation that
 * follows surfaces the service's own error, and an unknown corpus lists
 * empty there). A failed KB-row lookup propagates — the DB is already
 * proven up by the agent read.
 */
export async function resolveAgentCorpusName(
  agent: AgentEntry,
  orgId: string,
): Promise<string> {
  const config = await getAgentosCurrentConfig(agent.remoteAgentId!).catch(
    () => undefined,
  );
  const refName = config ? knowledgeRefOf(config)?.name : undefined;
  if (refName) return refName;
  const legacyName = knowledgeCorpusName(agent.remoteAgentId!);
  const kb = await getKnowledgeBaseByStorageKey(legacyName, orgId);
  return kb?.storageKey ?? legacyName;
}

/** The config's knowledge ref when well-formed (`{name}`), else null. */
function knowledgeRefOf(
  config: Record<string, unknown>,
): { name: string } | null {
  const ref = config.knowledge;
  if (ref === undefined || ref === null) return null;
  if (typeof ref !== "object" || Array.isArray(ref)) return null;
  const name = (ref as { name?: unknown }).name;
  return typeof name === "string" && name ? { name } : null;
}

/** The snapshot minus its knowledge field (the detach diff — exact, since
 *  attach/detach change nothing else in the config). Rest, not a hand-listed
 *  shape: a future AgentRequirements field must survive the fallback, not
 *  be silently dropped with knowledge. */
function withoutKnowledge(requirements: AgentRequirements): AgentRequirements {
  const rest: AgentRequirements = { ...requirements };
  delete rest.knowledge;
  return rest;
}

/**
 * Publish the config with (attach) or without (detach) the knowledge ref.
 * Returns null on success/no-op, or the error response the caller route
 * should return; throws only what agentosErrorResponse understands
 * (AgentosError). The attach REQUIRES the caller's capability-signal read
 * (one read per upload request, #333): the upload route reads the signal
 * once to resolve the embedding key and feeds that same answer here, so
 * the key the upload rode and the contract the snapshot freezes can't
 * disagree (a fresh re-read would let a mid-request embedder flip demand
 * provider B's dep key while the embedding ran with A's) and the request
 * costs no second platform roundtrip.
 */
async function publishKnowledgeRefDiff(
  agent: AgentEntry,
  remoteAgentId: string,
  orgId: string,
  attach: true,
  knowledgeCfg: KnowledgeConfig,
): Promise<NextResponse | null>;
async function publishKnowledgeRefDiff(
  agent: AgentEntry,
  remoteAgentId: string,
  orgId: string,
  attach: false,
): Promise<NextResponse | null>;
async function publishKnowledgeRefDiff(
  agent: AgentEntry,
  remoteAgentId: string,
  orgId: string,
  attach: boolean,
  knowledgeCfg?: KnowledgeConfig,
): Promise<NextResponse | null> {
  // The overloads make `attach: true` demand a config at compile time; this
  // runtime guard backstops a type-violating casted caller (#333 review) —
  // without it an undefined config would silently skip the contradiction
  // check AND freeze a snapshot without the knowledge contract while the
  // config gains the ref.
  if (attach && !knowledgeCfg) {
    throw new Error("publishKnowledgeRefDiff(attach=true) requires the caller's capability read");
  }
  // Reads first — the current config is the diff base and the component
  // carries the CAS guard version. The catalogs are fetched only when the
  // diff will actually run (a no-op must not fail on an unrelated catalog
  // hiccup).
  const [currentConfig, component] = await Promise.all([
    getAgentosCurrentConfig(remoteAgentId),
    getAgentosComponent(remoteAgentId),
  ]);
  if (!currentConfig) {
    return NextResponse.json(
      { error: "Couldn't read this agent's current configuration — reload and try again." },
      { status: 409 },
    );
  }
  // No-op when the config is already in the requested state: subsequent
  // docs skip the attach; a ref-less config skips the detach.
  if (attach && knowledgeRefOf(currentConfig) !== null) return null;
  if (!attach && !("knowledge" in currentConfig)) return null;

  // The attach needs the embedding contract ({provider, model} — the
  // snapshot's knowledge field) from the capability signal — the CALLER's
  // read, passed in (one read per upload request, #333). A 202 upload with
  // a disabled capability is a raced probe — the disable predating the
  // route's read: fail loud, the doc stays, the retry re-runs the attach.
  // (A disable DURING the upload is not caught — the attach consumes the
  // pre-upload read by design, so the snapshot names the provider the
  // embedding actually ran with.)
  if (attach && knowledgeCfg && !knowledgeCfg.enabled) {
    return NextResponse.json(
      { error: "The knowledge upload was accepted but couldn't be attached to this agent — please try again." },
      { status: 502 },
    );
  }
  const knowledgeContract = knowledgeCfg
    ? { provider: knowledgeCfg.provider, model: knowledgeCfg.model }
    : undefined;

  const [models, tools, connectors] = await Promise.all([
    fetchAgentosModels(),
    fetchBuilderTools(),
    listConnectors(orgId),
  ]);

  const nextConfig: Record<string, unknown> = { ...currentConfig };
  if (attach) {
    nextConfig.knowledge = { name: knowledgeCorpusName(remoteAgentId) };
  } else {
    delete nextConfig.knowledge;
  }

  const derived = deriveRequirementsFromConfig(
    nextConfig,
    models,
    tools,
    new Map(connectors.map((c) => [c.id, c.name] as const)),
    knowledgeContract,
  );
  if (!derived) {
    // The single-key-diff fallback — the config diff IS only the
    // knowledge key, so the existing snapshot (derived from this same
    // config at the last save) ± knowledge is exact even when full
    // re-derivation can't run.
    console.warn("[knowledge] requirements re-derivation declined — applying the single-key diff", {
      agentId: agent.id,
      remoteAgentId,
      orgId,
      attach,
    });
  }
  const nextRequirements: AgentRequirements | null =
    derived ??
    (agent.requirements
      ? attach
        ? { ...agent.requirements, ...(knowledgeContract ? { knowledge: knowledgeContract } : {}) }
        : withoutKnowledge(agent.requirements)
      : null);

  // 1) Local row first (the projection never leads the AgentOS — and the
  //    compensating revert below restores it when the publish fails).
  let updated: AgentEntry | null;
  try {
    updated = await updateAgent(agent.id, { requirements: nextRequirements }, orgId);
  } catch (err) {
    logError("[knowledge] local snapshot update failed", err, {
      agentId: agent.id,
      orgId,
    });
    return NextResponse.json(
      { error: "Couldn't update this agent's knowledge — please try again." },
      { status: 500 },
    );
  }
  if (!updated) {
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }

  // 2) The guarded platform publish — a 409 means a concurrent edit won.
  try {
    await updateAgentosConfig(
      remoteAgentId,
      nextConfig,
      component.current_version ?? 0,
    );
  } catch (err) {
    // Compensating revert — restore the pre-call snapshot so the local
    // row doesn't describe a config the platform refused. Same tradeoff
    // as the PATCH revert: a concurrent edit to the same field diverges
    // either way; the retry-after-reload path fixes it.
    await updateAgent(
      agent.id,
      { requirements: agent.requirements ?? null },
      orgId,
    ).catch((revertErr) => {
      logError("[knowledge] compensating local revert failed", revertErr, {
        agentId: agent.id,
        orgId,
      });
    });
    if (err instanceof AgentosError && err.status === 409) {
      return NextResponse.json({ error: CONCURRENT_EDIT_MESSAGE }, { status: 409 });
    }
    return agentosErrorResponse(err);
  }
  return null;
}

/**
 * Ensure the agent's stored config references its corpus — called after a
 * successful upload. A no-op when the ref is already present (subsequent
 * docs); the attach publish runs only on the agent's FIRST document.
 * `knowledgeCfg` is the caller's capability-signal read (the upload route's
 * key-resolution read — one signal read per upload request, #333; the
 * attach must not re-read, or a mid-request embedder flip could freeze a
 * different provider into the snapshot than the key the upload rode).
 * Returns null on success/no-op, or the error response to return.
 */
export async function ensureKnowledgeAttached(
  agent: AgentEntry,
  orgId: string,
  knowledgeCfg: KnowledgeConfig,
): Promise<NextResponse | null> {
  if (!agent.remoteAgentId) return null;
  return publishKnowledgeRefDiff(agent, agent.remoteAgentId, orgId, true, knowledgeCfg);
}

/**
 * Drop the agent's config knowledge ref once its corpus is empty — called
 * after a successful content delete. `corpusName` is the SAME resolved
 * address the delete itself rode (one resolution per request — the
 * corpus list must describe the corpus the doc left, not a re-derived
 * guess at it). The corpus list (fetched AFTER the delete, so a raced
 * concurrent upload's landed row keeps the ref) is the truth about "last
 * doc" — best-effort, not airtight: a just-202'd upload inserts its
 * contents row inside agno's background process_content, so until it
 * lands the doc is invisible to this list and an upload+delete
 * interleave can publish a ref-less config while the doc exists (the run
 * degrades to no retrieval — the snapshot's knowledge leaves in the same
 * publish, so the run gate doesn't 402 either). The invariant self-heals
 * on the next curation action (the next upload re-attaches); airtight
 * would need the service to insert the row synchronously with the 202,
 * which is agno's shape, not ours.
 *
 * The list fetch failure propagates (the route maps it): the delete
 * succeeded, the retry is idempotent and re-runs the detach.
 */
export async function maybeDetachKnowledge(
  agent: AgentEntry,
  orgId: string,
  corpusName: string,
): Promise<NextResponse | null> {
  if (!agent.remoteAgentId) return null;
  let rows: KnowledgeContentRow[];
  try {
    rows = await fetchKnowledgeList(corpusName);
  } catch (err) {
    logError("[knowledge] corpus list fetch failed after delete — detach deferred to the retry", err, {
      agentId: agent.id,
      corpusName,
    });
    throw err;
  }
  if (rows.length > 0) return null; // docs remain — the ref stays
  return publishKnowledgeRefDiff(agent, agent.remoteAgentId, orgId, false);
}
