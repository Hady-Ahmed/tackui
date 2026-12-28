import { NextResponse } from "next/server";
import { listApps, listAppActions } from "@/lib/integrations/composio/client";
import { APP_ACTION_VERSION, isAppSlug } from "@/lib/integrations/composio/contract";
import { withMissionRoute } from "@/lib/missions/http";

export function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  return withMissionRoute("missionRead", async () => {
    const { slug } = await params;
    const version = new URL(request.url).searchParams.get("version") ?? undefined;
    if (version !== undefined && !APP_ACTION_VERSION.test(version)) {
      return NextResponse.json({ error: "Invalid app version." }, { status: 400 });
    }
    try {
      if (!isAppSlug(slug) || !(await listApps()).some((app) => app.slug === slug)) {
        return NextResponse.json({ error: "App not found." }, { status: 404 });
      }
      return NextResponse.json({ actions: await listAppActions(slug, version) }, { headers: { "Cache-Control": "no-store" } });
    } catch {
      return NextResponse.json({ error: "Couldn’t load app actions. Try again shortly." }, { status: 502 });
    }
  });
}
