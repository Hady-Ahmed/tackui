/**
 * POST /api/internal/missions/:id/artifacts — the dispatcher's `save_artifact`
 * callback (plan §12.2). Machine-to-machine: auth is the mission token in
 * `Authorization: Bearer <token>` ONLY, exactly like the report route.
 *
 * The token is cycle-bound. A LATE upload is accepted (the cycle may already
 * be settled) as long as the token is unexpired, the mission is not deleted or
 * cancelled, and the cycle belongs to that mission. Response is the artifact
 * id only: no URL, no token, no signed link.
 */

import { NextResponse } from "next/server";
import { validationFailedResponse } from "@/lib/api/validation";
import { getMission, getMissionCycle } from "@/lib/missions/store";
import {
  MissionTokenInvalidError,
  MissionTokenNotConfiguredError,
  missionCallbackConfigured,
  verifyMissionCallbackToken,
} from "@/lib/missions/token";
import type { MissionCallbackClaims } from "@/lib/missions/token";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import {
  ArtifactError,
  MAX_ARTIFACT_REQUEST_BYTES,
  saveArtifactSchema,
  saveMissionArtifact,
} from "@/lib/storage/artifacts";

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
}

function methodNotAllowed(): NextResponse {
  return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "POST" });
}

export const GET = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;

function readBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer ([^\s]+)$/.exec(header);
  return match?.[1] ?? null;
}

type BoundedBody = { ok: true; text: string } | { ok: false };

/**
 * Read the body with a hard byte cap counted as it arrives. A `content-length`
 * header is advisory; a chunked or lying request must not bypass the cap or
 * buffer unbounded data. 35 MB allows a 25 MB binary after base64 inflation.
 */
async function readBodyWithLimit(
  request: Request,
  maxBytes: number,
): Promise<BoundedBody> {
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
        return { ok: false };
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return { ok: true, text };
  } finally {
    reader.releaseLock();
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  if (!missionCallbackConfigured()) {
    return jsonResponse(
      {
        error: "Mission callbacks are not configured.",
        code: "MISSIONS_NOT_CONFIGURED",
      },
      503,
    );
  }

  const token = readBearerToken(request);
  if (!token) {
    return jsonResponse(
      {
        error: "Missing or malformed Authorization header.",
        code: "MISSION_TOKEN_INVALID",
      },
      401,
    );
  }

  let claims: MissionCallbackClaims;
  try {
    claims = verifyMissionCallbackToken(token);
  } catch (err) {
    if (err instanceof MissionTokenNotConfiguredError) {
      return jsonResponse({ error: err.message, code: err.code }, 503);
    }
    if (err instanceof MissionTokenInvalidError) {
      return jsonResponse({ error: err.message, code: err.code }, 401);
    }
    throw err;
  }

  const limited = checkUserLimit(claims.userId, "missionCallback");
  if (limited) {
    limited.headers.set("Cache-Control", "no-store");
    return limited;
  }

  const { id } = await params;
  if (claims.missionId !== id) {
    return jsonResponse(
      {
        error: "Token is not bound to this mission.",
        code: "MISSION_TOKEN_MISMATCH",
      },
      403,
    );
  }

  const mission = await getMission(id);
  if (!mission) {
    return jsonResponse(
      { error: "Mission not found.", code: "MISSION_NOT_FOUND" },
      404,
    );
  }
  if (mission.userId !== claims.userId || mission.orgId !== claims.orgId) {
    return jsonResponse(
      {
        error: "Token is not bound to this mission's owner.",
        code: "MISSION_TOKEN_MISMATCH",
      },
      403,
    );
  }
  if (mission.status === "cancelled") {
    return jsonResponse(
      { error: "Mission is cancelled.", code: "MISSION_CANCELLED" },
      409,
    );
  }

  const cycle = await getMissionCycle(claims.cycleId);
  if (!cycle) {
    return jsonResponse(
      { error: "Mission cycle not found.", code: "MISSION_CYCLE_NOT_FOUND" },
      404,
    );
  }
  if (cycle.missionId !== mission.id) {
    return jsonResponse(
      {
        error: "Token cycle does not belong to this mission.",
        code: "MISSION_TOKEN_MISMATCH",
      },
      403,
    );
  }

  const declaredLength = Number(request.headers.get("content-length"));
  if (
    Number.isFinite(declaredLength) &&
    declaredLength > MAX_ARTIFACT_REQUEST_BYTES
  ) {
    return jsonResponse(
      {
        error: `Artifact body exceeds ${MAX_ARTIFACT_REQUEST_BYTES} bytes.`,
        code: "ARTIFACT_TOO_LARGE",
      },
      413,
    );
  }
  const bounded = await readBodyWithLimit(request, MAX_ARTIFACT_REQUEST_BYTES);
  if (!bounded.ok) {
    return jsonResponse(
      {
        error: `Artifact body exceeds ${MAX_ARTIFACT_REQUEST_BYTES} bytes.`,
        code: "ARTIFACT_TOO_LARGE",
      },
      413,
    );
  }

  let body: unknown;
  try {
    body = JSON.parse(bounded.text);
  } catch {
    return jsonResponse(
      { error: "Invalid JSON body.", code: "INVALID_ARTIFACT" },
      400,
    );
  }
  const parsed = saveArtifactSchema.safeParse(body);
  if (!parsed.success) {
    const invalid = validationFailedResponse(parsed.error);
    invalid.headers.set("Cache-Control", "no-store");
    return invalid;
  }

  try {
    const saved = await saveMissionArtifact(
      mission,
      claims.cycleId,
      parsed.data,
    );
    return jsonResponse({ artifact_id: saved.artifactId });
  } catch (err) {
    if (err instanceof ArtifactError) {
      return jsonResponse({ error: err.message, code: err.code }, err.status);
    }
    throw err;
  }
}
