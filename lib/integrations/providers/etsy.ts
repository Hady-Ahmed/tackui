/**
 * Etsy adapter for the connection layer.
 *
 * Everything Etsy-specific lives here: the BYO Seller App form, the PKCE
 * authorize URL, the token exchange/refresh, the shop lookup, and the
 * `etsy_*` credential keys the toolkit consumes. The store, broker, routes,
 * and UI stay provider-agnostic.
 */

import { z } from "zod";
import {
  buildEtsyAuthorizeUrl,
  EtsyOAuthError,
  exchangeEtsyCode,
  fetchEtsyShopByOwner,
  refreshEtsyToken,
} from "@/lib/integrations/etsy/oauth";
import type {
  ConnectionProviderAdapter,
  ConnectionProviderMeta,
  ParseAppResult,
  ProviderAccount,
  ProviderAccountInput,
  ProviderAuthorizeInput,
  ProviderExchangeInput,
  ProviderGrant,
  ProviderRefreshInput,
  ProviderRunDepsInput,
} from "./types";

const meta: ConnectionProviderMeta = {
  label: "Etsy",
  /** Minimum scopes the drafts flow needs; frozen at consent. */
  requiredScopes: ["listings_r", "listings_w", "shops_r"],
  authorizePath: "/api/connections/etsy/authorize",
  appLabel: "Seller App",
  accountNoun: "shop",
  appFieldsSummary: "keystring and shared secret",
  ui: {
    description:
      "Create draft listings for your own shop. You register your own Etsy Seller App — this app never uses a platform-wide shop connection.",
    instructions: [
      {
        before: "Create an app in the ",
        link: {
          label: "Etsy Developer Portal",
          href: "https://www.etsy.com/developers/your-apps",
        },
        after: ".",
      },
      {
        before: "Register this exact callback URL (it must be https):",
        showCallback: true,
      },
    ],
    fields: [
      {
        key: "keystring",
        label: "Keystring",
        kind: "text",
        placeholder: "Your Seller App keystring",
        replacePlaceholder: "Saved — enter a new keystring to replace",
      },
      {
        key: "sharedSecret",
        label: "Shared secret",
        kind: "secret",
        placeholder: "Your Seller App shared secret",
        replacePlaceholder: "Saved — enter a new secret to replace",
      },
    ],
    connectCopy:
      "Connect your Etsy shop to let agents create drafts for it. Approve the draft/read permissions when Etsy asks.",
    connectLabel: "Connect Etsy shop",
    appRequiredHint: "Save your Seller App credentials first.",
    accountFallbackName: "Your Etsy shop",
    replaceTitle: "Replace the Etsy Seller App",
    replaceMessage:
      "Saving new app credentials disconnects the current Etsy shop, because the OAuth grant belongs to the old app. The shop's drafts are not affected. Replace the app?",
    disconnectTitle: "Disconnect Etsy",
    disconnectMessage:
      "Disconnect this Etsy shop? The saved Seller App and OAuth grant are deleted; drafts already on Etsy are untouched. Agents that use Etsy will stop until you connect again.",
  },
};

const appSchema = z.object({
  keystring: z.string().trim().min(1).max(256),
  sharedSecret: z.string().trim().min(1).max(256),
  appName: z.string().trim().max(120).optional(),
});

function parseAppCredentials(body: unknown): ParseAppResult {
  const parsed = appSchema.safeParse(body);
  if (!parsed.success) return { success: false, error: parsed.error };
  return {
    success: true,
    data: {
      appKey: parsed.data.keystring,
      appSecret: parsed.data.sharedSecret,
      appName: parsed.data.appName ?? null,
    },
  };
}

function buildAuthorizeUrl(input: ProviderAuthorizeInput): string {
  return buildEtsyAuthorizeUrl({
    keystring: input.appKey,
    redirectUri: input.redirectUri,
    state: input.state,
    codeChallenge: input.codeChallenge,
    scopes: input.scopes,
  });
}

function exchangeCode(input: ProviderExchangeInput): Promise<ProviderGrant> {
  return exchangeEtsyCode({
    keystring: input.appKey,
    sharedSecret: input.appSecret,
    code: input.code,
    codeVerifier: input.codeVerifier,
    redirectUri: input.redirectUri,
    requestedScopes: input.requestedScopes,
  });
}

function refreshToken(input: ProviderRefreshInput): Promise<ProviderGrant> {
  return refreshEtsyToken({
    keystring: input.appKey,
    sharedSecret: input.appSecret,
    refreshToken: input.refreshToken,
    requestedScopes: input.requestedScopes,
  });
}

async function fetchAccount(input: ProviderAccountInput): Promise<ProviderAccount> {
  const shop = await fetchEtsyShopByOwner({
    keystring: input.appKey,
    sharedSecret: input.appSecret,
    accessToken: input.accessToken,
  });
  return {
    accountId: shop.shopId,
    accountName: shop.shopName,
    ...(shop.currencyCode ? { metadata: { currency: shop.currencyCode } } : {}),
  };
}

function buildRunDeps(input: ProviderRunDepsInput) {
  // The toolkit's constructor/env idiom derives these exact dep keys from
  // `toolkits/etsy.py`; the adapter is the only place that mapping lives.
  // Literal names, not the registry slug: renaming the registry entry must
  // not silently break the toolkit contract.
  const keys = [
    "etsy_keystring",
    "etsy_shared_secret",
    "etsy_access_token",
    "etsy_shop_id",
  ];
  return {
    contextItems: [
      { description: keys[0], value: input.appKey },
      { description: keys[1], value: input.appSecret },
      { description: keys[2], value: input.accessToken },
      // A shop id is an identifier, not a credential — keep it out of the
      // worker's exact-value secret scrub so timeline tool args stay legible.
      { description: keys[3], value: input.accountId, secret: false },
    ],
    reservedDepKeys: keys,
  };
}

export const etsyProvider: ConnectionProviderAdapter = {
  provider: "etsy",
  meta,
  parseAppCredentials,
  buildAuthorizeUrl,
  exchangeCode,
  refreshToken,
  fetchAccount,
  buildRunDeps,
  isInvalidGrantError: (err) =>
    err instanceof EtsyOAuthError && err.code === "invalid_grant",
  isOAuthError: (err) => err instanceof EtsyOAuthError,
};
