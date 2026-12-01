import { NextResponse } from "next/server";
import {
  getTemplate,
  findInstalledAgentId,
  installTemplate,
  toPublicTemplate,
  TemplateInstallConflictError,
  TemplateInstallVanishedError,
} from "@/lib/catalog/template-store";
import { toPublicAgent } from "@/lib/agents/agent-store";
import { logError } from "@/lib/log/error";
import { getCurrentUser, canManageAgents } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import {
  checkAgentCountLimit,
  checkTemplateInstall,
} from "@/lib/plans/enforcement";

/**
 * POST /api/catalog/[id]/install — one-click install of a catalog
 * template into the caller's workspace.
 *
 * Idempotent: installing an already-installed template RE-SYNCS the
 * stored config from the template (endpoint fixes, secret rotation)
 * onto the existing agent row — agent id preserved, threads intact.
 * Users never see an update action: live propagation means the card
 * just shows "✓ Added to workspace" (see docs/catalog.md).
 *
 * Gates, in order:
 *   1. canManageAgents — installing changes the org's agent list, so it
 *      needs org owner/admin (same as manual agent creation).
 *   2. checkTemplateInstall — requiredPlan gate (SaaS). Applies on the
 *      re-sync path too: a downgraded org must not refresh a gated agent.
 *   3. checkAgentCountLimit — plan agent cap (SaaS). Skipped on the
 *      re-sync path (no new row).
 */
export async function POST(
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
  const template = await getTemplate(id);
  if (!template) {
    return NextResponse.json({ error: "Template not found" }, { status: 404 });
  }
  if (!template.isActive) {
    return NextResponse.json(
      { error: "This template is no longer available." },
      { status: 400 },
    );
  }
  if (template.origin === "builder") {
    // Builder-origin listings are NOT platform templates: installing one
    // through the managed-plugin path would create a live-reference row
    // from a listing whose endpoint column is a '' placeholder. The owned
    // copy install flow (different semantics — snapshot at install,
    // never re-synced) ships with the install batch; until then the
    // platform path refuses. The catalog list never surfaces builder
    // listings, so this is reachable only by a hand-held listing id.
    return NextResponse.json(
      { error: "Builder-origin listings can't be installed from this endpoint." },
      { status: 400 },
    );
  }

  const planLimited = await checkTemplateInstall(template, user.orgId);
  if (planLimited) return planLimited;

  const existingAgentId = await findInstalledAgentId(template.id, user.orgId);
  if (!existingAgentId) {
    // New install only: enforce the plan's agent-count cap (SaaS).
    const countLimited = await checkAgentCountLimit(user.orgId);
    if (countLimited) return countLimited;
  }

  try {
    const result = await installTemplate(template, user.orgId);
    return NextResponse.json(
      {
        agent: toPublicAgent(result.agent),
        installed: result.installed,
        updated: result.updated,
        template: toPublicTemplate(template),
      },
      { status: result.installed ? 201 : 200 },
    );
  } catch (err) {
    // Two transient conflicts get a 409 the client can just retry:
    //   - a lost install race whose fallback couldn't see the winner's row
    //     (a retry takes the plain re-sync path against the by-then-committed
    //     winner);
    //   - the installed row vanishing mid-call — its org deleted the agent
    //     between the lookup and the re-sync (a retry re-runs
    //     findInstalledAgentId, which now returns null, so it takes the
    //     fresh-install path).
    if (
      err instanceof TemplateInstallConflictError ||
      err instanceof TemplateInstallVanishedError
    ) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    logError("[catalog] install failed", err, {
      templateId: id,
      orgId: user.orgId,
    });
    return NextResponse.json(
      { error: "Couldn't install the template — please try again." },
      { status: 500 },
    );
  }
}
