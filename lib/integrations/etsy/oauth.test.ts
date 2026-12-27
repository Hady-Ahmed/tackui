import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildEtsyAuthorizeUrl,
  codeChallengeFor,
  createCodeVerifier,
  createStateToken,
  EtsyOAuthError,
  etsyApiBaseUrl,
  etsyUserIdFromAccessToken,
  exchangeEtsyCode,
  fetchEtsyShopByOwner,
  refreshEtsyToken,
} from "./oauth";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("PKCE helpers", () => {
  it("creates an RFC 7636 verifier and its S256 challenge", () => {
    const verifier = createCodeVerifier();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(verifier.length).toBeLessThanOrEqual(128);
    expect(verifier).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(codeChallengeFor(verifier)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Known S256 vector: challenge("abc") for the RFC's sample verifier.
    expect(codeChallengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("creates independent state values", () => {
    expect(createStateToken()).not.toBe(createStateToken());
    expect(createStateToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe("buildEtsyAuthorizeUrl", () => {
  it("builds the consent URL with the requested scopes and PKCE", () => {
    const url = new URL(
      buildEtsyAuthorizeUrl({
        keystring: "key-1",
        redirectUri: "https://app.example/api/connections/etsy/callback",
        state: "state-1",
        codeChallenge: "challenge-1",
        scopes: ["listings_r", "listings_w", "shops_r"],
      }),
    );
    expect(url.origin + url.pathname).toBe("https://www.etsy.com/oauth/connect");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe("key-1");
    expect(url.searchParams.get("scope")).toBe("listings_r listings_w shops_r");
    expect(url.searchParams.get("state")).toBe("state-1");
    expect(url.searchParams.get("code_challenge")).toBe("challenge-1");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://app.example/api/connections/etsy/callback",
    );
  });

  it("honors the test-only authorize override", () => {
    vi.stubEnv("ETSY_OAUTH_AUTHORIZE_URL", "https://mock.etsy.test/consent");
    const url = buildEtsyAuthorizeUrl({
      keystring: "k",
      redirectUri: "https://app/cb",
      state: "s",
      codeChallenge: "c",
      scopes: [],
    });
    expect(url.startsWith("https://mock.etsy.test/consent?")).toBe(true);
  });
});

describe("etsyApiBaseUrl", () => {
  it("defaults to Etsy and strips trailing slashes from the override", () => {
    expect(etsyApiBaseUrl()).toBe("https://api.etsy.com/v3/application");
    vi.stubEnv("ETSY_API_BASE_URL", "http://127.0.0.1:4100/v3/application///");
    expect(etsyApiBaseUrl()).toBe("http://127.0.0.1:4100/v3/application");
  });
});

describe("exchangeEtsyCode", () => {
  it("posts form-encoded and parses the grant", async () => {
    vi.stubEnv("ETSY_OAUTH_TOKEN_URL", "https://mock.etsy.test/token");
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        access_token: "12345.access",
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: "refresh-1",
        scope: "listings_r listings_w shops_r",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const grant = await exchangeEtsyCode({
      keystring: "key-1",
      sharedSecret: "secret-1",
      code: "code-1",
      codeVerifier: "verifier-1",
      redirectUri: "https://app/cb",
      requestedScopes: ["listings_r"],
    });

    expect(grant).toMatchObject({
      accessToken: "12345.access",
      refreshToken: "refresh-1",
      scopes: ["listings_r", "listings_w", "shops_r"],
    });
    expect(grant.expiresAt.getTime()).toBeGreaterThan(Date.now());

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://mock.etsy.test/token");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      "Content-Type": "application/x-www-form-urlencoded",
      "x-api-key": "key-1:secret-1",
    });
    const body = new URLSearchParams(String(init.body));
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("client_id")).toBe("key-1");
    expect(body.get("code")).toBe("code-1");
    expect(body.get("code_verifier")).toBe("verifier-1");
    expect(body.get("redirect_uri")).toBe("https://app/cb");
  });

  it("falls back to the requested scopes when the response omits them", async () => {
    vi.stubEnv("ETSY_OAUTH_TOKEN_URL", "https://mock.etsy.test/token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({
          access_token: "12345.access",
          refresh_token: "refresh-1",
        }),
      ),
    );
    const grant = await exchangeEtsyCode({
      keystring: "k",
      sharedSecret: "s",
      code: "c",
      codeVerifier: "v",
      redirectUri: "https://app/cb",
      requestedScopes: ["listings_r"],
    });
    expect(grant.scopes).toEqual(["listings_r"]);
    // No expires_in → one hour.
    const anHour = 59 * 60 * 1000;
    expect(grant.expiresAt.getTime() - Date.now()).toBeGreaterThan(anHour);
  });

  it("rejects a response without a refresh token", async () => {
    vi.stubEnv("ETSY_OAUTH_TOKEN_URL", "https://mock.etsy.test/token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ access_token: "a" })),
    );
    await expect(
      exchangeEtsyCode({
        keystring: "k",
        sharedSecret: "s",
        code: "c",
        codeVerifier: "v",
        redirectUri: "https://app/cb",
        requestedScopes: [],
      }),
    ).rejects.toThrow(/refresh token/);
  });

  it("maps a 401 without leaking the app secret or code", async () => {
    vi.stubEnv("ETSY_OAUTH_TOKEN_URL", "https://mock.etsy.test/token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({ error: "invalid_grant" }, 401),
      ),
    );
    const error = await exchangeEtsyCode({
      keystring: "key-secretish",
      sharedSecret: "super-secret-value",
      code: "auth-code-value",
      codeVerifier: "verifier-value",
      redirectUri: "https://app/cb",
      requestedScopes: [],
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(EtsyOAuthError);
    expect((error as EtsyOAuthError).status).toBe(401);
    expect((error as EtsyOAuthError).message).toMatch(/rejected the connection/);
    expect((error as Error).message).not.toContain("super-secret-value");
    expect((error as Error).message).not.toContain("auth-code-value");
  });

  it("keeps the raw provider response out of the OAuth error message", async () => {
    vi.stubEnv("ETSY_OAUTH_TOKEN_URL", "https://mock.etsy.test/token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ error: "invalid_request" }, 400)),
    );
    await expect(
      exchangeEtsyCode({
        keystring: "k",
        sharedSecret: "s",
        code: "c",
        codeVerifier: "v",
        redirectUri: "https://app/cb",
        requestedScopes: [],
      }),
    ).rejects.toThrow("Etsy rejected the connection. Check your app credentials, then reconnect.");
  });

  it("rejects a malformed success body", async () => {
    vi.stubEnv("ETSY_OAUTH_TOKEN_URL", "https://mock.etsy.test/token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ token_type: "Bearer" })),
    );
    await expect(
      exchangeEtsyCode({
        keystring: "k",
        sharedSecret: "s",
        code: "c",
        codeVerifier: "v",
        redirectUri: "https://app/cb",
        requestedScopes: [],
      }),
    ).rejects.toThrow(/unexpected OAuth response/);
  });
});

describe("refreshEtsyToken", () => {
  it("posts the refresh grant with the app key", async () => {
    vi.stubEnv("ETSY_OAUTH_TOKEN_URL", "https://mock.etsy.test/token");
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        access_token: "12345.new",
        refresh_token: "refresh-new",
        expires_in: 3600,
        scope: "listings_r",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const grant = await refreshEtsyToken({
      keystring: "key-1",
      sharedSecret: "secret-1",
      refreshToken: "refresh-old",
      requestedScopes: ["listings_r", "listings_w"],
    });
    expect(grant.refreshToken).toBe("refresh-new");
    const body = new URLSearchParams(
      String((fetchMock.mock.calls[0][1] as RequestInit).body),
    );
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("refresh-old");
    expect(body.get("client_id")).toBe("key-1");
  });
});

describe("etsyUserIdFromAccessToken", () => {
  it("takes the numeric owner prefix", () => {
    expect(etsyUserIdFromAccessToken("12345678.abc.def")).toBe("12345678");
    expect(etsyUserIdFromAccessToken("not-numeric.abc")).toBeNull();
    expect(etsyUserIdFromAccessToken(".abc")).toBeNull();
    expect(etsyUserIdFromAccessToken("123456789012345678901.abc")).toBeNull();
  });
});

describe("fetchEtsyShopByOwner", () => {
  it("looks the shop up by the owner prefix", async () => {
    vi.stubEnv("ETSY_API_BASE_URL", "https://mock.etsy.test/v3/application");
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        count: 1,
        results: [
          {
            shop_id: 42,
            shop_name: "Art Prints",
            currency_code: "USD",
            status: "open",
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      fetchEtsyShopByOwner({
        keystring: "key-1",
        sharedSecret: "secret-1",
        accessToken: "777.access",
      }),
    ).resolves.toEqual({
      shopId: "42",
      shopName: "Art Prints",
      currencyCode: "USD",
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://mock.etsy.test/v3/application/users/777/shops");
    expect(init.headers).toMatchObject({
      Authorization: "Bearer 777.access",
      "x-api-key": "key-1:secret-1",
    });
  });

  it("reads the single shop object Etsy returns directly", async () => {
    vi.stubEnv("ETSY_API_BASE_URL", "https://mock.etsy.test/v3/application");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({
          shop_id: 55,
          user_id: 777,
          shop_name: "Direct Shop",
          currency_code: "EUR",
          status: "open",
          listing_active_count: 0,
        }),
      ),
    );

    await expect(
      fetchEtsyShopByOwner({
        keystring: "key-1",
        sharedSecret: "secret-1",
        accessToken: "777.access",
      }),
    ).resolves.toEqual({
      shopId: "55",
      shopName: "Direct Shop",
      currencyCode: "EUR",
    });
  });

  it("rejects a token without a numeric owner", async () => {
    await expect(
      fetchEtsyShopByOwner({
        keystring: "k",
        sharedSecret: "s",
        accessToken: "opaque-token",
      }),
    ).rejects.toThrow(/numeric owner id/);
  });

  it("maps an upstream failure and an empty shop list", async () => {
    vi.stubEnv("ETSY_API_BASE_URL", "https://mock.etsy.test/v3/application");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ error: "unauthorized" }, 401)),
    );
    await expect(
      fetchEtsyShopByOwner({
        keystring: "k",
        sharedSecret: "s",
        accessToken: "7.a",
      }),
    ).rejects.toMatchObject({ status: 401 });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ count: 0, results: [] })),
    );
    await expect(
      fetchEtsyShopByOwner({
        keystring: "k",
        sharedSecret: "s",
        accessToken: "7.a",
      }),
    ).rejects.toThrow(/No Etsy shop was found/);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ something: "else" })),
    );
    await expect(
      fetchEtsyShopByOwner({
        keystring: "k",
        sharedSecret: "s",
        accessToken: "7.a",
      }),
    ).rejects.toThrow(/unexpected shop response/);
  });
});
