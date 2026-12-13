import { NextResponse } from "next/server";
import {
  resolveBlocker,
  type MissionActor,
} from "@/lib/missions/actions";
import {
  missionErrorResponse,
  readJson,
  withMissionRoute,
} from "@/lib/missions/http";
import { toPublicMission } from "@/lib/missions/public";
import { blockerResolveSchema } from "@/lib/missions/schemas";
import { validationFailedResponse } from "@/lib/api/validation";

/**
 * POST /api/missions/:id/blockers/:bid/resolve — resolve one open blocker
 * from an idle (blocked) mission. The transition is synchronous: blocked
 * missions hold no worker lease, so the route cancels the blocker and queues
 * the mission in one transaction.
 */
export function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; bid: string }> },
) {
  return withMissionRoute("missionMutate", async (user) => {
    const { id, bid } = await params;
    const json = await readJson(request);
    if (!json.ok) return json.response;
    const parsed = blockerResolveSchema.safeParse(json.body);
    if (!parsed.success) return validationFailedResponse(parsed.error);

    const actor: MissionActor = { userId: user.id, orgId: user.orgId };
    try {
      const mission = await resolveBlocker(actor, id, bid, parsed.data.resolution);
      return NextResponse.json(
        { mission: toPublicMission(mission), blocker: null },
        { headers: { "Cache-Control": "no-store" } },
      );
    } catch (err) {
      return missionErrorResponse(err);
    }
  });
}
