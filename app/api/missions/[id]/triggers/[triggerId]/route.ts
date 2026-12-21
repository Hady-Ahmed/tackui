import { NextResponse } from "next/server";
import { validationFailedResponse } from "@/lib/api/validation";
import { readJson, withMissionRoute } from "@/lib/missions/http";
import { missionTriggerUpdateSchema } from "@/lib/missions/trigger-events";
import { deleteMissionTrigger, TriggerError, updateMissionTrigger } from "@/lib/missions/trigger-store";

const noStore = { "Cache-Control": "no-store" };
type Params = { params: Promise<{ id: string; triggerId: string }> };

function triggerError(err: unknown) {
  if (err instanceof TriggerError) {
    return NextResponse.json({ error: err.message }, { status: err.status, headers: noStore });
  }
  throw err;
}

export function PATCH(request: Request, { params }: Params) {
  return withMissionRoute("missionMutate", async (user) => {
    const { id, triggerId } = await params;
    const body = await readJson(request);
    if (!body.ok) return body.response;
    const parsed = missionTriggerUpdateSchema.safeParse(body.body);
    if (!parsed.success) return validationFailedResponse(parsed.error);
    try {
      return NextResponse.json(await updateMissionTrigger(
        id, triggerId, { userId: user.id, orgId: user.orgId }, parsed.data,
      ), { headers: noStore });
    } catch (err) {
      return triggerError(err);
    }
  });
}

export function DELETE(_request: Request, { params }: Params) {
  return withMissionRoute("missionMutate", async (user) => {
    const { id, triggerId } = await params;
    try {
      await deleteMissionTrigger(id, triggerId, { userId: user.id, orgId: user.orgId });
      return new NextResponse(null, { status: 204, headers: noStore });
    } catch (err) {
      return triggerError(err);
    }
  });
}
