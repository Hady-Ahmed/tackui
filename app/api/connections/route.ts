/**
 * GET /api/connections — every supported provider plus this user's live
 * connection. The connections page renders one card per entry, so adding a
 * provider is a registry change, not a page rewrite.
 */
import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import {
  getConnection,
  publicConnectionProvider,
} from "@/lib/integrations/connections";
import { CONNECTION_PROVIDER_SLUGS } from "@/lib/integrations/providers";
import {
  appBaseUrl,
  connectionRedirectUri,
} from "@/lib/integrations/oauth";

export async function GET(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const limited = checkUserLimit(user.id, "agentRead");
  if (limited) return limited;

  const base = appBaseUrl(request.nextUrl.origin);
  const providers = await Promise.all(
    CONNECTION_PROVIDER_SLUGS.map(async (provider) => {
      const row = await getConnection(user.id, provider);
      return publicConnectionProvider(
        provider,
        row,
        connectionRedirectUri(base, provider),
      );
    }),
  );

  return NextResponse.json(
    { providers },
    { headers: { "Cache-Control": "no-store" } },
  );
}
