import { appActionCatalog } from "@/lib/integrations/composio/action-catalog-http";
import { withMissionRoute } from "@/lib/missions/http";

export function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  return withMissionRoute("missionRead", async () => appActionCatalog(request, (await params).slug));
}
