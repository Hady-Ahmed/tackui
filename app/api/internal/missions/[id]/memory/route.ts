import { NextResponse } from "next/server";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { validationFailedResponse } from "@/lib/api/validation";
import { readJson } from "@/lib/missions/http";
import { searchMissionMemory } from "@/lib/missions/memory";
import { missionMemorySearchSchema } from "@/lib/missions/schemas";
import { getMission, getMissionCycle } from "@/lib/missions/store";
import {
  missionCallbackConfigured,
  MissionTokenError,
  verifyMissionCallbackToken,
} from "@/lib/missions/token";

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

/** Read-only recall for the current mission run. Requests carry the search
 * terms in the body so they stay out of access logs. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!missionCallbackConfigured()) return json({ error: "Mission callbacks are unavailable." }, 503);
  const token = /^Bearer ([^\s]+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) return json({ error: "Missing mission token." }, 401);
  let claims;
  try {
    claims = verifyMissionCallbackToken(token);
  } catch (err) {
    if (err instanceof MissionTokenError) {
      return json({ error: "Mission token unavailable or invalid." }, err.code === "MISSIONS_NOT_CONFIGURED" ? 503 : 401);
    }
    throw err;
  }
  const limited = checkUserLimit(claims.userId, "missionCallback");
  if (limited) {
    limited.headers.set("Cache-Control", "no-store");
    return limited;
  }

  const { id } = await params;
  if (claims.missionId !== id) return json({ error: "Token does not match the mission." }, 403);
  const mission = await getMission(id);
  if (!mission) return json({ error: "Mission not found." }, 404);
  if (mission.orgId !== claims.orgId || mission.userId !== claims.userId) {
    return json({ error: "Token does not match the mission owner." }, 403);
  }
  const cycle = await getMissionCycle(claims.cycleId);
  if (!cycle) return json({ error: "Mission cycle not found." }, 404);
  if (cycle.missionId !== mission.id) return json({ error: "Token does not match the cycle." }, 403);
  if (mission.status !== "running" || cycle.status !== "running" ||
      !mission.leaseExpiresAt || mission.leaseExpiresAt <= new Date()) {
    return json({ error: "This mission cycle is no longer running." }, 409);
  }

  const body = await readJson(request);
  if (!body.ok) {
    body.response.headers.set("Cache-Control", "no-store");
    return body.response;
  }
  const parsed = missionMemorySearchSchema.safeParse(body.body);
  if (!parsed.success) {
    const response = validationFailedResponse(parsed.error);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
  return json({ memories: await searchMissionMemory(id, parsed.data.query, parsed.data.kind) });
}
