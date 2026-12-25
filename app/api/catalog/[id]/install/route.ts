import { NextResponse } from "next/server";
import {
  getTemplate,
  findInstalledAgentId,
  installTemplate,
  installBuilderTemplate,
  toPublicTemplate,
  toPublicBuilderListing,
  BuilderSourceUnavailableError,
  TemplateInstallConflictError,
  TemplateInstallVanishedError,
} from "@/lib/catalog/template-store";
import { agentosErrorResponse, AgentosError } from "@/lib/agents/builder";
import { toPublicAgent } from "@/lib/agents/agent-store";
import { logError } from "@/lib/log/error";
import { getCurrentUser, canManageAgents } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { CatalogMcpContractUnavailable, CatalogMcpSetupRequired } from "@/lib/catalog/mcp-setup";
import { mcpSelectionsSchema } from "@/lib/connectors/mcp-contract";
import { z } from "zod";
import {
  checkAgentCountLimit,
  checkTemplateInstall,
} from "@/lib/plans/enforcement";

/**
 * POST /api/catalog/[id]/install — one-click install of a catalog
 * template into the caller's workspace.
 *
 * PLATFORM templates (managed-plugin model) are idempotent: installing an
 * already-installed template RE-SYNCS the stored config from the template
 * (endpoint fixes, secret rotation) onto the existing agent row — agent id
 * preserved, threads intact. Users never see an update action: live
 * propagation means the card just shows "✓ Added to workspace".
 *
 * BUILDER-origin listings install as OWNED COPIES (#412): the install
 * snapshots the author's agent as it exists at install moment and the copy
 * is never re-synced. The endpoint may still be CALLED when the org
 * already holds an install (stale client, double-click, API caller): the
 * builder branch recognizes the existing install and answers "already
 * installed" without touching the agent row — the card shows "✓ Added to
 * workspace" and stays that way. (If the installer deletes their copy, a
 * subsequent install is a brand-new install snapshotted at the new
 * moment.)
 *
 * Gates, in order (both branches):
 *   1. canManageAgents — installing changes the org's agent list, so it
 *      needs org owner/admin (same as manual agent creation).
 *   2. checkTemplateInstall — requiredPlan gate (SaaS). Builder listings
 *      carry no requiredPlan (free in v1 — BYOK), so the gate passes.
 *   3. checkAgentCountLimit — plan agent cap (SaaS). Skipped when the org
 *      already holds an install (no new row in either branch).
 */
const installBodySchema = z.object({ mcpServers: mcpSelectionsSchema.optional() });

export async function POST(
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

  const planLimited = await checkTemplateInstall(template, user.orgId);
  if (planLimited) return planLimited;

  const existingAgentId = await findInstalledAgentId(template.id, user.orgId);
  if (!existingAgentId) {
    // New install only: enforce the plan's agent-count cap (SaaS).
    const countLimited = await checkAgentCountLimit(user.orgId);
    if (countLimited) return countLimited;
  }

  if (template.origin === "builder") {
    const body = await request.text();
    const parsed = installBodySchema.safeParse(body.trim() ? parseInstallJson(body) : {});
    if (!parsed.success) {
      return NextResponse.json({ error: "The MCP server selection couldn’t be read." }, { status: 400 });
    }
    // Owned-copy install (#412): snapshot the source agent at install
    // moment, resolve the three KB states, never re-sync. The KB state in
    // the response describes what THIS call created (null + "none" on the
    // already-installed answer and for the without-knowledge flavor).
    try {
      const result = parsed.data.mcpServers
        ? await installBuilderTemplate(template, user.orgId, user.id, parsed.data.mcpServers)
        : await installBuilderTemplate(template, user.orgId, user.id);
      return NextResponse.json(
        {
          agent: toPublicAgent(result.agent),
          installed: result.installed,
          updated: result.updated,
          kb: result.kb,
          kbState: result.kbState,
          template: toPublicBuilderListing(template),
        },
        { status: result.installed ? 201 : 200 },
      );
    } catch (err) {
      if (err instanceof CatalogMcpSetupRequired) {
        return NextResponse.json({ code: "MCP_SETUP_REQUIRED", error: err.message, mcpSetup: err.setup }, { status: 409 });
      }
      if (err instanceof CatalogMcpContractUnavailable) {
        return NextResponse.json({ error: err.message }, { status: 409 });
      }
      // Same two transient conflicts as the platform path (a lost race
      // whose fallback couldn't see the winner's row; the installed row
      // vanishing mid-call) — 409, retryable.
      if (
        err instanceof TemplateInstallConflictError ||
        err instanceof TemplateInstallVanishedError
      ) {
        return NextResponse.json({ error: err.message }, { status: 409 });
      }
      // The listing is active but nothing installable stands behind it
      // (the author's agent row/component is gone or incomplete) — not
      // retryable.
      if (err instanceof BuilderSourceUnavailableError) {
        return NextResponse.json({ error: err.message }, { status: 400 });
      }
      if (err instanceof AgentosError) {
        return agentosErrorResponse(err);
      }
      logError("[catalog] builder install failed", err, {
        templateId: id,
        orgId: user.orgId,
      });
      return NextResponse.json(
        { error: "Couldn't install the template — please try again." },
        { status: 500 },
      );
    }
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

function parseInstallJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}
