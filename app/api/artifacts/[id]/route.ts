/**
 * GET /api/artifacts/:id — authenticated artifact download (plan §12.3).
 *
 * Two auth paths:
 *  - browser session: the launcher's own artifact (rows carry user/org);
 *  - mission token: the dispatcher/toolkit fetch, bound to the artifact's
 *    mission. A token for another mission is rejected even if the id leaks.
 *
 * The bucket is private and its key never leaves the server. Raster images
 * render inline; everything else downloads. `CSP: sandbox` and `nosniff`
 * keep a malicious-but-allowlisted file inert if the browser navigates to it.
 */

import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { getMission } from "@/lib/missions/store";
import {
  MissionTokenInvalidError,
  MissionTokenNotConfiguredError,
  missionCallbackConfigured,
  verifyMissionCallbackToken,
} from "@/lib/missions/token";
import type { MissionCallbackClaims } from "@/lib/missions/token";
import { getArtifact, type Artifact } from "@/lib/storage/artifacts";
import { getObject, isStorageConfigured, StorageNotConfiguredError } from "@/lib/storage/client";
import { isInlineImageMime } from "@/lib/storage/public";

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

function readBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer ([^\s]+)$/.exec(header);
  return match?.[1] ?? null;
}

/** RFC 5987 filename: an ASCII fallback plus the UTF-8 encoded real name. */
function contentDisposition(name: string, inline: boolean): string {
  const fallback =
    name
      .replace(/[^\x20-\x7e]/g, "_")
      .replace(/["\\]/g, "_")
      .slice(0, 150) || "artifact";
  return `${inline ? "inline" : "attachment"}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

async function authorizeToken(
  token: string,
  artifact: Artifact,
): Promise<{ claims: MissionCallbackClaims } | { response: NextResponse }> {
  if (!missionCallbackConfigured()) {
    return {
      response: jsonResponse(
        {
          error: "Mission callbacks are not configured.",
          code: "MISSIONS_NOT_CONFIGURED",
        },
        503,
      ),
    };
  }
  let claims: MissionCallbackClaims;
  try {
    claims = verifyMissionCallbackToken(token);
  } catch (err) {
    if (err instanceof MissionTokenNotConfiguredError) {
      return { response: jsonResponse({ error: err.message, code: err.code }, 503) };
    }
    if (err instanceof MissionTokenInvalidError) {
      return { response: jsonResponse({ error: err.message, code: err.code }, 401) };
    }
    throw err;
  }
  if (
    !artifact.missionId ||
    claims.missionId !== artifact.missionId ||
    claims.userId !== artifact.userId ||
    claims.orgId !== artifact.orgId
  ) {
    return {
      response: jsonResponse(
        {
          error: "Token is not bound to this artifact's mission.",
          code: "MISSION_TOKEN_MISMATCH",
        },
        403,
      ),
    };
  }
  // A token for a cancelled/deleted mission is rejected. The artifact row
  // cascades on delete, so a missing mission is already an orphan.
  const mission = await getMission(artifact.missionId);
  if (!mission || mission.status === "cancelled") {
    return {
      response: jsonResponse(
        { error: "Mission is not available.", code: "MISSION_CANCELLED" },
        409,
      ),
    };
  }
  return { claims };
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await params;
  const artifact = await getArtifact(id);
  if (!artifact) {
    return jsonResponse(
      { error: "Artifact not found.", code: "ARTIFACT_NOT_FOUND" },
      404,
    );
  }

  const bearer = readBearerToken(request);
  if (bearer) {
    const authorized = await authorizeToken(bearer, artifact);
    if ("response" in authorized) return authorized.response;
    const limited = checkUserLimit(authorized.claims.userId, "missionRead");
    if (limited) return limited;
  } else {
    const user = await getCurrentUser();
    if (!user) {
      return jsonResponse({ error: "Unauthorized" }, 401);
    }
    if (artifact.userId !== user.id || artifact.orgId !== user.orgId) {
      // The artifact exists but is not this caller's business; 404 avoids
      // confirming an id they cannot access.
      return jsonResponse(
        { error: "Artifact not found.", code: "ARTIFACT_NOT_FOUND" },
        404,
      );
    }
    const limited = checkUserLimit(user.id, "missionRead");
    if (limited) return limited;
  }

  if (!isStorageConfigured()) {
    return jsonResponse(
      {
        error: "Artifact storage is not configured on this deployment.",
        code: "ARTIFACT_STORAGE_UNAVAILABLE",
      },
      503,
    );
  }

  let object: Awaited<ReturnType<typeof getObject>>;
  try {
    object = await getObject(artifact.storageKey);
  } catch (err) {
    if (err instanceof StorageNotConfiguredError) {
      return jsonResponse(
        { error: err.message, code: err.code },
        503,
      );
    }
    if (err instanceof Error && err.name === "NoSuchKey") {
      return jsonResponse(
        { error: "Artifact bytes are missing.", code: "ARTIFACT_MISSING" },
        404,
      );
    }
    throw err;
  }

  const inline = isInlineImageMime(artifact.mime);
  return new Response(object.body, {
    status: 200,
    headers: {
      "Content-Type": artifact.mime,
      "Content-Length": String(artifact.size),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox",
      "Content-Disposition": contentDisposition(artifact.name, inline),
    },
  });
}
