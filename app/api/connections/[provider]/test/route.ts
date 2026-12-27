/**
 * POST /api/connections/:provider/test — verify the saved connection by
 * asking the provider adapter to resolve the connected account. Used by the
 * setup card's "Check again" and after the OAuth callback.
 *
 * Provider-specific copy and lookup live in the adapter; the route only
 * orchestrates readiness, the token broker, and the account update.
 */
import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { logError } from "@/lib/log/error";
import {
  connectionAppSecrets,
  connectionReadiness,
  getConnection,
  isConnectionProvider,
  publicConnection,
  updateConnectionAccount,
} from "@/lib/integrations/connections";
import { connectionProvider } from "@/lib/integrations/providers";
import {
  ConnectionNeedsReauthError,
  getConnectionAccessToken,
} from "@/lib/integrations/tokens";

export async function POST(
  _request: NextRequest,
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
  const { label, accountNoun, appLabel } = adapter.meta;

  const row = await getConnection(user.id, provider);
  const readiness = connectionReadiness(row, provider);
  if (!readiness.ready) {
    return NextResponse.json(
      {
        error:
          readiness.stage === "app_credentials"
            ? `Save your ${label} ${appLabel} credentials first.`
            : `Connect your ${label} ${accountNoun} first.`,
        code: "CONNECTION_NOT_READY",
        stage: readiness.stage,
      },
      { status: 409 },
    );
  }
  if (!row) {
    return NextResponse.json(
      {
        error: `Connect your ${label} ${accountNoun} first.`,
        code: "CONNECTION_NOT_READY",
        stage: "oauth",
      },
      { status: 409 },
    );
  }
  const app = connectionAppSecrets(row);
  if (!app) {
    return NextResponse.json(
      {
        error: `Re-enter your ${label} ${appLabel} credentials.`,
        code: "CONNECTION_NOT_READY",
        stage: "app_credentials",
      },
      { status: 409 },
    );
  }

  try {
    const accessToken = await getConnectionAccessToken(user.id, provider);
    const account = await adapter.fetchAccount({
      appKey: app.appKey,
      appSecret: app.appSecret,
      accessToken,
    });
    const updated = await updateConnectionAccount(
      user.id,
      provider,
      account.accountId,
      account.accountName,
    );
    return NextResponse.json({
      ok: true,
      account: {
        ...(account.metadata ?? {}),
        id: account.accountId,
        name: account.accountName,
      },
      connection: publicConnection(updated),
    });
  } catch (err) {
    if (err instanceof ConnectionNeedsReauthError) {
      return NextResponse.json(
        { error: err.message, code: "CONNECTION_NEEDS_REAUTH" },
        { status: 409 },
      );
    }
    const providerError = adapter.isOAuthError(err);
    if (!providerError || (err instanceof Error && "status" in err &&
        typeof err.status === "number" && err.status >= 500)) {
      logError("[connections] connection test failed", err);
    }
    return NextResponse.json(
      {
        error: providerError && err instanceof Error
          ? err.message
          : `${label} is temporarily unreachable. Try again shortly.`,
        code: "CONNECTION_TEST_FAILED",
      },
      { status: 502 },
    );
  }
}
