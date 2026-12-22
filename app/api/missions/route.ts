import { AgentosError, BuilderValidationError } from "@/lib/agents/builder";
import { validateMissionSetup } from "@/lib/missions/execution";
import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import {
  createMissionTx,
  countActiveMissionsTx,
  deriveMissionTitle,
  listMissionsForUser,
  withUserMissionLock,
} from "@/lib/missions/store";
import {
  MissionActionError,
  activeMissionLimit,
} from "@/lib/missions/actions";
import { missionCreateSchema } from "@/lib/missions/schemas";
import { toPublicMission } from "@/lib/missions/public";
import {
  missionErrorResponse,
  readJson,
  withMissionRoute,
} from "@/lib/missions/http";
import { validationFailedResponse } from "@/lib/api/validation";

/** GET /api/missions — the launcher's missions, newest first. */
export function GET() {
  return withMissionRoute("missionRead", async (user) => {
    const missions = await listMissionsForUser(user.id, user.orgId);
    return NextResponse.json(missions.map(toPublicMission), {
      headers: { "Cache-Control": "no-store" },
    });
  });
}

/** POST /api/missions — create a mission. */
export function POST(request: Request) {
  return withMissionRoute("missionCreate", async (user) => {
    const json = await readJson(request);
    if (!json.ok) return json.response;

    const parsed = missionCreateSchema.safeParse(json.body);
    if (!parsed.success) return validationFailedResponse(parsed.error);
    const body = parsed.data;

    try {
      await validateMissionSetup(user.orgId, body.model, body.tools);
      const mission = await withUserMissionLock(user.id, async (client) => {
        const active = await countActiveMissionsTx(client, user.id);
        if (active >= activeMissionLimit()) {
          throw new MissionActionError(
            409,
            "MISSION_LIMIT",
            `You already have ${activeMissionLimit()} active missions. Stop or complete one first.`,
          );
        }
        return createMissionTx(client, {
          orgId: user.orgId,
          userId: user.id,
          userName: user.name,
          userEmail: user.email,
          userRole: user.role,
          model: body.model,
          tools: body.tools,
          ownerAlerts: body.ownerAlerts,
          threadId: randomUUID(),
          title:
            body.title && body.title.trim()
              ? body.title.trim()
              : deriveMissionTitle(body.goal),
          goal: body.goal,
          successCriteria: body.successCriteria ?? null,
          constraints: body.constraints ?? null,
          maxCycles: body.maxCycles,
          cycleTimeoutMinutes: body.cycleTimeoutMinutes,
          schedule: body.schedule,
          startOnSchedule: body.startOnSchedule,
          quietHours: body.quietHours ?? null,
          minWakeMinutes: body.minWakeMinutes,
          emailNotifications: body.emailNotifications,
        });
      });
      return NextResponse.json(
        { mission: toPublicMission(mission) },
        { status: 201, headers: { "Cache-Control": "no-store" } },
      );
    } catch (err) {
      if (err instanceof BuilderValidationError || err instanceof AgentosError) {
        return NextResponse.json({ error: err.message }, { status: err instanceof AgentosError ? err.status : 400 });
      }
      return missionErrorResponse(err);
    }
  });
}
