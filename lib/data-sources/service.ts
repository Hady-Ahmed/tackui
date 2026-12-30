import { agentosRequest } from "@/lib/agents/builder";
import { assertSafeUrl, UnsafeUrlError } from "@/lib/net/safe-fetch";
import type { DataSourceInput, DataSourceSettings } from "./contract";

export function privateDataSourcesAllowed() {
  return process.env.SAAS_MODE !== "true" && process.env.ALLOW_PRIVATE_ENDPOINTS === "true";
}

export async function validateDataSourceEndpoint(settings: DataSourceSettings) {
  if (settings.engine === "snowflake") return;
  if (!settings.tls && !privateDataSourcesAllowed()) {
    throw new UnsafeUrlError("TLS is required for this database connection.");
  }
  const host = settings.host.includes(":") ? `[${settings.host}]` : settings.host;
  await assertSafeUrl(`https://${host}:${settings.port}/`);
}

export function probeDataSource(source: DataSourceInput) {
  return agentosRequest<{ connected: true; objects: string[] } | { connected: false; reason: "endpoint" | "connection" | "driver" }>("POST", "/platform/data-sources/test", source);
}
