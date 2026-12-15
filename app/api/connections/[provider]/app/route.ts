/**
 * PUT /api/connections/:provider/app — save the user's own (BYO) app
 * credentials. Write-only: the values are encrypted at rest and never
 * returned. Saving a new app clears the old OAuth grant because the refresh
 * token belongs to the previous app.
 *
 * The provider adapter validates and maps its own form fields (Etsy's
 * keystring/shared secret, another provider's client id/secret) onto the
 * store's generic app key/secret pair.
 */
import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import {
  isConnectionProvider,
  publicConnection,
  saveConnectionApp,
} from "@/lib/integrations/connections";
import { connectionProvider } from "@/lib/integrations/providers";
import { validationFailedResponse } from "@/lib/api/validation";

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ provider: string }> },
) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const limited = checkUserLimit(user.id, "connectionMutate");
  if (limited) return limited;

  const { provider } = await params;
  if (!isConnectionProvider(provider)) {
    return NextResponse.json(
      { error: "Unknown connection provider", code: "CONNECTION_PROVIDER_UNKNOWN" },
      { status: 404 },
    );
  }
  const adapter = connectionProvider(provider);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON body", code: "CONNECTION_INVALID" },
      { status: 400 },
    );
  }
  const parsed = adapter.parseAppCredentials(body);
  if (!parsed.success) return validationFailedResponse(parsed.error);

  const row = await saveConnectionApp({
    userId: user.id,
    orgId: user.orgId,
    provider,
    appName: parsed.data.appName,
    appKey: parsed.data.appKey,
    appSecret: parsed.data.appSecret,
  });
  return NextResponse.json({ connection: publicConnection(row) });
}
