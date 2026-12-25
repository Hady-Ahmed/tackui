import { chatHref } from "./agent-navigation";
import { prettifyProviderLabel } from "@/lib/credentials/label";

export type ChatSetupAction = {
  page: "/app/credentials" | "/app/connections" | "/app/mcp-servers";
  provider: string;
  label: string;
};

/** The run gate already sends structured blockers. Setup links come from
 * our own routes and provider IDs, regardless of the blocker message. */
export function chatSetupActions(payload: unknown): ChatSetupAction[] {
  if (!payload || typeof payload !== "object" || !("blockers" in payload) || !Array.isArray(payload.blockers)) return [];
  const actions = new Map<string, ChatSetupAction>();
  for (const blocker of payload.blockers as unknown[]) {
    if (blocker && typeof blocker === "object" && "resolution" in blocker && blocker.resolution === "add_connector") {
      actions.set("mcp", { page: "/app/mcp-servers", provider: "mcp", label: "Set up MCP servers" });
      continue;
    }
    if (!blocker || typeof blocker !== "object" || !("kind" in blocker) || !("provider" in blocker) ||
        typeof blocker.provider !== "string" || !/^[\w-]{1,100}$/.test(blocker.provider)) continue;
    const provider = blocker.provider;
    const name = prettifyProviderLabel(provider);
    if (blocker.kind === "secret") {
      const multiple = "fields" in blocker && Array.isArray(blocker.fields) && blocker.fields.length > 1;
      actions.set(`key:${provider}`, { page: "/app/credentials", provider, label: `Add ${name} ${multiple ? "credentials" : "key"}` });
    } else if (blocker.kind === "connection" && "stage" in blocker &&
      (blocker.stage === "app_credentials" || blocker.stage === "oauth" || blocker.stage === "scopes")) {
      actions.set(`connection:${provider}`, { page: "/app/connections", provider, label: `Connect ${name}` });
    }
  }
  return [...actions.values()];
}

export function chatSetupHref(action: Pick<ChatSetupAction, "page" | "provider">, returnTo: string): string {
  const params = new URLSearchParams({ return_to: returnTo });
  if (action.page === "/app/mcp-servers") return `${action.page}?${params}`;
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
