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

/** Every session/control route body is a small JSON object; cap it at the
 *  same order as the report callback so a chunked request cannot make the
 *  route buffer unbounded memory before zod rejects it. */
export const MAX_JSON_BODY_BYTES = 256 * 1024;

async function readBoundedText(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; tooLarge: boolean }> {
  const body = request.body;
  if (!body) return { ok: true, text: "" };
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, tooLarge: true };
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return { ok: true, text };
  } catch {
    return { ok: false, tooLarge: false };
  } finally {
    reader.releaseLock();
  }
}

export async function readJson(
  request: Request,
  options: { allowEmpty?: boolean; maxBytes?: number } = {},
): Promise<JsonReadResult> {
  const bounded = await readBoundedText(request, options.maxBytes ?? MAX_JSON_BODY_BYTES);
  if (!bounded.ok) {
    return {
      ok: false,
      response: NextResponse.json(
        bounded.tooLarge
          ? { error: "Request body is too large." }
          : { error: "Invalid JSON body" },
        { status: bounded.tooLarge ? 413 : 400 },
      ),
    };
  }
  const raw = bounded.text;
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
