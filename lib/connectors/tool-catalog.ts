import { z } from "zod";
import { agentosRequest } from "@/lib/agents/builder";
import type { Connector } from "@/lib/connectors/connector-store";
import { toolFunctionNameSchema } from "@/lib/tools/permissions";

const discoverySchema = z.object({
  tools: z.array(z.object({
    name: toolFunctionNameSchema,
    description: z.string().nullish(),
  })),
});

export async function connectorToolCatalog(connector: Connector) {
  const group = { id: connector.id, name: connector.name };
  if (connector.tokenUndecryptable) {
    return { ...group, tools: [], error: "The connector token needs to be saved again." };
  }
  try {
    const result = await agentosRequest<unknown>(
      "POST", `/platform/connectors/${encodeURIComponent(connector.id)}/tools`,
      { token: connector.token },
    );
    return { ...group, tools: discoverySchema.parse(result).tools };
  } catch {
    return { ...group, tools: [], error: "Could not list tools from this connector." };
  }
}
