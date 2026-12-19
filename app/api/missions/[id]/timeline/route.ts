import { NextResponse } from "next/server";
import { getMissionForUser, listMissionEvents } from "@/lib/missions/store";
import { withMissionRoute } from "@/lib/missions/http";
import { toPublicEvent } from "@/lib/missions/public";

/**
 * GET /api/missions/:id/timeline?after=&before=&order=
 *
 * `after` pages forward (ascending). `order=desc` returns the newest page
 * first, which the Timeline tab uses to seed without replaying the oldest
 * 200 events on every mount; live updates then continue forward from the
 * newest id. `before` pages backward (oldest-loaded id → next older page)
 * so the Timeline tab can load older history on demand.
 */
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
    const afterRaw = url.searchParams.get("after");
    const after =
      afterRaw === null || afterRaw === "" ? 0 : Number(afterRaw);
    if (!Number.isInteger(after) || after < 0) {
      return NextResponse.json(
        { error: "Invalid after cursor" },
        { status: 400 },
      );
    }
    const beforeRaw = url.searchParams.get("before");
    const before =
      beforeRaw === null || beforeRaw === "" ? undefined : Number(beforeRaw);
    if (before !== undefined && (!Number.isInteger(before) || before < 0)) {
      return NextResponse.json(
        { error: "Invalid before cursor" },
        { status: 400 },
      );
    }
    const order = url.searchParams.get("order");
    if (order !== null && order !== "asc" && order !== "desc") {
      return NextResponse.json(
        { error: "order supports only asc,desc" },
        { status: 400 },
      );
    }
    const events = await listMissionEvents(id, {
      afterId: after,
      beforeId: before,
      limit: 200,
      ascending: order !== "desc",
    });
    return NextResponse.json(
      { events: events.map(toPublicEvent) },
      { headers: { "Cache-Control": "no-store" } },
    );
  });
}
