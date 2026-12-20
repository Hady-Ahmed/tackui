import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { getAgent } from "@/lib/agents/agent-store";
import { builderEndpoint } from "@/lib/config/agentos";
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

/** POST /api/missions — create a mission on a builder agent. */
export function POST(request: Request) {
  return withMissionRoute("missionCreate", async (user) => {
    const json = await readJson(request);
    if (!json.ok) return json.response;

    const parsed = missionCreateSchema.safeParse(json.body);
    if (!parsed.success) return validationFailedResponse(parsed.error);
    const body = parsed.data;

    const agent = await getAgent(body.agentId, user.orgId);
    if (!agent || agent.origin !== "builder") {
      return NextResponse.json(
        {
          error:
            "Missions require an agent built with the agent builder in your workspace.",
          code: "MISSION_AGENT_INVALID",
        },
        { status: 400 },
      );
    }
    if (!agent.remoteAgentId || !builderEndpoint(agent.remoteAgentId)) {
      return NextResponse.json(
        {
          error:
            "This builder agent has no AgentOS component endpoint. The platform is not configured or the agent is stale.",
          code: "MISSION_AGENT_UNAVAILABLE",
        },
        { status: 503 },
      );
    }

    try {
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
          agentId: body.agentId,
          threadId: randomUUID(),
          title:
            body.title && body.title.trim()
              ? body.title.trim()
              : deriveMissionTitle(body.goal),
          goal: body.goal,
          successCriteria: body.successCriteria ?? null,
          constraints: body.constraints ?? null,
          approvalMode: body.approvalMode,
          toolPolicy: body.toolPolicy,
          spendingPolicy: body.spendingPolicy,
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
      return missionErrorResponse(err);
    }
  });
}
