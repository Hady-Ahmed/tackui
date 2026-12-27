/**
 * GET /api/connections/:provider/callback — finish the provider's OAuth
 * flow.
 *
 * A provider's cross-site redirect may not carry a session cookie, so this
 * route authenticates by the single-use `oauth_states` row (consumed
 * atomically before the token exchange). If a session IS present it must
 * match the state's user. The state row also carries the PKCE verifier and
 * the validated return path.
 *
 * Everything provider-specific (code exchange, account lookup, error
 * classification) comes from the adapter registry.
 */
import { NextRequest, NextResponse } from "next/server";
import { getRequestUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { logError } from "@/lib/log/error";
import {
  connectionAppSecrets,
  consumeOAuthState,
  getConnection,
  isConnectionProvider,
  storeConnectionTokens,
} from "@/lib/integrations/connections";
import { connectionProvider } from "@/lib/integrations/providers";
import {
  appBaseUrl,
  connectionRedirectUri,
  safeReturnTo,
  withQuery,
} from "@/lib/integrations/oauth";
import { resolveConnectionBlockers } from "@/lib/missions/actions";

function redirectWith(
  base: string,
  returnTo: string,
  params: Record<string, string>,
): NextResponse {
  const response = NextResponse.redirect(`${base}${withQuery(returnTo, params)}`, 303);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ provider: string }> },
) {
  const { provider: pathProvider } = await params;
  const origin = request.nextUrl.origin;
  const base = appBaseUrl(origin);
  const fallbackReturn = safeReturnTo(null, origin);

  const stateParam = request.nextUrl.searchParams.get("state");
  const state = stateParam ? await consumeOAuthState(stateParam) : null;
  if (!state) {
    return NextResponse.json(
      {
        error: "This connection link is invalid or has expired — start again.",
        code: "CONNECTION_STATE_INVALID",
      },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }
  const returnTo = safeReturnTo(state.returnTo, origin, fallbackReturn);

  const limited = checkUserLimit(state.userId, "connectionMutate");
  if (limited) return limited;

  if (state.provider !== pathProvider) {
    return NextResponse.json(
      { error: "The connection state does not match this provider.", code: "CONNECTION_STATE_INVALID" },
      { status: 403, headers: { "Cache-Control": "no-store" } },
    );
  }
  const provider = state.provider;
  if (!isConnectionProvider(provider)) {
    return NextResponse.json(
      { error: "This connection provider is no longer supported.", code: "CONNECTION_PROVIDER_UNKNOWN" },
      { status: 404, headers: { "Cache-Control": "no-store" } },
    );
  }
  const adapter = connectionProvider(provider);

  // A session may still ride through the redirect; when it does, it must be
  // the same person who started the flow. No session is expected and fine.
  const sessionUser = await getRequestUser(request);
  if (sessionUser && sessionUser.id !== state.userId) {
    return NextResponse.json(
      { error: "This connection belongs to another user.", code: "CONNECTION_STATE_INVALID" },
      { status: 403, headers: { "Cache-Control": "no-store" } },
    );
  }

  const denied = request.nextUrl.searchParams.get("error");
  if (denied) {
    return redirectWith(base, returnTo, {
      connection: "error",
      reason: "denied",
      provider,
    });
  }
  const code = request.nextUrl.searchParams.get("code");
  if (!code || code.length > 2048) {
    return redirectWith(base, returnTo, {
      connection: "error",
      reason: "oauth",
      provider,
    });
  }

  const row = await getConnection(state.userId, provider);
  const app = row ? connectionAppSecrets(row) : null;
  if (!app) {
    return redirectWith(base, returnTo, {
      connection: "error",
      reason: "app_credentials",
      provider,
    });
  }

  try {
    const grant = await adapter.exchangeCode({
      appKey: app.appKey,
      appSecret: app.appSecret,
      code,
      codeVerifier: state.codeVerifier,
      redirectUri: connectionRedirectUri(base, provider),
      requestedScopes: adapter.meta.requiredScopes,
    });
    const account = await adapter.fetchAccount({
      appKey: app.appKey,
      appSecret: app.appSecret,
      accessToken: grant.accessToken,
    });
    await storeConnectionTokens({
      userId: state.userId,
      provider,
      accessToken: grant.accessToken,
      refreshToken: grant.refreshToken,
      accessExpiresAt: grant.expiresAt,
      scopes: grant.scopes,
      accountId: account.accountId,
      accountName: account.accountName,
    });
    try {
      await resolveConnectionBlockers(state.userId, provider);
    } catch (err) {
      // The grant is stored; the card's Check again re-runs the resolve.
      logError("[connections] failed to auto-resolve connection blockers", err, {
        provider,
      });
    }
    return redirectWith(base, returnTo, {
      connection: "connected",
      provider,
    });
  } catch (err) {
    const reason = adapter.isOAuthError(err) ? "oauth" : "transport";
    if (reason === "transport" || (err instanceof Error && "status" in err &&
        typeof err.status === "number" && err.status >= 500)) {
      logError("[connections] OAuth callback failed", err);
    }
    return redirectWith(base, returnTo, {
      connection: "error",
      reason,
      provider,
    });
  }
}
