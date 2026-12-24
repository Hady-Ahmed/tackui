/**
 * The explicit knowledge attachment routes — GET (read), PUT (attach /
 * switch) and DELETE (detach) on /api/agents/[id]/knowledge/attachment.
 * Pointing a builder agent's config at a knowledge base is a first-class
 * agent edit, not a side effect of document curation:
 *
 * - GET resolves the attached KB — the config ref (`knowledge.name` = the
 *   KB row's storage_key, #373) read through `knowledgeRefOf` and resolved
 *   to its row via the KB store — so the builder form's edit page can
 *   render the picker's selection and the live view without any local
 *   persistence of the ref (the ref's ONLY home is the stored config;
 *   #382/#383 history). Answers `{kb: <row|null>, canCurate, kbOwnerName}`
 *   — `null` is the unattached case (also a config ref whose corpus has no
 *   KB row: the crash-window/dangling state reads as unattached, and the
 *   picker's attach re-points the ref, converging it) — and a FAILED
 *   CONFIG READ is never masqueraded as "unattached": it maps through
 *   `agentosErrorResponse` like every other service read, so the form
 *   shows an error state, not a false empty pick (the 404-for-unreachable
 *   mismatch is exactly how #375's crash windows happen). `canCurate` is
 *   the viewer's curation bit for the attached KB, derived by the same
 *   predicate `resolveCuratedKb` gates on (`canCurateKb`) — the live view
 *   renders read-only from it instead of re-deriving the membership rule
 *   client-side (#384). `kbOwnerName` is the KB owner's server-derived
 *   display name (#414 — the publish dialog's read-only owner line names
 *   them; ids never leave the server, and null covers the legacy
 *   no-owner rows and unresolvable names).
 * - PUT attaches the KB named by the body's `kbId` — or, when the agent
 *   is attached to a different KB, switches in ONE publish carrying the
 *   new ref. The ref is the KB row's storage_key, attached verbatim
 *   (#373); the snapshot freezes `knowledge: {provider, model}` from ONE
 *   capability-signal read. A knowledge-disabled deployment refuses the
 *   attach.
 * - DELETE detaches: the config's ref is published away — the KB row and
 *   its corpus SURVIVE (detach never deletes; the corpus is deleted only
 *   by the KB delete cascade).
 *
 * Attachment is stable: an empty attached KB stays attached (the run gate
 * still demands the embedding key; retrieval returns nothing until
 * documents land), and content upload/delete never publishes a config.
 *
 * Authz = the agent's author (the builder PATCH/DELETE semantics via
 * resolveCuratedAgent — no admin override) on ALL three verbs — GET too:
 * it resolves this author's agent's attachment and the form rendering it
 * is the author-gated edit surface. Rate limits: the mutations ride the
 * builder PATCH route's `agentMutate` bucket (an agent edit, not corpus
 * work); the read rides `agentRead` like the section's other loads.
 *
 * Atomicity vs the KB delete cascade: PUT takes the target KB's
 * attachment lock (lib/agents/kb-attachment.ts) across the KB re-verify
 * and the publish, so a concurrently running cascade can neither delete
 * the corpus out from under a ref this request just published nor miss a
 * ref published mid-cascade — the cascade holds the same lock across its
 * scan → publish → delete. A bounded-wait lock failure surfaces as a 503
 * "please try again". Detach addresses no KB (the target state — no ref —
 * is what a concurrent cascade of the currently-attached KB wants anyway),
 * so it races the world at the config publish's CAS guard like every
 * other agent edit: a 409 means "reload and try again".
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import {
  agentosErrorResponse,
  fetchKnowledgeConfig,
  getAgentosCurrentConfig,
  knowledgeRefOf,
  type KnowledgeConfig,
} from "@/lib/agents/builder";
import { toPublicAgent, getAgent } from "@/lib/agents/agent-store";
import { getKnowledgeBase, getKnowledgeBaseByStorageKey } from "@/lib/agents/kb-store";
import { resolveUserDisplayNames } from "@/lib/display-names";
import {
  kbAttachmentLockKey,
  publishKnowledgeRefDiff,
  type KnowledgePublishOutcome,
} from "@/lib/agents/kb-attachment";
import { withKeyedLock, KeyedLockUnavailableError } from "@/lib/db/keyed-lock";
import { validationFailedResponse } from "@/lib/api/validation";
import { resolveCuratedAgent } from "../lifecycle";
import { canCurateKb } from "../../../../kb/kb-authz";
import { lockedKnowledgeResponse } from "@/lib/agents/knowledge-lock";

const attachBodySchema = z.object({
  kbId: z.string().min(1),
  expectedKbId: z.string().min(1).nullable().optional(),
});
const detachBodySchema = attachBodySchema.pick({ expectedKbId: true });

/**
 * The post-publish response — the updated agent (the builder PATCH
 * response shape), re-read on a no-op publish (the config was already in
 * the requested state, so the row is whatever the last writer left).
 */
async function attachmentResponse(
  agentId: string,
  orgId: string,
  outcome: KnowledgePublishOutcome,
): Promise<NextResponse> {
  if (!outcome.ok) return outcome.error;
  const row = outcome.updated ?? (await getAgent(agentId, orgId));
  if (!row) {
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }
  return NextResponse.json(toPublicAgent(row));
}

/** GET /api/agents/[id]/knowledge/attachment — the attached KB, resolved
 *  from the config ref (ref truth — never a local mirror, never derived),
 *  plus the viewer's curation bit for it and the owner's display name.
 *  `{kb: null, canCurate: false, kbOwnerName: null}` = unattached (or a
 *  dangling ref with no KB row — the picker's attach converges it); a
 *  failed config read is an AgentosError-shaped error response, NEVER a
 *  null — the form must be able to tell "nothing attached" from "couldn't
 *  read the truth". */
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
  const resolved = await resolveCuratedAgent(id, user.orgId, user.id);
  if ("error" in resolved) return resolved.error;

  // Fail-closed: a config read that throws maps through the standard
  // error shaping — a transport/5xx failure must not read as "unattached"
  // (the UI would offer attaching while a ref exists, the exact
  // config-vs-UI mismatch the attachment lifecycle exists to prevent).
  let config: Record<string, unknown> | undefined;
  try {
    config = await getAgentosCurrentConfig(resolved.agent.remoteAgentId!);
  } catch (err) {
    return agentosErrorResponse(err);
  }
  const refName = config ? knowledgeRefOf(config)?.name : undefined;
  if (!refName) {
    return NextResponse.json({ kb: null, canCurate: false, kbOwnerName: null });
  }
  const kb = await getKnowledgeBaseByStorageKey(refName, user.orgId);
  if (!kb) {
    return NextResponse.json({ kb: null, canCurate: false, kbOwnerName: null });
  }
  // The owner's display name is server-derived (the raw id never leaves;
  // null covers legacy no-owner rows and unresolvable names — callers
  // render their null-safe fallback).
  let kbOwnerName: string | null = null;
  if (kb.createdBy) {
    const names = await resolveUserDisplayNames([kb.createdBy]);
    kbOwnerName = names.get(kb.createdBy) ?? null;
  }
  return NextResponse.json({
    kb,
    canCurate: await canCurateKb(kb, user),
    kbOwnerName,
  });
}

/** PUT /api/agents/[id]/knowledge/attachment — attach, or switch in one
 *  publish when the agent is attached to a different KB. If sent,
 *  expectedKbId must match the reviewed attachment (null if unattached)
 *  before replacing it. */
export async function PUT(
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
  const resolved = await resolveCuratedAgent(id, user.orgId, user.id);
  if ("error" in resolved) return resolved.error;
  const agent = resolved.agent;
  if (agent.knowledgeLocked) return lockedKnowledgeResponse();

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = attachBodySchema.safeParse(body);
  if (!parsed.success) {
    return validationFailedResponse(parsed.error);
  }

  const kb = await getKnowledgeBase(parsed.data.kbId, user.orgId);
  if (!kb) {
    return NextResponse.json(
      { error: "Knowledge base not found" },
      { status: 404 },
    );
  }
  if (kb.knowledgeLocked) return lockedKnowledgeResponse();

  // The attach's ONE capability-signal read: the frozen
  // `knowledge: {provider, model}` contract comes from this answer, the
  // same contract an upload-driven attach froze (the signal is
  // deployment-wide; the read is a service read like the publish it
  // precedes — the same error shaping on failure).
  let knowledgeCfg: KnowledgeConfig;
  try {
    knowledgeCfg = await fetchKnowledgeConfig();
  } catch (err) {
    return agentosErrorResponse(err);
  }
  if (!knowledgeCfg.enabled) {
    return NextResponse.json(
      {
        error:
          "Knowledge isn't enabled on this deployment — this agent can't attach a knowledge base.",
      },
      { status: 400 },
    );
  }
  const contract = { provider: knowledgeCfg.provider, model: knowledgeCfg.model };

  // The lock span: KB re-verify + publish. The KB row was read BEFORE the
  // lock, so it must be re-verified inside — a cascade may have deleted
  // it while this request waited, and publishing a ref to a deleted KB's
  // corpus is exactly the orphan the lock exists to prevent.
  let outcome: KnowledgePublishOutcome;
  try {
    outcome = await withKeyedLock(
      kbAttachmentLockKey(user.orgId, kb.storageKey),
      async () => {
        const fresh = await getKnowledgeBase(kb.id, user.orgId);
        if (!fresh) {
          return {
            ok: false,
            error: NextResponse.json(
              { error: "Knowledge base not found" },
              { status: 404 },
            ),
          };
        }
        if (fresh.knowledgeLocked) return { ok: false, error: lockedKnowledgeResponse() };
        const expectedId = parsed.data.expectedKbId;
        const expected = expectedId ? await getKnowledgeBase(expectedId, user.orgId) : null;
        if (expectedId && !expected) {
          return {
            ok: false,
            error: NextResponse.json(
              { error: "This agent's knowledge base changed. Check its current attachment and try again." },
              { status: 409 },
            ),
          };
        }
        return publishKnowledgeRefDiff(agent, agent.remoteAgentId!, user.orgId, {
          ref: { name: fresh.storageKey },
          contract,
          ...(expectedId !== undefined ? { expectedRef: expected?.storageKey ?? null } : {}),
        });
      },
    );
  } catch (err) {
    if (err instanceof KeyedLockUnavailableError) {
      return NextResponse.json(
        { error: "Couldn't update this agent's knowledge — please try again." },
        { status: 503 },
      );
    }
    return agentosErrorResponse(err);
  }
  return attachmentResponse(agent.id, user.orgId, outcome);
}

/** DELETE /api/agents/[id]/knowledge/attachment — detach. The KB row and
 *  its corpus survive, reattachable by any agent. */
export async function DELETE(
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
  const resolved = await resolveCuratedAgent(id, user.orgId, user.id);
  if ("error" in resolved) return resolved.error;
  const agent = resolved.agent;
  if (agent.knowledgeLocked) return lockedKnowledgeResponse();

  let body: unknown = {};
  if (request.body) {
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }
  }
  const parsed = detachBodySchema.safeParse(body);
  if (!parsed.success) return validationFailedResponse(parsed.error);

  let outcome: KnowledgePublishOutcome;
  try {
    const expectedId = parsed.data.expectedKbId;
    const expected = expectedId ? await getKnowledgeBase(expectedId, user.orgId) : null;
    if (expectedId && !expected) {
      return NextResponse.json(
        { error: "This agent's knowledge base changed. Check its current attachment and try again." },
        { status: 409 },
      );
    }
    outcome = await publishKnowledgeRefDiff(
      agent,
      agent.remoteAgentId!,
      user.orgId,
      { ref: null, ...(expectedId !== undefined ? { expectedRef: expected?.storageKey ?? null } : {}) },
    );
  } catch (err) {
    return agentosErrorResponse(err);
  }
  return attachmentResponse(agent.id, user.orgId, outcome);
}
