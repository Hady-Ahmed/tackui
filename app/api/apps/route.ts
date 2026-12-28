import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { appsEnabled, listApps } from "@/lib/integrations/composio/client";
import { getAppConnections, getActiveAppConnections } from "@/lib/integrations/composio/store";
import type { AppConnectionStatus } from "@/lib/integrations/composio/contract";
import { checkUserLimit } from "@/lib/ratelimit/middleware";

const headers = { "Cache-Control": "no-store" };

async function appConnectionStatuses(userId: string): Promise<Map<string, AppConnectionStatus>> {
  const saved = await getAppConnections(userId);
  const active = await getActiveAppConnections(userId, new Set(saved.keys()), saved);
  return new Map([...saved.keys()].map((slug) => [slug, active.has(slug) ? "connected" : "reconnect"]));
}

export async function GET(request: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers });
  const limited = checkUserLimit(user.id, "agentRead");
  if (limited) return limited;

  try {
    const enabled = appsEnabled();
    if (!enabled) return NextResponse.json({ enabled, apps: [] }, { headers });
    const builderView = new URL(request.url).searchParams.get("view") === "builder";
    const connections = appConnectionStatuses(user.id);
    const [catalog, statuses] = await Promise.all([
      listApps(),
      builderView ? connections.catch(() => null) : connections,
    ]);
    const apps = statuses ? catalog.map((app) => ({
      ...app,
      status: statuses.get(app.slug) ?? "available",
    })) : catalog;
    return NextResponse.json({ enabled, apps }, { headers });
  } catch {
    return NextResponse.json({ error: "Couldn’t load apps. Try again shortly." }, { status: 502, headers });
  }
}
