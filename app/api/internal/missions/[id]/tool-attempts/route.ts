import { NextResponse } from "next/server";
import { readJson } from "@/lib/missions/http";
import { recordMissionToolAttempt } from "@/lib/missions/recovery";
import { missionToolNameSchema } from "@/lib/missions/setup";
import { missionCallbackConfigured, MissionTokenError, verifyMissionCallbackToken } from "@/lib/missions/token";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { z } from "zod";

const attemptSchema = z.object({ tool: missionToolNameSchema }).strict();

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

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
  const { id } = await params;
  if (claims.missionId !== id || !claims.runId || !claims.allowMissionTools) {
    return json({ error: "Token does not authorize this mission run." }, 403);
  }
  const limited = checkUserLimit(claims.userId, "missionToolAttempt");
  if (limited) {
    limited.headers.set("Cache-Control", "no-store");
    return limited;
  }
  const body = await readJson(request, { maxBytes: 2048 });
  if (!body.ok) {
    body.response.headers.set("Cache-Control", "no-store");
    return body.response;
  }
  const parsed = attemptSchema.safeParse(body.body);
  if (!parsed.success) return json({ error: "Invalid tool attempt." }, 400);
  const status = await recordMissionToolAttempt(claims, parsed.data.tool);
  return status === 200 ? json({ authorized: true }) : json({ error: "Tool attempt unavailable." }, status);
}
