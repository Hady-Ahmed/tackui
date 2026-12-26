import { NextResponse } from "next/server";
import { AgentosError, fetchAgentosModels, fetchBuilderTools } from "@/lib/agents/builder";
import type { FirstAgentOptions } from "@/lib/agents/agent-navigation";
import { canManageAgents, getCurrentUser } from "@/lib/auth/context";
import { listCatalogSurface } from "@/lib/catalog/template-store";
import { AGENTOS_ENABLED, AGENTOS_MISCONFIGURED } from "@/lib/config/agentos";
import { logError } from "@/lib/log/error";
import { getEnforcementLimits, planSatisfies } from "@/lib/plans/enforcement";
import { checkUserLimit } from "@/lib/ratelimit/middleware";

async function canUseBuilder() {
  if (!AGENTOS_ENABLED || AGENTOS_MISCONFIGURED) return false;
  try {
    const models = await fetchAgentosModels();
    if (models.length === 0) return false;
    await fetchBuilderTools();
    return true;
  } catch (error) {
    if (!(error instanceof AgentosError)) logError("[onboarding] builder check failed", error);
    return false;
  }
}

export async function GET() {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const limited = checkUserLimit(user.id, "agentRead");
  if (limited) return limited;

  try {
    const canConnect = await canManageAgents(user);
    const [canBuild, catalog, enforcement] = await Promise.all([
      canUseBuilder(),
      canConnect ? listCatalogSurface() : [],
      canConnect ? getEnforcementLimits(user.orgId) : null,
    ]);
    const options: FirstAgentOptions = {
      canBrowseCatalog: enforcement !== null && catalog.some((entry) => entry.origin === "builder"
        ? canBuild
        : !entry.requiredPlan || planSatisfies(enforcement.plan, entry.requiredPlan)),
      canBuild,
      canConnect,
    };
    return NextResponse.json(options, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    logError("[onboarding] availability check failed", error);
    return NextResponse.json({ error: "Couldn’t load agent setup options." }, { status: 502 });
  }
}
