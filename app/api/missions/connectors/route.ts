import { NextResponse } from "next/server";
import { agentosRequest } from "@/lib/agents/builder";
import { listConnectors } from "@/lib/connectors/connector-store";
import { withMissionRoute } from "@/lib/missions/http";
import { missionToolNameSchema } from "@/lib/missions/setup";
import { z } from "zod";

const discoverySchema = z.object({
  tools: z.array(z.object({
    name: missionToolNameSchema,
    description: z.string().nullish(),
  })),
});

export function GET() {
  return withMissionRoute("missionRead", async (user) => {
    const connectors = await listConnectors(user.orgId);
    const groups = await Promise.all(connectors.map(async (connector) => {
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
    }));
    return NextResponse.json({ connectors: groups }, { headers: { "Cache-Control": "no-store" } });
  });
}
