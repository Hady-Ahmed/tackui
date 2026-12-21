import { createAgent } from "@/lib/agents/agent-store";
import {
  buildComponentConfig, buildRequirements, createAgentosComponent, fetchAgentosModels,
  fetchBuilderTools, putPlatformCatalogModels, putPlatformCatalogTools,
} from "@/lib/agents/builder";
import { builderEndpoint } from "@/lib/config/agentos";
import { setCredential } from "@/lib/credentials/credential-store";
import { getPool } from "@/lib/db/pg";
import { saveConnectionApp, storeConnectionTokens } from "@/lib/integrations/connections";
import { AGENT_NAME, ETSY_ACCESS_TOKEN, MODEL_ID, MODEL_KEY, SHOP_ID } from "./scenario.mjs";

async function seedMissionAgent() {
  const [, , userId, orgId] = process.argv;
  if (!userId || !orgId) throw new Error("The Mission fixture requires a seeded user and workspace.");

  await putPlatformCatalogModels([{ slug: "openai-chat", enabled: true, models: [`openai-chat:${MODEL_ID}`] }]);
  await putPlatformCatalogTools([{ slug: "etsy", enabled: true }]);
  const [models, tools] = await Promise.all([fetchAgentosModels(), fetchBuilderTools()]);
  const model = models.find(({ id, provider }) => id === MODEL_ID && provider === "openai-chat");
  if (!model) throw new Error("AgentOS did not register the E2E model.");
  const componentId = "e2e-mission-agent";
  const endpoint = builderEndpoint(componentId);
  if (!endpoint) throw new Error("AgentOS is not configured for the Mission fixture.");
  const spec = {
    name: AGENT_NAME,
    instructions: "Review the test shop's draft when a listing review is requested.",
    tools: [{ name: "update_listing" }],
  };

  await createAgentosComponent({
    componentId, name: AGENT_NAME,
    config: buildComponentConfig(componentId, { ...spec, connectorIds: [] }, model, tools),
  });
  await createAgent({
    origin: "builder", remoteAgentId: componentId, authorUserId: userId,
    name: AGENT_NAME, description: "", endpoint, authMode: "none",
    requirements: buildRequirements({ ...spec, connectors: [] }, model, tools),
  }, orgId);
  await setCredential({ userId, provider: "openai", kind: "llm", fields: { api_key: MODEL_KEY } });
  await saveConnectionApp({
    userId, orgId, provider: "etsy", appName: "E2E Etsy app",
    appKey: "e2e-etsy-key", appSecret: "e2e-etsy-secret",
  });
  await storeConnectionTokens({
    userId, provider: "etsy", accessToken: ETSY_ACCESS_TOKEN, refreshToken: "e2e-refresh-token",
    accessExpiresAt: new Date(Date.now() + 3_600_000), accountId: String(SHOP_ID), accountName: "E2E Shop",
    scopes: ["shops_r", "listings_r", "listings_w"],
  });
}

seedMissionAgent().finally(() => getPool().end()).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
