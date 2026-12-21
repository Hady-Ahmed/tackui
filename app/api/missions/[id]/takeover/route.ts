import { NextResponse } from "next/server";
import { takeOverMission } from "@/lib/missions/actions";
import { missionErrorResponse, withMissionRoute } from "@/lib/missions/http";
import { toPublicMission } from "@/lib/missions/public";

export function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withMissionRoute("missionMutate", async (user) => {
    const { id } = await params;
    try {
      const mission = await takeOverMission({ userId: user.id, orgId: user.orgId }, id);
      return NextResponse.json({ mission: toPublicMission(mission) });
    } catch (err) {
      return missionErrorResponse(err);
    }
  });
}
