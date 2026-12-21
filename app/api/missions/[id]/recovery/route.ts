import { NextResponse } from "next/server";
import { z } from "zod";
import { validationFailedResponse } from "@/lib/api/validation";
import { reviewMissionFailure } from "@/lib/missions/actions";
import { missionErrorResponse, readJson, withMissionRoute } from "@/lib/missions/http";
import { toPublicMission } from "@/lib/missions/public";

const reviewSchema = z.object({
  reviewId: z.uuid(),
  note: z.string().trim().min(1).max(4000),
}).strict();

export function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withMissionRoute("missionMutate", async (user) => {
    const { id } = await params;
    const body = await readJson(request, { maxBytes: 24 * 1024 });
    if (!body.ok) return body.response;
    const input = reviewSchema.safeParse(body.body);
    if (!input.success) return validationFailedResponse(input.error);
    try {
      const mission = await reviewMissionFailure({ userId: user.id, orgId: user.orgId }, id, input.data);
      return NextResponse.json({ mission: toPublicMission(mission) });
    } catch (err) {
      return missionErrorResponse(err);
    }
  });
}
