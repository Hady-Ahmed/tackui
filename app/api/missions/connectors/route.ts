import { NextResponse } from "next/server";
import { connectorToolCatalog } from "@/lib/connectors/tool-catalog";
import { listConnectors } from "@/lib/connectors/connector-store";
import { withMissionRoute } from "@/lib/missions/http";

export function GET() {
  return withMissionRoute("missionRead", async (user) => {
    const connectors = await listConnectors(user.orgId);
    const groups = await Promise.all(connectors.map(connectorToolCatalog));
    return NextResponse.json({ connectors: groups }, { headers: { "Cache-Control": "no-store" } });
  });
}
