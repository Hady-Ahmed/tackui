/**
 * GET    /api/connections/:provider — connection status + public provider
 *        metadata (setup copy, fields, callback URL).
 * DELETE /api/connections/:provider — remove the app and its grant.
 *
 * Neither response carries a secret: only presence booleans, display
 * fields, scopes, and non-secret errors.
 */
import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import {
  deleteConnection,
  getConnection,
  isConnectionProvider,
  publicConnectionProvider,
} from "@/lib/integrations/connections";
import {
  appBaseUrl,
  connectionRedirectUri,
} from "@/lib/integrations/oauth";

function unknownProvider() {
  return NextResponse.json(
    { error: "Unknown connection provider", code: "CONNECTION_PROVIDER_UNKNOWN" },
    { status: 404 },
  );
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ provider: string }> },
) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const limited = checkUserLimit(user.id, "agentRead");
  if (limited) return limited;

  const { provider } = await params;
  if (!isConnectionProvider(provider)) return unknownProvider();

  const row = await getConnection(user.id, provider);
  const base = appBaseUrl(request.nextUrl.origin);
  return NextResponse.json(
    publicConnectionProvider(
      provider,
      row,
      connectionRedirectUri(base, provider),
    ),
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ provider: string }> },
) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const limited = checkUserLimit(user.id, "connectionMutate");
  if (limited) return limited;

  const { provider } = await params;
  if (!isConnectionProvider(provider)) return unknownProvider();
  const deleted = await deleteConnection(user.id, provider);
  if (!deleted) {
    return NextResponse.json(
      { error: "Nothing is connected for this provider", code: "CONNECTION_NOT_FOUND" },
      { status: 404 },
    );
  }
  return NextResponse.json({ provider, deleted: true });
}
