import { NextResponse } from "next/server";
import {
  resolveApproval,
  type MissionActor,
} from "@/lib/missions/actions";
import {
  missionErrorResponse,
  readJson,
  withMissionRoute,
} from "@/lib/missions/http";
import { toPublicMission } from "@/lib/missions/public";
import { approvalDecisionSchema } from "@/lib/missions/schemas";
import { validationFailedResponse } from "@/lib/api/validation";

/**
 * POST /api/missions/:id/approvals/:bid — accept or deny a tool-level or
 * protocol-level approval. The route is the executor: it checks budget
 * headroom, records the decision on the blocker, and queues the mission.
 * The worker's next claim resumes a `waiting_approval` cycle (tool-level) or
 * starts a fresh cycle with the decision message (protocol-level).
 */
export function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; bid: string }> },
) {
  return withMissionRoute("missionMutate", async (user) => {
    const { id, bid } = await params;
    const json = await readJson(request);
    if (!json.ok) return json.response;
    const parsed = approvalDecisionSchema.safeParse(json.body);
    if (!parsed.success) return validationFailedResponse(parsed.error);

    const actor: MissionActor = { userId: user.id, orgId: user.orgId };
    try {
      const mission = await resolveApproval(actor, id, bid, parsed.data);
      return NextResponse.json(
        { mission: toPublicMission(mission), blocker: null, resolved: true },
        { headers: { "Cache-Control": "no-store" } },
      );
    } catch (err) {
      return missionErrorResponse(err);
    }
  });
}
