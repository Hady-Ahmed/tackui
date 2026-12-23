import type { AgentRequirements } from "./agents.config";
import { fieldForDepKey, providerForDepKey } from "@/lib/credentials/dep-keys";

export function toolCredentialContract(tool: AgentRequirements["tools"][number]) {
  const fields = tool.credentials?.length
    ? tool.credentials
    : tool.requiresKey
      ? [{ depKey: tool.requiresKey, label: "API key" }]
      : [];
  if (!fields.length) return null;
  return { provider: tool.provider ?? providerForDepKey(fields[0].depKey), fields };
}

/** The API-key fields declared by the installed agent. OAuth tools have their own setup. */
export function requiredCredentialFields(requirements: AgentRequirements) {
  const providers = new Map<string, Set<string>>();
  function add(provider: string, field: string) {
    const fields = providers.get(provider) ?? new Set<string>();
    fields.add(field);
    providers.set(provider, fields);
  }

  const { model, knowledge, tools } = requirements;
  if (model.requiresKey !== false && model.depKey) {
    add(providerForDepKey(model.depKey), "api_key");
  }
  if (knowledge?.provider) {
    const depKey = `${knowledge.provider}_api_key`;
    const provider = providerForDepKey(depKey);
    add(provider, fieldForDepKey(provider, depKey));
  }
  for (const tool of tools) {
    if (tool.connection) continue;
    const contract = toolCredentialContract(tool);
    if (!contract) continue;
    for (const { depKey } of contract.fields) {
      add(contract.provider, fieldForDepKey(contract.provider, depKey));
    }
  }
  return providers;
}
