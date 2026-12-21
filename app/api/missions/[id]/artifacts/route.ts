/**
 * GET /api/missions/:id/artifacts — metadata for the Artifacts tab.
 * Private to the launcher (same ownership check as the mission detail).
 */

import { NextResponse } from "next/server";
import { getMissionForUser } from "@/lib/missions/store";
import { withMissionRoute } from "@/lib/missions/http";
import {
  listMissionArtifacts,
  toPublicArtifact,
} from "@/lib/storage/artifacts";

export function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withMissionRoute("missionRead", async (user) => {
    const { id } = await params;
    const mission = await getMissionForUser(id, user.id, user.orgId);
    if (!mission) {
      return NextResponse.json(
        { error: "Mission not found", code: "MISSION_NOT_FOUND" },
        { status: 404, headers: { "Cache-Control": "no-store" } },
      );
    }
    const artifacts = await listMissionArtifacts(mission.id);
    return NextResponse.json(artifacts.map(toPublicArtifact), {
      headers: { "Cache-Control": "no-store" },
    });
  });
}
