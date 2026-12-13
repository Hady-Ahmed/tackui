import { NextResponse } from "next/server";
import { resumeMission } from "@/lib/missions/actions";
import { missionErrorResponse, withMissionRoute } from "@/lib/missions/http";
import { toPublicMission } from "@/lib/missions/public";

/** POST /api/missions/:id/resume — resume a paused mission. */
export function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withMissionRoute("missionMutate", async (user) => {
    const { id } = await params;
    try {
      const mission = await resumeMission(
        { userId: user.id, orgId: user.orgId },
        id,
      );
      return NextResponse.json({ mission: toPublicMission(mission) });
    } catch (err) {
      return missionErrorResponse(err);
    }
  });
}
