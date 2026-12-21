import { NextResponse } from "next/server";
import { getMissionForUser, listMissionMessages } from "@/lib/missions/store";
import { withMissionRoute } from "@/lib/missions/http";
import { toPublicMessage } from "@/lib/missions/public";

/** GET /api/missions/:id/messages — curated chat history, newest page. */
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
    const before = url.searchParams.get("before");
    const limitRaw = url.searchParams.get("limit");
    const limit =
      limitRaw === null || limitRaw === "" ? 50 : Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return NextResponse.json({ error: "Invalid limit" }, { status: 400 });
    }

    const messages = await listMissionMessages(id, {
      limit,
      beforeId: before || undefined,
    });
    return NextResponse.json(
      {
        messages: messages.map(toPublicMessage),
        hasMore: messages.length === limit,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  });
}
