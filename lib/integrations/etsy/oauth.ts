/**
 * Etsy OAuth (PKCE) helpers.
 *
 * Requests are form-encoded, per Etsy's v3 token endpoint. The API base is
 * overridable for tests; production always talks to the fixed Etsy hosts.
 * No token, code, or verifier is ever logged or included in an error message.
 */

import { z } from "zod";

export const ETSY_AUTHORIZE_URL = "https://www.etsy.com/oauth/connect";
export const ETSY_TOKEN_URL = "https://api.etsy.com/v3/public/oauth/token";
export const ETSY_API_BASE_DEFAULT = "https://api.etsy.com/v3/application";

const REQUEST_TIMEOUT_MS = 15_000;

export class EtsyOAuthError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
  ) {
    super(message);
    this.name = "EtsyOAuthError";
  }
}

export function etsyApiBaseUrl(): string {
  return (process.env.ETSY_API_BASE_URL || ETSY_API_BASE_DEFAULT).replace(
    /\/+$/,
    "",
  );
}

function tokenUrl(): string {
  return process.env.ETSY_OAUTH_TOKEN_URL || ETSY_TOKEN_URL;
}

function requestSignal(): AbortSignal | undefined {
  return typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    : undefined;
}

// PKCE primitives are provider-agnostic; re-exported here so the Etsy
// helpers stay a single import site for the toolkit's OAuth tests.
export {
  codeChallengeFor,
  createCodeVerifier,
  createStateToken,
} from "../oauth";

export interface AuthorizeUrlInput {
  keystring: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scopes: readonly string[];
}

export function buildEtsyAuthorizeUrl(input: AuthorizeUrlInput): string {
  const url = new URL(
    process.env.ETSY_OAUTH_AUTHORIZE_URL || ETSY_AUTHORIZE_URL,
  );
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.keystring);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("scope", input.scopes.join(" "));
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
  expires_in: z.number().int().positive().max(60 * 60 * 24 * 30).optional(),
  refresh_token: z.string().min(1).optional(),
  scope: z.string().optional(),
});

export interface EtsyTokenGrant {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  scopes: string[];
}

function parseScopes(value: string | undefined): string[] {
  return (
    value
      ?.split(/[\s,]+/)
      .map((scope) => scope.trim())
      .filter(Boolean) ?? []
  );
}

function expiresAt(expiresIn: number | undefined): Date {
  // Etsy documents ~1 hour. Default to 1 hour when a response omits the
  // field; the broker's 5-minute freshness margin absorbs clock skew.
  return new Date(Date.now() + (expiresIn ?? 3600) * 1000);
}

async function readError(res: Response): Promise<EtsyOAuthError> {
  let upstream: string | null = null;
  try {
    const body: unknown = await res.json();
    if (body && typeof body === "object" && "error" in body) {
      const value = (body as { error: unknown }).error;
      if (typeof value === "string") upstream = value.slice(0, 200);
    }
  } catch {
    // Non-JSON upstream body — the generic message below stands.
  }
  return new EtsyOAuthError(
    res.status === 429 ? "Etsy is limiting requests. Wait a few minutes and try again."
      : res.status < 500 ? "Etsy rejected the connection. Check your app credentials, then reconnect."
      : "Etsy is temporarily unavailable. Try again shortly.",
    res.status,
    upstream,
  );
}

async function postToken(
  params: URLSearchParams,
  apiKey: string,
  requestedScopes: readonly string[],
): Promise<EtsyTokenGrant> {
  const res = await fetch(tokenUrl(), {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "x-api-key": apiKey,
    },
    body: params.toString(),
    signal: requestSignal(),
    cache: "no-store",
  });
  if (!res.ok) throw await readError(res);
  const parsed = tokenResponseSchema.safeParse(
    await res.json().catch(() => null),
  );
  if (!parsed.success) {
    throw new EtsyOAuthError(
      "Etsy returned an unexpected OAuth response — try connecting again.",
      502,
      null,
    );
  }
  const data = parsed.data;
  if (!data.refresh_token) {
    throw new EtsyOAuthError(
      "Etsy did not return a refresh token — try connecting again.",
      502,
      null,
    );
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: expiresAt(data.expires_in),
    scopes:
      parseScopes(data.scope).length > 0
        ? parseScopes(data.scope)
        : [...requestedScopes],
  };
}

export async function exchangeEtsyCode(input: {
  keystring: string;
  sharedSecret: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  requestedScopes: readonly string[];
}): Promise<EtsyTokenGrant> {
  const params = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: input.keystring,
    redirect_uri: input.redirectUri,
    code: input.code,
    code_verifier: input.codeVerifier,
  });
  return postToken(
    params,
    `${input.keystring}:${input.sharedSecret}`,
    input.requestedScopes,
  );
}

export async function refreshEtsyToken(input: {
  keystring: string;
  sharedSecret: string;
  refreshToken: string;
  requestedScopes: readonly string[];
}): Promise<EtsyTokenGrant> {
  const params = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: input.keystring,
    refresh_token: input.refreshToken,
  });
  return postToken(
    params,
    `${input.keystring}:${input.sharedSecret}`,
    input.requestedScopes,
  );
}

/** The numeric owner id Etsy prefixes onto the access token. */
export function etsyUserIdFromAccessToken(accessToken: string): string | null {
  const prefix = accessToken.split(".")[0];
  return /^\d{1,20}$/.test(prefix) ? prefix : null;
}

const shopSchema = z.object({
  shop_id: z.number().int().positive(),
  shop_name: z.string().nullish(),
  currency_code: z.string().nullish(),
  status: z.string().nullish(),
});

// Etsy currently returns the shop object directly from
// GET /users/{user_id}/shops. Older responses wrapped it in
// `{count, results: [...]}`; keep accepting that shape as a fallback.
const shopListResponseSchema = z.object({
  count: z.number().optional(),
  results: z.array(shopSchema),
});

export interface EtsyShop {
  shopId: string;
  shopName: string | null;
  currencyCode: string | null;
}

function toEtsyShop(shop: z.infer<typeof shopSchema>): EtsyShop {
  return {
    shopId: String(shop.shop_id),
    shopName: shop.shop_name ?? null,
    currencyCode: shop.currency_code ?? null,
  };
}

export async function fetchEtsyShopByOwner(input: {
  keystring: string;
  sharedSecret: string;
  accessToken: string;
}): Promise<EtsyShop> {
  const userId = etsyUserIdFromAccessToken(input.accessToken);
  if (!userId) {
    throw new EtsyOAuthError(
      "Etsy's access token didn't carry a numeric owner id — reconnect the shop.",
      502,
      null,
    );
  }
  const res = await fetch(`${etsyApiBaseUrl()}/users/${userId}/shops`, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${input.accessToken}`,
      "x-api-key": `${input.keystring}:${input.sharedSecret}`,
    },
    signal: requestSignal(),
    cache: "no-store",
  });
  if (!res.ok) throw await readError(res);
  const body: unknown = await res.json().catch(() => null);
  const direct = shopSchema.safeParse(body);
  if (direct.success) return toEtsyShop(direct.data);

  const listed = shopListResponseSchema.safeParse(body);
  if (listed.success) {
    const shop = listed.data.results[0];
    if (!shop) {
      throw new EtsyOAuthError(
        "No Etsy shop was found for this account — create or activate your shop, then try connecting again.",
        404,
        "no_shop",
      );
    }
    return toEtsyShop(shop);
  }

  throw new EtsyOAuthError(
    "Etsy returned an unexpected shop response — try connecting again.",
    502,
    null,
  );
}
