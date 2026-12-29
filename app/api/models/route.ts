/**
 * GET /api/models — the builder's model picker source.
 *
 * Server-side proxy to the AgentOS /platform/models catalog (service
 * token — the catalog is admin-only on the AgentOS; tackui re-exposes it
 * to signed-in org members for the builder UI). TackUI also offers its
 * fixed OpenRouter router when the deployment has a shared key.
 * `requiresKey` tells the picker whether the runner needs their own key.
 */
import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { fetchAgentosModels, AgentosError } from "@/lib/agents/builder";
import { DIRECT_CHAT_ENABLED, DIRECT_CHAT_OPENROUTER_API_KEY } from "@/lib/config/agentos";
import { logError } from "@/lib/log/error";

export async function GET() {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const limited = checkUserLimit(user.id, "agentRead");
  if (limited) return limited;

  try {
    const models = await fetchAgentosModels();
    return NextResponse.json({
      directChatFreeAvailable: Boolean(DIRECT_CHAT_ENABLED && DIRECT_CHAT_OPENROUTER_API_KEY),
      models: models.map((m) => ({
        provider: m.provider,
        id: m.id,
        // The plan-based platform tier remains dormant.
        platformTier: m.platform_tier,
        // False for keyless providers and the deployment-backed free router.
        requiresKey: m.requires_key,
        // The vendor's declared dep key (null for keyless providers — both
        // openai doors share "openai_api_key") and the agno registry binding
        // name. buildRequirements persists both into the requirements
        // snapshot; the builder badge routes keys through the dep key.
        depKey: m.dep_key,
        name: m.name,
      })),
    });
  } catch (err) {
    if (err instanceof AgentosError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    logError("[models] unexpected error", err);
    return NextResponse.json(
      { error: "The agent builder is unavailable right now — please try again shortly." },
      { status: 502 },
    );
  }
}
