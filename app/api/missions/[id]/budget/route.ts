import { NextResponse } from "next/server";
import { topUpBudget } from "@/lib/missions/actions";
import {
  missionErrorResponse,
  readJson,
  withMissionRoute,
} from "@/lib/missions/http";
import { toPublicMission } from "@/lib/missions/public";
import { missionBudgetSchema } from "@/lib/missions/schemas";
import { validationFailedResponse } from "@/lib/api/validation";

/** POST /api/missions/:id/budget — absolute top-up; resumes a budget pause. */
export function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withMissionRoute("missionMutate", async (user) => {
    const { id } = await params;
    const json = await readJson(request);
    if (!json.ok) return json.response;
    const parsed = missionBudgetSchema.safeParse(json.body);
    if (!parsed.success) return validationFailedResponse(parsed.error);

    try {
      const mission = await topUpBudget(
        { userId: user.id, orgId: user.orgId },
        id,
        parsed.data.maxCycles,
      );
      return NextResponse.json({ mission: toPublicMission(mission) });
    } catch (err) {
      return missionErrorResponse(err);
    }
  });
}
