/**
 * The explicit knowledge attachment routes — PUT (attach / switch) and
 * DELETE (detach) on /api/agents/[id]/knowledge/attachment. Pointing a
 * builder agent's config at a knowledge base is a first-class agent edit,
 * not a side effect of document curation:
 *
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
 * resolveCuratedAgent — no admin override); rate limits ride the builder
 * PATCH route's `agentMutate` bucket (an agent edit, not corpus work).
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
  type KnowledgeConfig,
} from "@/lib/agents/builder";
import { toPublicAgent, getAgent } from "@/lib/agents/agent-store";
import { getKnowledgeBase } from "@/lib/agents/kb-store";
import {
  kbAttachmentLockKey,
  publishKnowledgeRefDiff,
  type KnowledgePublishOutcome,
} from "@/lib/agents/kb-attachment";
import { withKeyedLock, KeyedLockUnavailableError } from "@/lib/db/keyed-lock";
import { validationFailedResponse } from "@/lib/api/validation";
import { resolveCuratedAgent } from "../lifecycle";

const attachBodySchema = z.object({
  kbId: z.string().min(1),
});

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

/** PUT /api/agents/[id]/knowledge/attachment — attach, or switch in one
 *  publish when the agent is attached to a different KB. */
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
        return publishKnowledgeRefDiff(agent, agent.remoteAgentId!, user.orgId, {
          ref: { name: fresh.storageKey },
          contract,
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
  const resolved = await resolveCuratedAgent(id, user.orgId, user.id);
  if ("error" in resolved) return resolved.error;
  const agent = resolved.agent;

  let outcome: KnowledgePublishOutcome;
  try {
    outcome = await publishKnowledgeRefDiff(
      agent,
      agent.remoteAgentId!,
      user.orgId,
      { ref: null },
    );
  } catch (err) {
    return agentosErrorResponse(err);
  }
  return attachmentResponse(agent.id, user.orgId, outcome);
}
