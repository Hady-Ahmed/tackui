import { NextResponse } from "next/server";
import {
  saveBlockerSecret,
  type MissionActor,
} from "@/lib/missions/actions";
import {
  missionErrorResponse,
  readJson,
  withMissionRoute,
} from "@/lib/missions/http";
import { toPublicBlocker, toPublicMission } from "@/lib/missions/public";
import { blockerSecretSchema } from "@/lib/missions/schemas";
import { validationFailedResponse } from "@/lib/api/validation";

/**
 * POST /api/missions/:id/blockers/:bid/secret — write-only credential save
 * for a `needs_secret` blocker. The value is stored encrypted, never echoed
 * or logged; the blocker is then resolved in a second transaction so a failed
 * resolve can never roll the credential write back.
 */
export function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; bid: string }> },
) {
  return withMissionRoute("missionMutate", async (user) => {
    const { id, bid } = await params;
    const json = await readJson(request);
    if (!json.ok) return json.response;
    const parsed = blockerSecretSchema.safeParse(json.body);
    if (!parsed.success) return validationFailedResponse(parsed.error);

    const actor: MissionActor = { userId: user.id, orgId: user.orgId };
    try {
      const result = await saveBlockerSecret(actor, id, bid, {
        provider: parsed.data.provider,
        values: parsed.data.values,
      });
      return NextResponse.json(
        {
          mission: toPublicMission(result.mission),
          blocker: toPublicBlocker(result.blocker),
          resolved: result.resolved,
          ...(result.warning ? { warning: result.warning } : {}),
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    } catch (err) {
      return missionErrorResponse(err);
    }
  });
}
