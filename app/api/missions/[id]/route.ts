import { missionToolNamesSchema } from "@/lib/missions/tool-policy";
import { NextResponse } from "next/server";
import {
  getLatestMissionCycle,
  getLatestMissionEvent,
  getLatestReportedCycle,
  getMissionForUser,
  getOpenMissionBlocker,
  listMissionEvents,
  listMissionMessages,
  listMissionMessagesAfter,
} from "@/lib/missions/store";
import {
  deleteMission,
  updateMission,
  type MissionActor,
} from "@/lib/missions/actions";
import {
  missionErrorResponse,
  readJson,
  withMissionRoute,
} from "@/lib/missions/http";
import {
  toPublicBlocker,
  toPublicCycle,
  toPublicEvent,
  toPublicMessage,
  toPublicMission,
  toPublicMissionDetail,
} from "@/lib/missions/public";
import { missionUpdateSchema } from "@/lib/missions/schemas";
import {
  MISSION_WORKER_DEFAULTS,
  parseMissionWorkerConfig,
} from "@/lib/missions/lease";
import { validationFailedResponse } from "@/lib/api/validation";

/** The worker's heartbeat cadence is configurable and shared with its lease
 *  TTL. Mirror that configuration in the detail payload so the UI's "worker
 *  stalled" warning doesn't false-positive on a slower heartbeat, or wait
 *  past a shorter lease. */
function leaseStaleAfterMs(): number {
  try {
    const config = parseMissionWorkerConfig();
    return Math.min(config.leaseTtlMs, config.heartbeatMs * 3);
  } catch {
    return MISSION_WORKER_DEFAULTS.heartbeatMs * 3;
  }
}

function parseAfter(raw: string | null): number | null {
  if (raw === null || raw === "") return 0;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function parseLimit(raw: string | null, fallback: number, max: number): number | null {
  if (raw === null || raw === "") return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1 && value <= max ? value : null;
}

/** GET /api/missions/:id — detail + optional timeline/messages for polling. */
export function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withMissionRoute("missionRead", async (user) => {
    const { id } = await params;
    const mission = await getMissionForUser(id, user.id, user.orgId);
    if (!mission) {
      return NextResponse.json({ error: "Mission not found" }, { status: 404 });
    }

    const url = new URL(request.url);
    const include = new Set(
      (url.searchParams.get("include") ?? "")
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean),
    );
    const after = parseAfter(url.searchParams.get("after"));
    const messageLimit = parseLimit(url.searchParams.get("messagesLimit"), 50, 100);
    const messagesAfterRaw = url.searchParams.get("messagesAfter");
    const messagesAfter =
      messagesAfterRaw === null || messagesAfterRaw === ""
        ? null
        : Number(messagesAfterRaw);
    if (after === null || messageLimit === null) {
      return NextResponse.json(
        { error: "Invalid pagination parameters" },
        { status: 400 },
      );
    }
    if (
      messagesAfter !== null &&
      (!Number.isInteger(messagesAfter) || messagesAfter < 0)
    ) {
      return NextResponse.json(
        { error: "Invalid messagesAfter cursor" },
        { status: 400 },
      );
    }
    if (include.size > 0 && [...include].some((part) => part !== "timeline" && part !== "messages")) {
      return NextResponse.json(
        { error: "include supports only timeline,messages" },
        { status: 400 },
      );
    }

    const [latestCycle, latestReported, blocker, inventory] = await Promise.all([
      getLatestMissionCycle(id),
      getLatestReportedCycle(id),
      getOpenMissionBlocker(id),
      getLatestMissionEvent(id, "tool_inventory"),
    ]);
    const payload: Record<string, unknown> = {
      mission: toPublicMissionDetail(mission),
      latestCycle: toPublicCycle(latestCycle),
      latestReport: toPublicCycle(latestReported),
      blocker: toPublicBlocker(blocker),
      ...(inventory ? { availableToolNames: missionToolNamesSchema.safeParse(inventory.payload.tools).data ?? [] } : {}),
      leaseStaleAfterMs: leaseStaleAfterMs(),
    };

    if (include.has("timeline")) {
      payload.timeline = (
        await listMissionEvents(id, { afterId: after, limit: 200 })
      ).map(toPublicEvent);
    }
    if (include.has("messages")) {
      const messages =
        messagesAfter === null
          ? await listMissionMessages(id, { limit: messageLimit })
          : await listMissionMessagesAfter(id, messagesAfter, messageLimit);
      payload.messages = messages.map(toPublicMessage);
      payload.messagesCursor =
        messages.length > 0
          ? Math.max(messages[messages.length - 1].seq, messagesAfter ?? 0)
          : (messagesAfter ?? 0);
      // Only an initial page (no cursor) has an "older" direction worth
      // advertising; incremental polls always move forward.
      if (messagesAfter === null) {
        payload.messagesHasMore = messages.length === messageLimit;
      }
    }

    return NextResponse.json(payload, {
      headers: { "Cache-Control": "no-store" },
    });
  });
}

/** PATCH /api/missions/:id — title, email opt-in, constraints and schedule. */
export function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withMissionRoute("missionMutate", async (user) => {
    const { id } = await params;
    const json = await readJson(request);
    if (!json.ok) return json.response;
    const parsed = missionUpdateSchema.safeParse(json.body);
    if (!parsed.success) return validationFailedResponse(parsed.error);

    const actor: MissionActor = { userId: user.id, orgId: user.orgId };
    try {
      const mission = await updateMission(actor, id, parsed.data);
      return NextResponse.json({ mission: toPublicMission(mission) });
    } catch (err) {
      return missionErrorResponse(err);
    }
  });
}

/** DELETE /api/missions/:id — remove the mission and its thread. */
export function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withMissionRoute("missionMutate", async (user) => {
    const { id } = await params;
    const actor: MissionActor = { userId: user.id, orgId: user.orgId };
    const result = await deleteMission(actor, id);
    if (result.status === "not_found") {
      return NextResponse.json({ error: "Mission not found" }, { status: 404 });
    }
    if (result.status === "live") {
      return NextResponse.json(
        {
          error: "Stop the mission first — a worker is still running it.",
          code: "MISSION_LIVE",
        },
        { status: 409 },
      );
    }
    console.info("[missions] mission_deleted", {
      missionId: result.missionId,
      userId: user.id,
    });
    return new NextResponse(null, { status: 204 });
  });
}
