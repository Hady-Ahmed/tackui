import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { appsEnabled, completeAppConnection } from "@/lib/integrations/composio/client";
import { saveAppConnection } from "@/lib/integrations/composio/store";
import { safeAppReturn } from "@/lib/integrations/composio/contract";
import { appBaseUrl, withQuery } from "@/lib/integrations/oauth";
import { checkUserLimit } from "@/lib/ratelimit/middleware";

export async function GET(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const limited = checkUserLimit(user.id, "connectionMutate");
  if (limited) return limited;

  const origin = appBaseUrl(request.nextUrl.origin);
  const sessionUri = request.nextUrl.searchParams.get("session_uri");
  const returnTo = safeAppReturn(request.cookies.get("tackui_app_return")?.value ?? null, origin);
  let destination = withQuery("/app/apps", { connection: "error" });
  if (appsEnabled() && sessionUri && sessionUri.length <= 2048) {
    try {
      const connection = await completeAppConnection(user.id, sessionUri);
      await saveAppConnection(user.id, connection.toolkit_slug, connection.connected_account_id);
      destination = returnTo === "/app/apps" ? withQuery(returnTo, { connection: "connected" }) : returnTo;
    } catch {
      // A rejected or already-consumed verifier must not activate a connection.
    }
  }
  const response = NextResponse.redirect(new URL(destination, origin), {
    headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
  response.cookies.set("tackui_app_return", "", { path: "/api/apps/callback", maxAge: 0 });
  return response;
}
