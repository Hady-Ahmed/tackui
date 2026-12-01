/**
 * The explicit knowledge attachment lifecycle — pointing a builder agent's
 * stored config at a knowledge base is a first-class agent edit, not a
 * side effect of document curation:
 *
 * - attach/switch publish a config version WITH the ref
 *   (`"knowledge": {"name": "<storage_key>"}` — the KB row's corpus name,
 *   attached verbatim, never derived) and freeze the embedding contract
 *   into the snapshot from ONE capability-signal read;
 * - detach publishes the config WITHOUT the ref — the KB row and its
 *   corpus survive, reattachable by any agent;
 * - deleting a KB detaches every agent whose config names its storage_key
 *   (the all-or-nothing cascade) before the corpus and the row go.
 *
 * There is NO `ref ⇔ docs` invariant: an empty attached KB stays attached
 * (the run gate still demands the embedding key; retrieval returns nothing
 * until documents land), and content upload/delete never publishes a
 * config. Attachment is stable until the author detaches, switches, or the
 * KB is deleted.
 *
 * The publish reuses the builder PATCH flow's machinery
 * (app/api/agents/builder/[id]/route.ts): the two-phase local-first
 * ordering, the `current_version` CAS guard, the compensating revert, and
 * the snapshot re-derivation through deriveRequirementsFromConfig. The
 * config diff here is ONLY the knowledge key, so when full re-derivation
 * can't run (an odd config shape, a catalog row gone), the fallback
 * applies the same single-key diff to the existing snapshot — the PATCH
 * revert's "fall back to the pre-patch snapshot" posture, scoped to the
 * key this lifecycle actually changed. The compensating revert restores
 * the pre-call snapshot; it never deletes a corpus (the corpus is shared
 * registry state, not this request's artifact).
 */
import { NextResponse } from "next/server";
import {
  AgentosError,
  agentosErrorResponse,
  deleteKnowledgeCorpus,
  deriveRequirementsFromConfig,
  fetchAgentosModels,
  fetchBuilderTools,
  getAgentosComponent,
  getAgentosCurrentConfig,
  knowledgeRefOf,
  updateAgentosConfig,
} from "@/lib/agents/builder";
import { getAgent, updateAgent } from "@/lib/agents/agent-store";
import {
  deleteKnowledgeBase,
  type KbEntry,
} from "@/lib/agents/kb-store";
import { listConnectors } from "@/lib/connectors/connector-store";
import { query } from "@/lib/db/pg";
import { withKeyedLock, KeyedLockUnavailableError } from "@/lib/db/keyed-lock";
import type { AgentEntry, AgentRequirements } from "@/lib/agents/agents.config";
import { logError } from "@/lib/log/error";

/** The existing concurrent-edit copy (shared with the builder PATCH route). */
const CONCURRENT_EDIT_MESSAGE =
  "This agent was just updated by someone else — reload and try again.";

/** The ref's shape in the stored config: `{"knowledge": {"name": ...}}`.
 *  The parser itself (`knowledgeRefOf`) lives in builder.ts beside the
 *  config shape it reads. */
export type KnowledgeRef = { name: string };

/**
 * The keyed lock serializing config-ref writes against the KB delete
 * cascade, per KB corpus: attach/switch take it for their target KB so a
 * concurrently running cascade can never delete the corpus out from under
 * a ref it just published, and the cascade holds it across
 * scan → publish → corpus delete → row delete so a concurrent attach can
 * never re-reference a corpus mid-cascade. Bounded waits apply
 * (lib/db/keyed-lock.ts): a waiter times out after 30s and the queue caps
 * at 32 — callers surface `KeyedLockUnavailableError` as a 503 "please try
 * again", never the generic 500. The serialization is IN-PROCESS: it holds
 * for today's single-process deployment shape; a multi-process deployment
 * would additionally need row-level locking (keyed-lock's own docstring
 * documents the same limit).
 */
export function kbAttachmentLockKey(orgId: string, storageKey: string): string {
  return `knowledge_base:${orgId}:${storageKey}`;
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

/** The publish's outcome: the locally updated row (null = the config was
 *  already in the requested state — a no-op publish), or the error
 *  response the caller route returns. */
export type KnowledgePublishOutcome =
  | { ok: true; updated: AgentEntry | null }
  | { ok: false; error: NextResponse };

/** The publish's target: the ref the config must carry after this call
 *  (null = detached), plus the embedding contract frozen into the
 *  snapshot — REQUIRED whenever the ref is present. */
export interface KnowledgePublishTarget {
  ref: KnowledgeRef | null;
  contract?: { provider: string; model: string };
}

/**
 * Publish the config with (attach/switch) or without (detach) the
 * knowledge ref. Returns the updated row on success, null on a no-op, or
 * the error response the caller route should return; throws only what
 * agentosErrorResponse understands (AgentosError).
 *
 * The ref is attached VERBATIM — the caller resolves the KB row and passes
 * its storage key; nothing here derives a name from the component id (a
 * derived name would re-point the agent at a corpus its KB row doesn't
 * name). The contract rides into the snapshot unchanged on attach/switch;
 * a detach drops the field.
 */
export async function publishKnowledgeRefDiff(
  agent: AgentEntry,
  remoteAgentId: string,
  orgId: string,
  target: KnowledgePublishTarget,
): Promise<KnowledgePublishOutcome> {
  // A ref without the contract that must accompany it is a caller bug —
  // without this guard the config would gain the ref while the snapshot
  // froze no embedding contract, and the run gate would stop demanding the
  // key the corpus actually needs.
  if (target.ref && !target.contract) {
    throw new Error("publishKnowledgeRefDiff(ref) requires the embedding contract");
  }
  const attach = target.ref !== null;
  // Reads first — the current config is the diff base; the component
  // (carrying the CAS guard version) and the catalogs are read only once
  // the diff will actually run (a no-op pays one service read, and must
  // not fail on an unrelated component/catalog hiccup).
  const currentConfig = await getAgentosCurrentConfig(remoteAgentId);
  if (!currentConfig) {
    return {
      ok: false,
      error: NextResponse.json(
        { error: "Couldn't read this agent's current configuration — reload and try again." },
        { status: 409 },
      ),
    };
  }
  // No-op when the config is already in the requested state: a re-attach
  // of the same KB skips the publish; a ref-less config skips the detach.
  if (attach) {
    const current = knowledgeRefOf(currentConfig);
    if (current !== null && current.name === target.ref!.name) {
      // A ref in the config with no contract in the snapshot is the
      // crash-window divergence: the detach lifecycle wrote the
      // contract-less snapshot but its ref-less publish didn't land (or
      // its revert failed), or the builder PATCH re-freeze saw a disabled
      // signal and kept the ref contract-less. Re-attaching converges the
      // local projection by writing the frozen contract (PATCH's
      // re-freeze repairs the same state from the other side). Nothing is
      // published — the config is already in the requested state.
      if (agent.requirements && !agent.requirements.knowledge) {
        const healed = await updateAgent(
          agent.id,
          { requirements: { ...agent.requirements, knowledge: target.contract! } },
          orgId,
        );
        return { ok: true, updated: healed };
      }
      return { ok: true, updated: null };
    }
  } else if (!("knowledge" in currentConfig)) {
    return { ok: true, updated: null };
  }
  const component = await getAgentosComponent(remoteAgentId);

  const nextConfig: Record<string, unknown> = { ...currentConfig };
  if (target.ref) {
    nextConfig.knowledge = { name: target.ref.name };
  } else {
    delete nextConfig.knowledge;
  }

  const [models, tools, connectors] = await Promise.all([
    fetchAgentosModels(),
    fetchBuilderTools(),
    listConnectors(orgId),
  ]);

  const contract = target.contract;
  const derived = deriveRequirementsFromConfig(
    nextConfig,
    models,
    tools,
    new Map(connectors.map((c) => [c.id, c.name] as const)),
    contract,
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
        ? { ...agent.requirements, knowledge: contract! }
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
    return {
      ok: false,
      error: NextResponse.json(
        { error: "Couldn't update this agent's knowledge — please try again." },
        { status: 500 },
      ),
    };
  }
  if (!updated) {
    return {
      ok: false,
      error: NextResponse.json({ error: "Agent not found" }, { status: 404 }),
    };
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
      return {
        ok: false,
        error: NextResponse.json({ error: CONCURRENT_EDIT_MESSAGE }, { status: 409 }),
      };
    }
    return { ok: false, error: agentosErrorResponse(err) };
  }
  return { ok: true, updated };
}

/** A builder agent whose config references a KB's corpus — the used-by
 *  scan's row. Enough for cascade copy and gating; nothing more. */
export interface KbUsedByAgent {
  id: string;
  name: string;
  /** The agent's AgentOS component id — the cascade's platform-side
   *  publish handle. */
  remoteAgentId: string;
}

/**
 * The used-by scan: every builder agent in the org whose CURRENT config
 * references the corpus named `storageKey`. Count = the returned array's
 * length. Shared by the KB detail's used-by count and the delete cascade.
 *
 * How "whose config references" is matched — REF TRUTH, not a derivation:
 * the config ref (`"knowledge": {"name": ...}`) is what the dispatcher
 * consumes at run time, so the scan reads each knowledge-enabled builder
 * agent's stored config and matches the ref's name against the storage
 * key. A local mirror column or a join table would be a second source of
 * truth that can drift from the config; deriving the name from the
 * component id broke the moment attach started writing KB-row storage
 * keys (`kb-<kb_id>`, not the legacy `kb-<component_id>`). The candidate
 * narrowing (the snapshot's knowledge contract present) is safe because
 * attach/detach always write the contract and the ref together — the one
 * divergence the app can produce (a crash between the local snapshot
 * write and the publish leaves contract-without-ref) resolves correctly
 * as "not used" once the config is read. The scan is bounded by the org's
 * knowledge-enabled builder agents, one config read each.
 *
 * A failed config read PROPAGATES — fail-closed: the detail count must
 * not understate usage and the delete cascade must not run on an
 * unreadable answer (a skipped agent's ref could name the corpus being
 * deleted).
 */
export async function listKbUsedBy(
  storageKey: string,
  orgId: string,
): Promise<KbUsedByAgent[]> {
  const result = await query<{
    id: string;
    name: string;
    remote_agent_id: string | null;
  }>(
    `SELECT id, name, remote_agent_id
     FROM agents
     WHERE org_id = $1
       AND origin = 'builder'
       AND requirements->'knowledge'->>'provider' IS NOT NULL
     ORDER BY created_at ASC`,
    [orgId],
  );
  const matches = await Promise.all(
    result.rows.map(async (row) => {
      if (!row.remote_agent_id) return null;
      const config = await getAgentosCurrentConfig(row.remote_agent_id);
      return config !== undefined && knowledgeRefOf(config)?.name === storageKey
        ? {
            id: row.id,
            name: row.name,
            remoteAgentId: row.remote_agent_id,
          }
        : null;
    }),
  );
  return matches.filter((m): m is KbUsedByAgent => m !== null);
}

/**
 * The all-or-nothing KB delete cascade. Replaces the interim check-then-act
 * 409 guard (which had no lock — a concurrent attach could re-reference
 * the corpus between its scan and its delete): the whole sequence runs
 * inside the KB's attachment lock, so an attach either lands entirely
 * before the scan (the cascade detaches it like every other referencing
 * agent) or waits and then 404s against the deleted row — it can never
 * publish a ref the cascade is about to orphan.
 *
 * Sequence: detach every referencing agent (publish a ref-less config per
 * agent — ANY failed publish aborts the whole deletion; already-published
 * agents stay detached, which is safe and converges: the KB row and
 * corpus survive, the retry's scan no longer finds them) → delete the
 * corpus service-side → delete the row. The row needs no in-lock
 * re-verification: the cascade is the only row deleter and it holds the
 * lock. A bounded-wait lock failure (waiter timeout / queue cap) surfaces
 * as a 503 "please try again", never the generic 500.
 *
 * Returns null on success, or the error response the route returns.
 */
export async function cascadeDeleteKnowledgeBase(
  kb: KbEntry,
): Promise<NextResponse | null> {
  try {
    return await withKeyedLock(
      kbAttachmentLockKey(kb.orgId, kb.storageKey),
      async () => {
        const usedBy = await listKbUsedBy(kb.storageKey, kb.orgId);
        for (const target of usedBy) {
          const agent = await getAgent(target.id, kb.orgId);
          if (!agent) continue; // deleted concurrently — nothing to detach
          const outcome = await publishKnowledgeRefDiff(
            agent,
            target.remoteAgentId,
            kb.orgId,
            { ref: null },
          );
          if (!outcome.ok) {
            // Any failed publish aborts the whole deletion — the KB row
            // and corpus survive. A 409 is a concurrent config edit on
            // one of the referencing agents (the retry's CAS re-reads);
            // surface it with delete-flavored copy, not agent-edit copy.
            if (outcome.error.status === 409) {
              return NextResponse.json(
                {
                  error:
                    "An agent using this knowledge base was just updated — retry the deletion.",
                },
                { status: 409 },
              );
            }
            return outcome.error;
          }
        }
        try {
          await deleteKnowledgeCorpus(kb.storageKey);
        } catch (err) {
          return agentosErrorResponse(err);
        }
        const deleted = await deleteKnowledgeBase(kb.id, kb.orgId);
        if (!deleted) {
          // The row vanished while we held the lock (a foreign delete —
          // the gate's read predates the wait). Nothing left to do.
          return NextResponse.json(
            { error: "Knowledge base not found" },
            { status: 404 },
          );
        }
        return null;
      },
    );
  } catch (err) {
    if (err instanceof KeyedLockUnavailableError) {
      return NextResponse.json(
        { error: "Couldn't delete this knowledge base right now — please try again." },
        { status: 503 },
      );
    }
    throw err;
  }
}
