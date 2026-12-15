/**
 * GET /api/connections/:provider/authorize — start the provider's OAuth
 * flow.
 *
 * A single-use state row (hashed at rest, verifier encrypted) carries the
 * user across the provider's cross-site redirect. `return_to` is validated
 * to a same-origin path before it is stored; an absolute off-site URL would
 * be an open redirect after the callback.
 *
 * The provider adapter builds the consent URL from its own app key and
 * scopes; this route never names a provider.
 */
import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import {
  connectionAppSecrets,
  createOAuthState,
  getConnection,
  isConnectionProvider,
} from "@/lib/integrations/connections";
import { connectionProvider } from "@/lib/integrations/providers";
import {
  appBaseUrl,
  codeChallengeFor,
  connectionRedirectUri,
  createCodeVerifier,
  createStateToken,
  safeReturnTo,
  withQuery,
} from "@/lib/integrations/oauth";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ provider: string }> },
) {
  const { provider } = await params;
  const origin = request.nextUrl.origin;
  const returnTo = safeReturnTo(
    request.nextUrl.searchParams.get("return_to"),
    origin,
  );

  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const limited = checkUserLimit(user.id, "connectionMutate");
  if (limited) return limited;

  if (!isConnectionProvider(provider)) {
    return NextResponse.json(
      { error: "Unknown connection provider", code: "CONNECTION_PROVIDER_UNKNOWN" },
      { status: 404 },
    );
  }
  const adapter = connectionProvider(provider);

  const base = appBaseUrl(origin);
  const row = await getConnection(user.id, provider);
  const app = row ? connectionAppSecrets(row) : null;
  if (!app) {
    return NextResponse.redirect(
      `${base}${withQuery(returnTo, {
        connection: "error",
        reason: "app_credentials",
        provider,
      })}`,
      303,
    );
  }

  const state = createStateToken();
  const verifier = createCodeVerifier();
  await createOAuthState({
    userId: user.id,
    provider,
    state,
    codeVerifier: verifier,
    returnTo,
  });

  const authorizeUrl = adapter.buildAuthorizeUrl({
    appKey: app.appKey,
    redirectUri: connectionRedirectUri(base, provider),
    state,
    codeChallenge: codeChallengeFor(verifier),
    scopes: adapter.meta.requiredScopes,
  });
  const response = NextResponse.redirect(authorizeUrl, 303);
  response.headers.set("Cache-Control", "no-store");
  return response;
}
