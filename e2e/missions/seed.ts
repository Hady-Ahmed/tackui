import { putPlatformCatalogModels, putPlatformCatalogTools } from "@/lib/agents/builder";
import { upsertConnector } from "@/lib/connectors/connector-store";
import { upsertPlatformConnector } from "@/lib/connectors/platform-sync";
import { setCredential } from "@/lib/credentials/credential-store";
import { getPool } from "@/lib/db/pg";
import { saveConnectionApp, storeConnectionTokens } from "@/lib/integrations/connections";
import { ETSY_ACCESS_TOKEN, MODEL_ID, MODEL_KEY, SHOP_ID, PROVIDER_URL } from "./scenario.mjs";

async function seedMissionServices() {
  const [, , userId, orgId] = process.argv;
  if (!userId || !orgId) throw new Error("The Mission fixture requires a seeded user and workspace.");

  await putPlatformCatalogModels([{ slug: "openai-chat", enabled: true, models: [`openai-chat:${MODEL_ID}`] }]);
  await putPlatformCatalogTools([{ slug: "etsy", enabled: true }]);
  const connector = await upsertConnector({
    orgId, name: "test-orders", url: `${PROVIDER_URL}/mcp`, token: "fixture-connector-token",
  });
  await upsertPlatformConnector(connector);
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

seedMissionServices().finally(() => getPool().end()).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
