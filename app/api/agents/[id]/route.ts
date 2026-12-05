import { NextResponse } from "next/server";
import {
  getAgent,
  updateAgent,
  deleteAgent,
  updateAgentBodySchema,
  toPublicAgent,
} from "@/lib/agents/agent-store";
import {
  annotateAgentTemplateState,
  unpublishBuilderTemplate,
  getBuilderTemplateBySourceAgentId,
  isListingForOrg,
} from "@/lib/catalog/template-store";
import { getCurrentUser, canManageAgents } from "@/lib/auth/context";
import { assertSafeUrl, UnsafeUrlError } from "@/lib/net/safe-fetch";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { SSRF_REJECTION_MESSAGE } from "@/lib/config/saas";
import { deleteAgentosComponent, getAgentosCurrentConfig, AgentosError } from "@/lib/agents/builder";
import { logError } from "@/lib/log/error";
import { validationFailedResponse } from "@/lib/api/validation";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { id } = await params;
  const agent = await getAgent(id, user.orgId);
  if (!agent) {
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }
  const limited = checkUserLimit(user.id, "agentRead");
  if (limited) return limited;
  // Builder agents' instructions live in the AgentOS component config —
  // read them back so the author's edit form can prefill. Installed
  // copies (source_template_id set) are sealed (#442): the recipe is the
  // listing author's, so the config read is skipped entirely (no
  // AgentOS round trip) and the instructions key is dropped from the
  // response for EVERY caller — every viewer of an installed row is in
  // the installing org by construction. The rest of the row stays
  // visible: name/description/origin and the requirements' model/tools/
  // knowledge contract are runtime-visible anyway (tool calls render in
  // chat, the model is named in the 402 demand line), and #435's
  // structural diff depends on them being non-secret. Best-effort for
  // author originals: an unreachable platform omits the field and the
  // form falls back to blank-preserve (the same PATCH contract), so
  // nothing breaks.
  let instructions: string | undefined;
  if (
    agent.origin === "builder" &&
    agent.remoteAgentId &&
    !agent.sourceTemplateId
  ) {
    try {
      const config = await getAgentosCurrentConfig(agent.remoteAgentId);
      const entries = config?.instructions;
      if (Array.isArray(entries) && entries.length > 0) {
        instructions = entries.join("\n");
      }
    } catch {
      // Degrade silently — the catalog-error banner in the edit form
      // covers the unreachable-platform case for the whole form anyway.
    }
  }
  const [annotated] = await annotateAgentTemplateState([agent]);
  return NextResponse.json({ ...annotated, instructions });
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!(await canManageAgents(user))) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const limited = checkUserLimit(user.id, "agentMutate");
  if (limited) return limited;

  const { id } = await params;
  // Managed agents (catalog installs) are references to their template:
  // the runtime resolves config live from the template, so org-side
  // edits would be ignored at run time — and the endpoint is curator
  // infrastructure. Fully locked; only Remove (DELETE) is offered.
  const existing = await getAgent(id, user.orgId);
  if (!existing) {
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }
  if (existing.sourceTemplateId) {
    return NextResponse.json(
      {
        error:
          "This agent is managed by the agent catalog and can't be edited. Remove it from your workspace instead.",
        code: "AGENT_MANAGED",
      },
      { status: 400 },
    );
  }
  // Builder-origin rows are projection-only on this route: their runtime
  // config lives in the AgentOS component (versioned, edited via
  // /api/agents/builder), so PATCHing endpoint/authMode/jwtSecret here
  // would write fields the registry ignores while desyncing the local
  // name/description from the AgentOS component with no sync path. The
  // builder route owns every edit for these rows (author or org admin).
  if (existing.origin === "builder") {
    return NextResponse.json(
      {
        error:
          "This agent was built with the agent builder and is edited there — not through this page.",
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

  const parsed = updateAgentBodySchema.safeParse(body);
  if (!parsed.success) {
    return validationFailedResponse(parsed.error);
  }

  // SSRF guard: when the endpoint is being changed, validate the new URL
  // before persisting it. Only fires when `endpoint` is in the PATCH body
  // — editing other fields (name, description) on an existing
  // private-endpoint agent does NOT re-trigger the guard.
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

  const updated = await updateAgent(id, parsed.data, user.orgId);
  if (!updated) {
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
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
  if (!(await canManageAgents(user))) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const limited = checkUserLimit(user.id, "agentMutate");
  if (limited) return limited;

  const { id } = await params;
  const agent = await getAgent(id, user.orgId);

  // Auto-unpublish (#416): a builder-origin listing live-tracks its source
  // agent, so it must not stay published behind a deleted one. The flip
  // runs FIRST (before the AgentOS + local deletes) and is abortable:
  // nothing else has happened yet, so a transient failure 500s a
  // retry-safe request — the same posture as the builder route's DELETE.
  // The one unrecoverable outcome is a LIVE listing behind a deleted
  // agent — re-publish needs the live agent row (404 once deleted), so
  // the orphaned listing would sit live with no way to correct it.
  // Unpublishing an already-unpublished listing is a no-op; no listing at
  // all skips the write. Fires for every builder-origin row — the listing
  // tracks source_agent_id, which exists even when remoteAgentId doesn't.
  //
  // tombstoneInstalls (#481): the source is being DELETED, so nobody can
  // ever re-publish and the copies' pause would be permanent — they must
  // not promise "it may come back" forever. In the same transaction, the
  // installer copies are stamped into the existing Removed state (the
  // deleteTemplate machinery: gray chip, past chats viewable, runs 410),
  // while the listing row itself survives for attribution. The plain
  // unpublish route keeps the reversible posture (no stamp).
  if (agent?.origin === "builder") {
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
      if (listing && isListingForOrg(listing, agent.orgId)) {
        // The deleting actor rides along for the report queue's bookkeeping
        // (#415): the flip auto-resolves the listing's open reports as
        // 'taken_down', stamped with whoever deleted the agent.
        await unpublishBuilderTemplate(id, {
          actorUserId: user.id,
          tombstoneInstalls: true,
        });
      }
    } catch (err) {
      logError("[agents] listing auto-unpublish failed", err, {
        agentId: id,
        orgId: user.orgId,
      });
      return NextResponse.json(
        { error: "Couldn't delete the agent — please try again." },
        { status: 500 },
      );
    }
  }

  // Builder-origin rows carry a remote AgentOS component — removing the
  // local row alone would orphan it (a live component with no projection).
  // Best-effort soft-delete mirrors the builder route: a failure doesn't
  // block the local removal (the registry stops resolving the row → no
  // more runs; the orphan is logged for platform-side cleanup). A 404
  // (already deleted) is fine.
  if (agent?.origin === "builder" && agent.remoteAgentId) {
    try {
      await deleteAgentosComponent(agent.remoteAgentId);
    } catch (err) {
      if (!(err instanceof AgentosError) || err.status !== 404) {
        logError("[agents] builder component delete failed (local row still removed)", err, {
          agentId: id,
          remoteAgentId: agent.remoteAgentId,
        });
      }
    }
  }

  // Same local-write guard as the builder route: a transient DB failure
  // must not escape as a raw 500 AFTER the platform component was
  // already soft-deleted. The retry is safe — the platform delete above
  // treats an already-deleted 404 as success.
  let ok;
  try {
    ok = await deleteAgent(id, user.orgId);
  } catch (err) {
    logError("[agents] local delete failed", err, {
      agentId: id,
      orgId: user.orgId,
    });
    return NextResponse.json(
      { error: "Couldn't delete the agent — please try again." },
      { status: 500 },
    );
  }
  if (!ok) {
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }
  return new NextResponse(null, { status: 204 });
}
