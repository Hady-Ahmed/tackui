import { NextResponse } from "next/server";
import { steerMission } from "@/lib/missions/actions";
import {
  missionErrorResponse,
  readJson,
  withMissionRoute,
} from "@/lib/missions/http";
import { toPublicMission } from "@/lib/missions/public";
import { missionSteerSchema } from "@/lib/missions/schemas";
import { validationFailedResponse } from "@/lib/api/validation";

/** POST /api/missions/:id/steer — queue a message for the next prompt. */
export function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withMissionRoute("missionMutate", async (user) => {
    const { id } = await params;
    const json = await readJson(request);
    if (!json.ok) return json.response;
    const parsed = missionSteerSchema.safeParse(json.body);
    if (!parsed.success) return validationFailedResponse(parsed.error);

    try {
      const mission = await steerMission(
        { userId: user.id, orgId: user.orgId },
        id,
        parsed.data,
      );
      return NextResponse.json({ mission: toPublicMission(mission) });
    } catch (err) {
      return missionErrorResponse(err);
    }
  });
}
