import { after, NextResponse } from "next/server";
import { validationFailedResponse } from "@/lib/api/validation";
import { missionAlertSchema, MissionAlertError, recordMissionAlert } from "@/lib/missions/alerts";
import { redactSecretValues } from "@/lib/missions/dossier";
import { readJson } from "@/lib/missions/http";
import { notifyMissionTransition } from "@/lib/missions/notifications";
import { resolveMissionOwner } from "@/lib/missions/owner";
import { getMission } from "@/lib/missions/store";
import {
  missionCallbackConfigured, MissionTokenError, verifyMissionCallbackToken,
} from "@/lib/missions/token";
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
  const { id } = await params;
  if (claims.missionId !== id || !claims.runId) return json({ error: "Token does not match the mission run." }, 403);
  const limited = checkUserLimit(claims.userId, "missionCallback");
  if (limited) {
    limited.headers.set("Cache-Control", "no-store");
    return limited;
  }

  const body = await readJson(request, { maxBytes: 8 * 1024 });
  if (!body.ok) {
    body.response.headers.set("Cache-Control", "no-store");
    return body.response;
  }
  const parsed = missionAlertSchema.safeParse(body.body);
  if (!parsed.success) {
    const invalid = validationFailedResponse(parsed.error);
    invalid.headers.set("Cache-Control", "no-store");
    return invalid;
  }
  const { key, title, detail } = parsed.data;
  if (key.includes(token)) return json({ error: "Invalid alert key." }, 400);

  try {
    const alert = await recordMissionAlert(claims, {
      key,
      title: redactSecretValues(title, [token]),
      detail: redactSecretValues(detail, [token]),
    });
    // Re-read the opt-in at send time. A retried callback can finish delivery
    // if the first request stopped after writing the alert. The email helper
    // claims the same key for both requests.
    after(async () => {
      const mission = await getMission(id);
      if (!mission?.emailNotifications) return;
      const owner = await resolveMissionOwner(mission);
      if (owner?.user.email) {
        await notifyMissionTransition({
          mission: { ...mission, userEmail: owner.user.email },
          kind: "alert",
          key: `alert:${alert.id}`,
        });
      }
    });
    return json({ ok: true, duplicate: alert.duplicate }, alert.duplicate ? 200 : 201);
  } catch (err) {
    if (err instanceof MissionAlertError) return json({ error: err.message }, err.status);
    throw err;
  }
}
