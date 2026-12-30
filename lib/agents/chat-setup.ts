import { chatHref } from "./agent-navigation";
import { prettifyProviderLabel } from "@/lib/credentials/label";

export type ChatSetupAction = {
  page: "/app/credentials" | "/app/connections" | "/app/mcp-servers" | "/app/apps" | "/app/data-sources";
  provider: string;
  label: string;
};

export interface AgentSetupItem {
  key: string;
  message: string;
  action?: ChatSetupAction;
}

function actionFor(blocker: Record<string, unknown>): ChatSetupAction | undefined {
  if (blocker.code === "DATA_SOURCE_UNAVAILABLE") {
    return { page: "/app/data-sources", provider: "data-sources", label: "Open data sources" };
  }
  if (blocker.resolution === "add_connector") {
    return { page: "/app/mcp-servers", provider: "mcp", label: "Set up MCP servers" };
  }
  if (typeof blocker.provider !== "string" || !/^[\w-]{1,100}$/.test(blocker.provider)) return undefined;
  const provider = blocker.provider;
  const name = typeof blocker.providerLabel === "string" ? blocker.providerLabel : prettifyProviderLabel(provider);
  if (blocker.kind === "secret") {
    const multiple = Array.isArray(blocker.fields) && blocker.fields.length > 1;
    const detail = blocker.code === "APPROVED_MCP_TOKEN_MISSING" ? "token" : multiple ? "credentials" : "key";
    return { page: "/app/credentials", provider, label: `Add ${name} ${detail}` };
  }
  if (blocker.kind === "connection" && ["app_credentials", "oauth", "scopes"].includes(String(blocker.stage))) {
    return { page: blocker.code === "APP_CONNECTION_REQUIRED" ? "/app/apps" : "/app/connections", provider, label: `Connect ${name}` };
  }
}

export function agentSetupItems(payload: unknown): AgentSetupItem[] {
  if (!payload || typeof payload !== "object" || !("blockers" in payload) || !Array.isArray(payload.blockers)) return [];
  const items = new Map<string, AgentSetupItem>();
  for (const raw of payload.blockers as unknown[]) {
    if (!raw || typeof raw !== "object") continue;
    const blocker = raw as Record<string, unknown>;
    const action = actionFor(blocker);
    const message = typeof blocker.message === "string" ? blocker.message : action?.label;
    if (!message) continue;
    const key = action ? `${action.page}:${action.provider}` : message;
    if (!items.has(key)) items.set(key, { key, message, action });
  }
  return [...items.values()];
}

export function chatSetupActions(payload: unknown): ChatSetupAction[] {
  return agentSetupItems(payload).flatMap(({ action }) => action ? [action] : []);
}

export function chatSetupHref(action: Pick<ChatSetupAction, "page" | "provider">, returnTo: string): string {
  const params = new URLSearchParams({ return_to: returnTo });
  if (action.page === "/app/apps") params.set("app", action.provider);
  if (action.page === "/app/mcp-servers" || action.page === "/app/apps" || action.page === "/app/data-sources") return `${action.page}?${params}`;
  const fragment = action.page === "/app/credentials" ? "key" : "connection";
  return `${action.page}?${params}#${fragment}-${action.provider}`;
}

/** Only accept the two conversation identifiers used by chatHref. */
export function setupChatReturn(search: string): string | undefined {
  const value = new URLSearchParams(search).get("return_to");
  if (!value?.startsWith("/app?")) return undefined;
  const params = new URLSearchParams(value.slice(5));
  const agent = params.get("agent");
  const thread = params.get("thread");
  return agent && thread && agent.length <= 200 && thread.length <= 200 ? chatHref(agent, thread) : undefined;
}
