import { NextResponse } from "next/server";
import { reopenMission } from "@/lib/missions/actions";
import {
  missionErrorResponse,
  readJson,
  withMissionRoute,
} from "@/lib/missions/http";
import { toPublicMission } from "@/lib/missions/public";
import { missionReopenSchema } from "@/lib/missions/schemas";
import { validationFailedResponse } from "@/lib/api/validation";

/** POST /api/missions/:id/reopen — reply/Continue a completed mission. */
export function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withMissionRoute("missionMutate", async (user) => {
    const { id } = await params;
    const json = await readJson(request, { allowEmpty: true });
    if (!json.ok) return json.response;
    const parsed = missionReopenSchema.safeParse(json.body);
    if (!parsed.success) return validationFailedResponse(parsed.error);

    try {
      const mission = await reopenMission(
        { userId: user.id, orgId: user.orgId },
        id,
        parsed.data.message,
      );
      return NextResponse.json({ mission: toPublicMission(mission) });
    } catch (err) {
      return missionErrorResponse(err);
    }
  });
}
