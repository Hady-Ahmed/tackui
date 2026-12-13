/**
 * POST /api/connections/:provider/test — verify the saved connection by
 * resolving the owner's shop through Etsy. Used by the setup card's
 * "Check again" and after the OAuth callback.
 */
import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { logError } from "@/lib/log/error";
import {
  connectionAppSecrets,
  connectionReadiness,
  connectionProviderMeta,
  getConnection,
  isConnectionProvider,
  publicConnection,
  updateConnectionShop,
} from "@/lib/integrations/connections";
import {
  ConnectionNeedsReauthError,
  getEtsyAccessToken,
} from "@/lib/integrations/etsy/tokens";
import {
  EtsyOAuthError,
  fetchEtsyShopByOwner,
} from "@/lib/integrations/etsy/oauth";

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

  const row = await getConnection(user.id, provider);
  const readiness = connectionReadiness(row, provider);
  if (!readiness.ready) {
    return NextResponse.json(
      {
        error:
          readiness.stage === "app_credentials"
            ? `Save your ${connectionProviderMeta(provider).label} Seller App credentials first.`
            : `Connect your ${connectionProviderMeta(provider).label} shop first.`,
        code: "CONNECTION_NOT_READY",
        stage: readiness.stage,
      },
      { status: 409 },
    );
  }
  if (!row) {
    return NextResponse.json(
      {
        error: `Connect your ${connectionProviderMeta(provider).label} shop first.`,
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
        error: `Re-enter your ${connectionProviderMeta(provider).label} Seller App credentials.`,
        code: "CONNECTION_NOT_READY",
        stage: "app_credentials",
      },
      { status: 409 },
    );
  }

  try {
    const accessToken = await getEtsyAccessToken(user.id);
    const shop = await fetchEtsyShopByOwner({
      keystring: app.keystring,
      sharedSecret: app.sharedSecret,
      accessToken,
    });
    const updated = await updateConnectionShop(
      user.id,
      provider,
      shop.shopId,
      shop.shopName,
    );
    return NextResponse.json({
      ok: true,
      shop: { id: shop.shopId, name: shop.shopName, currency: shop.currencyCode },
      connection: publicConnection(updated),
    });
  } catch (err) {
    if (err instanceof ConnectionNeedsReauthError) {
      return NextResponse.json(
        { error: err.message, code: "CONNECTION_NEEDS_REAUTH" },
        { status: 409 },
      );
    }
    logError("[connections] Etsy connection test failed", err, { provider });
    return NextResponse.json(
      {
        error:
          err instanceof EtsyOAuthError
            ? err.message
            : "Etsy is temporarily unreachable — try again shortly.",
        code: "CONNECTION_TEST_FAILED",
      },
      { status: 502 },
    );
  }
}
