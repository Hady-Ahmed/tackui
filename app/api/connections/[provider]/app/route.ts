/**
 * PUT /api/connections/:provider/app — save the user's own (BYO) app
 * credentials. Write-only: the values are encrypted at rest and never
 * returned. Saving a new app clears the old OAuth grant because the refresh
 * token belongs to the previous app.
 */
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import {
  isConnectionProvider,
  publicConnection,
  saveConnectionApp,
} from "@/lib/integrations/connections";
import { validationFailedResponse } from "@/lib/api/validation";

const etsyAppSchema = z.object({
  keystring: z.string().trim().min(1).max(256),
  sharedSecret: z.string().trim().min(1).max(256),
  appName: z.string().trim().max(120).optional(),
});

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

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON body", code: "CONNECTION_INVALID" },
      { status: 400 },
    );
  }
  const parsed = etsyAppSchema.safeParse(body);
  if (!parsed.success) return validationFailedResponse(parsed.error);

  const row = await saveConnectionApp({
    userId: user.id,
    orgId: user.orgId,
    provider,
    appName: parsed.data.appName ?? null,
    keystring: parsed.data.keystring,
    sharedSecret: parsed.data.sharedSecret,
  });
  return NextResponse.json({ connection: publicConnection(row) });
}
