import { findMissingDataSources } from "@/lib/data-sources/store";
import { appSlugForTool } from "@/lib/integrations/composio/contract";
/**
 * Builder create route — POST /api/agents/builder.
 *
 * Member-accessible (any signed-in org member can build an agent; unlike
 * the admin /api/agents routes there's no canManageAgents gate). The
 * request carries the builder form: name/description/instructions + model
 * (provider+id) + tool names + connector names. Everything builder-shaped
 * is re-derived server-side (see lib/agents/builder.ts trust posture):
 * platformTier from the AgentOS models catalog, tool parameters from the
 * registry, connector names against the org's connector store.
 *
 * No SSRF guard: the endpoint is builderEndpoint(remoteAgentId) —
 * platform-configured infrastructure, not user-supplied.
 *
 * Two-phase create with compensation: the local row is written first, then
 * the AgentOS component; if the AgentOS call fails, the local row is
 * deleted (compensating) so a retried create doesn't orphan half an agent.
 */
import { NextResponse } from "next/server";
import {
  createAgent,
  deleteAgent,
  generateAgentId,
  stampAgentComponentVersion,
  toPublicAgent,
} from "@/lib/agents/agent-store";
import {
  agentosErrorResponse,
  builderCreateBodySchema,
  type BuilderCreateInput,
  buildComponentConfig,
  resolveBuilderApprovals,
  buildRequirements,
  createAgentosComponent,
  deleteAgentosComponent,
  AgentosError,
  isAgentosWriteUnconfirmed,
  fetchAgentosModels,
  fetchBuilderTools,
  resolveBuilderModel,
  BuilderValidationError,
  AGENTOS_USER_SCOPE,
} from "@/lib/agents/builder";
import { withBuilderKnowledgeBase, type BuilderKnowledgeTarget } from "@/lib/agents/kb-attachment";
import { builderEndpoint } from "@/lib/config/agentos";
import { getConnectorsByNames } from "@/lib/connectors/connector-store";
import { ensurePlatformConnectors } from "@/lib/connectors/platform-sync";
import { getCurrentUser, type RequestUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { logError } from "@/lib/log/error";
import { checkAgentCountLimit } from "@/lib/plans/enforcement";
import { validationFailedResponse } from "@/lib/api/validation";

export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const limited = checkUserLimit(user.id, "agentMutate");
  if (limited) return limited;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = builderCreateBodySchema.safeParse(body);
  if (!parsed.success) {
    return validationFailedResponse(parsed.error);
  }
  const spec = parsed.data;

  // Plan enforcement (SaaS only): the org's agent cap counts builder
  // agents like any other (the cap counts LIVE rows).
  const planLimited = await checkAgentCountLimit(user.orgId);
  if (planLimited) return planLimited;

  if (spec.knowledgeBaseId) {
    try {
      return await withBuilderKnowledgeBase(user.orgId, spec.knowledgeBaseId, (target) =>
        createBuilderAgent(user, spec, target),
      );
    } catch (err) {
      return agentosErrorResponse(err);
    }
  }
  return createBuilderAgent(user, spec);
}

async function createBuilderAgent(
  user: RequestUser,
  spec: BuilderCreateInput,
  knowledge?: BuilderKnowledgeTarget,
) {
  // AgentOS round trips first — models catalog (tiering) + tools catalog
  // (palette + parameters). Failures here are 502/503 before anything is
  // written.
  let models, platformTools;
  try {
    [models, platformTools] = await Promise.all([
      fetchAgentosModels(),
      fetchBuilderTools(spec.tools.some(({ name }) => appSlugForTool(name))),
    ]);
  } catch (err) {
    return agentosErrorResponse(err);
  }

  let model;
  try {
    model = resolveBuilderModel(spec.model, models);
  } catch (err) {
    if (err instanceof BuilderValidationError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    throw err;
  }

  // Connectors must exist in the org's connector store at create time —
  // the run gate re-checks at run time, but a typo'd name shouldn't be
  // storable in the first place. The stored config references connector
  // IDS (the platform registry's keys), so the validated rows double as
  // the name→id map.
  let connectorIds: string[] = [];
  let referencedConnectors: Array<{ id: string; url: string; name: string }> = [];
  if (spec.connectors.length) {
    const orgConnectors = await getConnectorsByNames(user.orgId, spec.connectors);
    const missing = spec.connectors.filter((name) => !orgConnectors.has(name));
    if (missing.length) {
      return NextResponse.json(
        { error: `Unknown connector${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}` },
        { status: 400 },
      );
    }
    referencedConnectors = spec.connectors.map((name) => {
      const row = orgConnectors.get(name)!;
      return { id: row.id, url: row.url, name: row.name };
    });
    connectorIds = referencedConnectors.map((row) => row.id);
  }

  if (spec.dataSourceIds?.length && (await findMissingDataSources(user.orgId, spec.dataSourceIds)).length) {
    return NextResponse.json({ error: "A selected data source is unavailable in this workspace." }, { status: 400 });
  }

  const remoteAgentId = generateAgentId();
  // Tool names are validated against the platform tools catalog here —
  // a stale/typo'd name is client input, so a 400 (not a 500).
  let config: Record<string, unknown>;
  let requirements;
  try {
    const approvals = resolveBuilderApprovals(spec.approvals, undefined, spec.tools, referencedConnectors);
    config = buildComponentConfig(
      remoteAgentId,
      { ...spec, approvals, connectorIds, knowledgeRef: knowledge?.ref },
      model,
      platformTools,
    );
    // Same tool validation as buildComponentConfig — guarded too so a
    // stale tool name can never escape as a raw 500. buildRequirements
    // carries the connector refs as {id, name}: the id is the stable
    // reference (stored config + dispatcher wire contract — a recreated
    // connector's new id must be visible to the run gate), the name is
    // for gate copy.
    requirements = buildRequirements(
      {
        ...spec,
        approvals,
        connectors: referencedConnectors.map((row) => ({ id: row.id, name: row.name })),
        knowledge: knowledge?.contract,
      },
      model,
      platformTools,
    );
  } catch (err) {
    if (err instanceof BuilderValidationError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    throw err;
  }
  const endpoint = builderEndpoint(remoteAgentId);
  if (!endpoint) {
    // Unreachable in practice (AGENTOS_ENABLED was checked by the fetches
    // above) — but a half-configured env must never produce a broken row.
    return NextResponse.json(
      { error: "The agent builder is not enabled on this deployment." },
      { status: 503 },
    );
  }

  // 1) Local row first (provenance + the sidebar-facing record). The
  //    endpoint/authMode/jwtScopes mirror the run contract: the registry's
  //    builder branch mints the AGENTOS user token at run time.
  let created;
  try {
    created = await createAgent(
      {
        name: spec.name,
        description: spec.description,
        endpoint,
        authMode: "jwt",
        jwtScopes: [AGENTOS_USER_SCOPE],
        origin: "builder",
        authorUserId: user.id,
        remoteAgentId,
        requirements,
        ...(spec.dataSourceIds?.length ? { dataSourceIds: spec.dataSourceIds } : {}),
      },
      user.orgId,
    );
  } catch (err) {
    logError("[builder] local create failed", err, {
      orgId: user.orgId,
      remoteAgentId,
    });
    return NextResponse.json(
      { error: "Couldn't create the agent — please try again." },
      { status: 500 },
    );
  }

  // 2) The AgentOS component (the "brain" the dispatcher rehydrates).
  try {
    // Belt-and-braces connector registration: connector edits push-first,
    // so the registry normally already holds every referenced connector —
    // re-upserting here additionally covers a restored/wiped platform
    // database (otherwise the saved config would reference ids the
    // registry lost, and runs would silently skip those connectors).
    // Idempotent; failures compensate like any other platform failure.
    if (referencedConnectors.length) {
      await ensurePlatformConnectors(referencedConnectors);
    }
    const createdComponent = await createAgentosComponent({
      componentId: remoteAgentId,
      name: spec.name,
      description: spec.description,
      config,
    });
    // Stamp the row's component_version with the created component's
    // initial current version (#446) — the sync badge's source-side
    // marker starts in lockstep with the platform, so publishing this
    // agent as a listing badges its installers correctly from the first
    // edit. Best-effort: a missed stamp only delays badges until the
    // first publish; it must never fail the create.
    if (createdComponent.current_version !== null) {
      await stampAgentComponentVersion(
        created.id,
        user.orgId,
        createdComponent.current_version,
      ).catch((stampErr) => {
        logError("[builder] create component-version stamp failed", stampErr, {
          agentId: created.id,
          orgId: user.orgId,
          remoteAgentId,
        });
      });
    }
  } catch (err) {
    // If the create could not be confirmed, remove the local half. Log
    // both IDs so an operator can reconcile a failed remote cleanup.
    logError("[builder] AgentOS component create failed — compensating local delete", err, {
      agentId: created.id,
      remoteAgentId,
      orgId: user.orgId,
    });
    // Best-effort platform-side delete too: if the AgentOS POST actually
    // succeeded server-side but the RESPONSE timed out, the component
    // exists platform-side with no local row — the compensating delete
    // removes the orphan instead of leaving it for an operator to find.
    // A 404 (component never created) is swallowed by the best-effort
    // catch below; failure is logged, never surfaced to the user (the
    // original create error takes precedence).
    if (!(err instanceof AgentosError) || isAgentosWriteUnconfirmed(err)) {
      await deleteAgentosComponent(remoteAgentId).catch((delErr) => {
        logError("[builder] compensating platform delete failed", delErr, {
          remoteAgentId,
        });
      });
    }
    await deleteAgent(created.id, user.orgId).catch((delErr) => {
      logError("[builder] compensating local delete failed", delErr, {
        agentId: created.id,
        orgId: user.orgId,
      });
    });
    return agentosErrorResponse(err);
  }

  return NextResponse.json(toPublicAgent(created), { status: 201 });
}
