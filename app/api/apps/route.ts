import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { appsEnabled, listApps } from "@/lib/integrations/composio/client";
import { getAppConnections, getActiveAppConnections } from "@/lib/integrations/composio/store";
import { checkUserLimit } from "@/lib/ratelimit/middleware";

const headers = { "Cache-Control": "no-store" };

export async function GET(request: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers });
  const limited = checkUserLimit(user.id, "agentRead");
  if (limited) return limited;

  try {
    const enabled = appsEnabled();
    if (!enabled) return NextResponse.json({ enabled, apps: [] }, { headers });
    if (new URL(request.url).searchParams.get("view") === "builder") {
      return NextResponse.json({ enabled, apps: await listApps() }, { headers });
    }
    const [catalog, saved] = await Promise.all([listApps(), getAppConnections(user.id)]);
    const active = await getActiveAppConnections(user.id, new Set(saved.keys()), saved);
    const apps = catalog.map((app) => ({
      ...app,
      status: active.has(app.slug) ? "connected" : saved.has(app.slug) ? "reconnect" : "available",
    }));
    return NextResponse.json({ enabled, apps }, { headers });
  } catch {
    return NextResponse.json({ error: "Couldn’t load apps. Try again shortly." }, { status: 502, headers });
  }
}
