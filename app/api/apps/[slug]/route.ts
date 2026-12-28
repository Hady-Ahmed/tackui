import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { appsEnabled } from "@/lib/integrations/composio/client";
import { isAppSlug } from "@/lib/integrations/composio/contract";
import { disconnectApp } from "@/lib/integrations/composio/store";
import { appBaseUrl } from "@/lib/integrations/oauth";
import { checkUserLimit } from "@/lib/ratelimit/middleware";

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const origin = request.headers.get("origin");
  if (origin !== new URL(appBaseUrl(request.nextUrl.origin)).origin) {
    return NextResponse.json({ error: "Invalid request origin." }, { status: 403 });
  }
  const limited = checkUserLimit(user.id, "connectionMutate");
  if (limited) return limited;

  const { slug } = await params;
  try {
    if (!appsEnabled() || !isAppSlug(slug) || !(await disconnectApp(user.id, slug))) {
      return NextResponse.json({ error: "This connection is unavailable." }, { status: 404 });
    }
    return new NextResponse(null, { status: 204 });
  } catch {
    return NextResponse.json({ error: "Couldn’t disconnect the app. Try again shortly." }, { status: 502 });
  }
}
