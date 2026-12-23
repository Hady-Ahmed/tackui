/**
 * GET /api/knowledge/config — the DEPLOYMENT-level knowledge capability
 * signal for the builder form's create mode, proxied server-side from the
 * service's GET /platform/knowledge/config with the service token (the
 * /api/tools proxy pattern).
 *
 * Why this sits next to (not replaces) /api/agents/[id]/knowledge/config:
 * create mode has no agent yet, so there is no [id] to address the
 * per-agent proxy with — and the capability is deployment-wide anyway
 * (the per-agent route's docstring concedes its [id] is never looked up;
 * it exists only so the form's edit route owns the URL). This route drops
 * the dynamic segment and serves the same signal to the create-mode
 * preview, so a knowledge-disabled deployment can say so BEFORE the first
 * save instead of the preview over-promising and the edit page reversing
 * the message after it.
 *
 * Member-accessible (any signed-in org member can build agents — the same
 * gate /api/tools applies) and NOT author-gated: read-only capability
 * metadata (no corpus rows, no agent mutation), the same posture as both
 * /api/tools' palette data and the per-agent config route. Rate-limited
 * into the same `agentRead` bucket. Two distinct states ride the SAME
 * 200 shape, per fetchKnowledgeConfig's contract: `{enabled: true,
 * provider, model}` is "knowledge available", `{enabled: false, …,
 * unsupported: true}` is "the service answered and predates knowledge",
 * and `{enabled: false, …}` without the flag is "the service answered,
 * knowledge is off". A transport/5xx failure is the standard AgentosError
 * shaping (502/503) — the form treats it as "show the preview", NEVER a
 * "knowledge is off" claim. The opt-in includeKey=1 view also returns
 * the provider label and whether the signed-in caller has saved a key.
 */
import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { fetchKnowledgeConfig, AgentosError } from "@/lib/agents/builder";
import { fieldForDepKey, prettifyProviderLabel, providerForDepKey } from "@/lib/credentials/catalog";
import { getCredentialDecrypted } from "@/lib/credentials/credential-store";
import { logError } from "@/lib/log/error";

export async function GET(request: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const limited = checkUserLimit(user.id, "agentRead");
  if (limited) return limited;

  try {
    const config = await fetchKnowledgeConfig();
    if (config.enabled && new URL(request.url).searchParams.get("includeKey") === "1") {
      const depKey = `${config.provider}_api_key`;
      const provider = providerForDepKey(depKey);
      const field = fieldForDepKey(provider, depKey);
      const saved = await getCredentialDecrypted(user.id, provider);
      return NextResponse.json({
        ...config,
        key: { label: prettifyProviderLabel(provider), connected: Boolean(saved?.[field]) },
      }, { headers: { "Cache-Control": "private, no-store" } });
    }
    return NextResponse.json(config);
  } catch (err) {
    if (err instanceof AgentosError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    logError("[knowledge-config] unexpected error", err);
    return NextResponse.json(
      { error: "The agent builder is unavailable right now — please try again shortly." },
      { status: 502 },
    );
  }
}
