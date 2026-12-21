import { NextResponse } from "next/server";
import { pauseMission } from "@/lib/missions/actions";
import { missionErrorResponse, withMissionRoute } from "@/lib/missions/http";
import { toPublicMission } from "@/lib/missions/public";

/** POST /api/missions/:id/pause — pause now, or after the current cycle. */
export function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withMissionRoute("missionMutate", async (user) => {
    const { id } = await params;
    try {
      const mission = await pauseMission(
        { userId: user.id, orgId: user.orgId },
        id,
      );
      return NextResponse.json({ mission: toPublicMission(mission) });
    } catch (err) {
      return missionErrorResponse(err);
    }
  });
}
