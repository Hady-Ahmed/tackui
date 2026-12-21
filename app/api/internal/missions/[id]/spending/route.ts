import { NextResponse } from "next/server";
import { validationFailedResponse } from "@/lib/api/validation";
import { readJson } from "@/lib/missions/http";
import { spendingReservationSchema } from "@/lib/missions/spending-policy";
import { reserveMissionSpending } from "@/lib/missions/spending";
import { missionCallbackConfigured, MissionTokenError, verifyMissionCallbackToken } from "@/lib/missions/token";
import { checkUserLimit } from "@/lib/ratelimit/middleware";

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
  const limited = checkUserLimit(claims.userId, "missionCallback");
  if (limited) {
    limited.headers.set("Cache-Control", "no-store");
    return limited;
  }

  const { id } = await params;
  if (claims.missionId !== id) return json({ error: "Token does not match the mission." }, 403);
  const body = await readJson(request);
  if (!body.ok) {
    body.response.headers.set("Cache-Control", "no-store");
    return body.response;
  }
  const parsed = spendingReservationSchema.safeParse(body.body);
  if (!parsed.success) {
    const response = validationFailedResponse(parsed.error);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
  const result = await reserveMissionSpending(claims, parsed.data);
  switch (result.status) {
    case "authorized": return json({ authorized: true, amount: result.amount });
    case "limit": return json({ code: "MISSION_SPENDING_LIMIT" }, 409);
    case "unpriced": return json({ code: "MISSION_SPENDING_UNPRICED" }, 409);
    case "mismatch": return json({ code: "MISSION_TOKEN_MISMATCH" }, 403);
    case "not_found": return json({ code: "MISSION_NOT_FOUND" }, 404);
    default: return json({ code: "MISSION_SPENDING_UNAVAILABLE" }, 409);
  }
}
