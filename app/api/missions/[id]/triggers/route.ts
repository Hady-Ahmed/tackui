import { NextResponse } from "next/server";
import { validationFailedResponse } from "@/lib/api/validation";
import { readJson, withMissionRoute } from "@/lib/missions/http";
import { getMissionForUser } from "@/lib/missions/store";
import { missionTriggerCreateSchema } from "@/lib/missions/trigger-events";
import { createMissionTrigger, listMissionTriggers, TriggerError } from "@/lib/missions/trigger-store";

const noStore = { "Cache-Control": "no-store" };

export function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withMissionRoute("missionRead", async (user) => {
    const { id } = await params;
    if (!await getMissionForUser(id, user.id, user.orgId)) {
      return NextResponse.json({ error: "Mission not found." }, { status: 404, headers: noStore });
    }
    return NextResponse.json({ triggers: await listMissionTriggers(id) }, { headers: noStore });
  });
}

export function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withMissionRoute("missionMutate", async (user) => {
    const { id } = await params;
    const body = await readJson(request);
    if (!body.ok) return body.response;
    const parsed = missionTriggerCreateSchema.safeParse(body.body);
    if (!parsed.success) return validationFailedResponse(parsed.error);
    try {
      const result = await createMissionTrigger(
        id, { userId: user.id, orgId: user.orgId }, parsed.data.source, parsed.data.label,
      );
      return NextResponse.json(result, { status: 201, headers: noStore });
    } catch (err) {
      if (err instanceof TriggerError) {
        return NextResponse.json({ error: err.message }, { status: err.status, headers: noStore });
      }
      throw err;
    }
  });
}
