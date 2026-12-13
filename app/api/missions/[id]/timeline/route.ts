import { NextResponse } from "next/server";
import { getMissionForUser, listMissionEvents } from "@/lib/missions/store";
import { withMissionRoute } from "@/lib/missions/http";
import { toPublicEvent } from "@/lib/missions/public";

/** GET /api/missions/:id/timeline?after= — journal events, ascending. */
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
    const events = await listMissionEvents(id, { afterId: after, limit: 200 });
    return NextResponse.json(
      { events: events.map(toPublicEvent) },
      { headers: { "Cache-Control": "no-store" } },
    );
  });
}
