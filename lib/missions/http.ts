/**
 * Shared HTTP plumbing for the mission session routes: auth, the
 * "missions disabled" 503, rate limiting, JSON parsing, and the action-error
 * → status mapping. Every mission route goes through `withMissionRoute` so
 * the 503 and auth behaviour cannot drift between endpoints.
 */

import { NextResponse } from "next/server";
import { getCurrentUser, type RequestUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import type { LimitName } from "@/lib/ratelimit/limits";
import { MissionActionError } from "./actions";
import { isMissionCallbackConfigured } from "./token";

type MissionLimit = Extract<
  LimitName,
  "missionRead" | "missionMutate" | "missionCreate"
>;

export function missionsNotConfiguredResponse(): NextResponse {
  return NextResponse.json(
    {
      error:
        "Missions are not configured on this deployment (MISSION_CALLBACK_SECRET is missing or too short).",
      code: "MISSIONS_NOT_CONFIGURED",
    },
    { status: 503, headers: { "Cache-Control": "no-store" } },
  );
}

export async function withMissionRoute(
  limit: MissionLimit,
  handler: (user: RequestUser) => Promise<Response>,
): Promise<Response> {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!isMissionCallbackConfigured()) {
    return missionsNotConfiguredResponse();
  }
  const limited = checkUserLimit(user.id, limit);
  if (limited) return limited;
  return handler(user);
}

export type JsonReadResult =
  | { ok: true; body: unknown }
  | { ok: false; response: NextResponse };

export async function readJson(
  request: Request,
  options: { allowEmpty?: boolean } = {},
): Promise<JsonReadResult> {
  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Invalid JSON body" },
        { status: 400 },
      ),
    };
  }
  if (raw.trim() === "") {
    if (options.allowEmpty) return { ok: true, body: {} };
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Invalid JSON body" },
        { status: 400 },
      ),
    };
  }
  try {
    return { ok: true, body: JSON.parse(raw) as unknown };
  } catch {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Invalid JSON body" },
        { status: 400 },
      ),
    };
  }
}

export function missionErrorResponse(err: unknown): Response {
  if (err instanceof MissionActionError) {
    return NextResponse.json(
      { error: err.message, code: err.code },
      { status: err.status },
    );
  }
  throw err;
}

/** API-list envelope for a mission, used by every mutating route. */
export function missionResponse(mission: unknown, status = 200): NextResponse {
  return NextResponse.json({ mission }, { status });
}
