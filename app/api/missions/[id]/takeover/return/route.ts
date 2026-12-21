import { NextResponse } from "next/server";
import { z } from "zod";
import { validationFailedResponse } from "@/lib/api/validation";
import { handBackMission } from "@/lib/missions/actions";
import { missionErrorResponse, readJson, withMissionRoute } from "@/lib/missions/http";
import { toPublicMission } from "@/lib/missions/public";

const handoffSchema = z.object({
  requestedAt: z.iso.datetime(),
  note: z.string().trim().max(4000).optional(),
}).strict();

export function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withMissionRoute("missionMutate", async (user) => {
    const { id } = await params;
    const body = await readJson(request, { allowEmpty: true, maxBytes: 24 * 1024 });
    if (!body.ok) return body.response;
    const input = handoffSchema.safeParse(body.body);
    if (!input.success) return validationFailedResponse(input.error);
    try {
      const mission = await handBackMission({ userId: user.id, orgId: user.orgId }, id, input.data);
      return NextResponse.json({ mission: toPublicMission(mission) });
    } catch (err) {
      return missionErrorResponse(err);
    }
  });
}
