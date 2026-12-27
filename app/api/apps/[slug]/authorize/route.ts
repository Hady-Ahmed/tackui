import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { KeyedLockUnavailableError } from "@/lib/db/keyed-lock";
import { listApps, startAppConnection } from "@/lib/integrations/composio/client";
import { isAppSlug, safeAppReturn } from "@/lib/integrations/composio/contract";
import { getActiveAppConnections } from "@/lib/integrations/composio/store";
import { appBaseUrl } from "@/lib/integrations/oauth";
import { checkUserLimit } from "@/lib/ratelimit/middleware";

export async function GET(request: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const limited = checkUserLimit(user.id, "connectionMutate");
  if (limited) return limited;

  const { slug } = await params;
  try {
    if (!isAppSlug(slug) || !(await listApps()).some((app) => app.slug === slug)) {
      return NextResponse.json({ error: "This app is unavailable." }, { status: 404 });
    }
    const origin = appBaseUrl(request.nextUrl.origin);
    const returnTo = safeAppReturn(request.nextUrl.searchParams.get("return_to"), origin);
    if ((await getActiveAppConnections(user.id, new Set([slug]))).has(slug)) {
      return NextResponse.redirect(new URL(returnTo, origin));
    }
    const redirect = await startAppConnection(user.id, slug);
    const response = NextResponse.redirect(redirect, { headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
    response.cookies.set("tackui_app_return", returnTo, {
      httpOnly: true, secure: origin.startsWith("https:"), sameSite: "lax", path: "/api/apps/callback", maxAge: 600,
    });
    return response;
  } catch (error) {
    return NextResponse.json(
      { error: "Couldn’t start the connection. Try again shortly." },
      { status: error instanceof KeyedLockUnavailableError ? 503 : 502 },
    );
  }
}
