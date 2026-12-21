import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const mockGetRequestUser = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/context", () => ({
  getRequestUser: (...a: unknown[]) => mockGetRequestUser(...a),
}));
vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));
const mockResolveConnectionBlockers = vi.hoisted(() => vi.fn());
vi.mock("@/lib/missions/actions", () => ({
  resolveConnectionBlockers: mockResolveConnectionBlockers,
}));

import { GET } from "./route";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import {
  createOAuthState,
  getConnection,
  saveConnectionApp,
  type ConnectionProvider,
} from "@/lib/integrations/connections";
import { checkUserLimit } from "@/lib/ratelimit/middleware";

const USER = { id: "conn-cb-user", role: "user", name: null, email: null, orgId: "org-1" };
const ENCRYPTION_TEST_KEY = "45".repeat(32);

function params(provider: string) {
  return { params: Promise.resolve({ provider }) };
}

function callback(query: string, provider = "etsy") {
  return GET(
    new NextRequest(`http://localhost:3000/api/connections/${provider}/callback${query}`),
    params(provider),
  );
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function seedAppAndState(options: { returnTo?: string | null; state?: string } = {}) {
  await saveConnectionApp({
    userId: USER.id,
    orgId: USER.orgId,
    provider: "etsy",
    appName: null,
    appKey: "key-1",
    appSecret: "secret-1",
  });
  const state = options.state ?? "state-value-123";
  await createOAuthState({
    userId: USER.id,
    provider: "etsy",
    state,
    codeVerifier: "verifier-1",
    returnTo: options.returnTo ?? "/app/connections",
  });
  return state;
}

function stubEtsy(options: {
  tokenStatus?: number;
  tokenBody?: unknown;
  shopStatus?: number;
  shopBody?: unknown;
} = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/oauth/token")) {
      return jsonResponse(
        options.tokenBody ?? {
          access_token: "777.access",
          refresh_token: "refresh-1",
          expires_in: 3600,
          scope: "listings_r listings_w shops_r",
        },
        options.tokenStatus ?? 200,
      );
    }
    if (url.includes("/users/777/shops")) {
      return jsonResponse(
        options.shopBody ?? {
          count: 1,
          results: [
            { shop_id: 42, shop_name: "Art Prints", currency_code: "USD" },
          ],
        },
        options.shopStatus ?? 200,
      );
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv("DB_ENCRYPTION_KEY", ENCRYPTION_TEST_KEY);
  vi.stubEnv("ETSY_OAUTH_TOKEN_URL", "https://mock.etsy.test/oauth/token");
  vi.stubEnv("ETSY_API_BASE_URL", "https://mock.etsy.test/v3/application");
  await runMigrations();
  await query(`DELETE FROM oauth_connections WHERE user_id = $1`, [USER.id]);
  await query(`DELETE FROM oauth_states WHERE user_id = $1`, [USER.id]);
  mockGetRequestUser.mockResolvedValue(null);
  mockResolveConnectionBlockers.mockResolvedValue(0);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("GET /api/connections/:provider/callback", () => {
  it("exchanges the code, stores the grant, and resolves blockers", async () => {
    const state = await seedAppAndState();
    stubEtsy();

    const res = await callback(`?state=${state}&code=auth-code`);

    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe(
      "http://localhost:3000/app/connections?connection=connected&provider=etsy",
    );
    const row = await getConnection(USER.id, "etsy");
    expect(row).toMatchObject({
      status: "connected",
      accountId: "42",
      accountName: "Art Prints",
      scopes: ["listings_r", "listings_w", "shops_r"],
    });
    expect(row?.refreshTokenEncrypted).not.toBe("refresh-1");
    expect(mockResolveConnectionBlockers).toHaveBeenCalledWith(USER.id, "etsy");
    expect(await query(`SELECT 1 FROM oauth_states WHERE user_id = $1`, [USER.id]))
      .toMatchObject({ rowCount: 0 });
  });

  it("returns to a validated deep link with the result", async () => {
    const state = await seedAppAndState({
      returnTo: "/app/missions?id=m1",
    });
    stubEtsy();
    const res = await callback(`?state=${state}&code=auth-code`);
    expect(res.headers.get("Location")).toBe(
      "http://localhost:3000/app/missions?id=m1&connection=connected&provider=etsy",
    );
  });

  it("rejects a replayed state before any exchange", async () => {
    const state = await seedAppAndState();
    const fetchMock = stubEtsy();
    expect((await callback(`?state=${state}&code=first`)).status).toBe(303);
    fetchMock.mockClear();
    mockResolveConnectionBlockers.mockClear();

    const replay = await callback(`?state=${state}&code=second`);
    expect(replay.status).toBe(400);
    await expect(replay.json()).resolves.toMatchObject({
      code: "CONNECTION_STATE_INVALID",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("redirects the denial without exchanging the code", async () => {
    const state = await seedAppAndState();
    const fetchMock = stubEtsy();
    const res = await callback(`?state=${state}&error=access_denied`);
    expect(res.headers.get("Location")).toBe(
      "http://localhost:3000/app/connections?connection=error&reason=denied&provider=etsy",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("consumes the state before rejecting a provider mismatch", async () => {
    const state = await seedAppAndState();
    const res = await callback(`?state=${state}&code=code`, "github");
    expect(res.status).toBe(403);
    expect(
      await query(`SELECT 1 FROM oauth_states WHERE user_id = $1`, [USER.id]),
    ).toMatchObject({ rowCount: 0 });
  });

  it("rejects a state whose provider is no longer registered", async () => {
    await createOAuthState({
      userId: USER.id,
      provider: "shopify" as unknown as ConnectionProvider,
      state: "state-gone",
      codeVerifier: "verifier-1",
      returnTo: "/app/connections",
    });
    const res = await callback("?state=state-gone&code=code", "shopify");
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      code: "CONNECTION_PROVIDER_UNKNOWN",
    });
  });

  it("rejects a session that belongs to another user", async () => {
    const state = await seedAppAndState();
    mockGetRequestUser.mockResolvedValue({
      id: "other-user",
      role: "user",
      name: null,
      email: null,
      orgId: "org-other",
    });
    const res = await callback(`?state=${state}&code=code`);
    expect(res.status).toBe(403);
  });

  it("redirects an upstream exchange failure without connecting", async () => {
    const state = await seedAppAndState();
    stubEtsy({ tokenStatus: 401, tokenBody: { error: "invalid_grant" } });

    const res = await callback(`?state=${state}&code=code`);

    expect(res.headers.get("Location")).toBe(
      "http://localhost:3000/app/connections?connection=error&reason=oauth&provider=etsy",
    );
    expect((await getConnection(USER.id, "etsy"))?.status).toBe("disconnected");
    expect(mockResolveConnectionBlockers).not.toHaveBeenCalled();
  });

  it("redirects to setup when the app row is missing or unreadable", async () => {
    const state = await seedAppAndState();
    await query(`DELETE FROM oauth_connections WHERE user_id = $1`, [USER.id]);
    const missing = await callback(`?state=${state}&code=code`);
    expect(missing.headers.get("Location")).toBe(
      "http://localhost:3000/app/connections?connection=error&reason=app_credentials&provider=etsy",
    );

    await query(`DELETE FROM oauth_states WHERE user_id = $1`, [USER.id]);
    const state2 = await seedAppAndState();
    await query(
      `UPDATE oauth_connections SET app_key_encrypted = 'enc:v1:broken'
       WHERE user_id = $1`,
      [USER.id],
    );
    const broken = await callback(`?state=${state2}&code=code`);
    expect(broken.headers.get("Location")).toContain("reason=app_credentials");
  });

  it("applies the per-user connection limit after the state resolves", async () => {
    const state = await seedAppAndState();
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      NextResponse.json({ error: "Too many requests" }, { status: 429 }),
    );
    const res = await callback(`?state=${state}&code=code`);
    expect(res.status).toBe(429);
    // The state is single-use even when the callback is rate-limited; a
    // retry must start a new authorization (never replay this one).
    expect(
      await query(`SELECT 1 FROM oauth_states WHERE user_id = $1`, [USER.id]),
    ).toMatchObject({ rowCount: 0 });
  });

  it("still stores the grant when blocker auto-resolve fails", async () => {
    const state = await seedAppAndState();
    stubEtsy();
    mockResolveConnectionBlockers.mockRejectedValue(new Error("db down"));
    const res = await callback(`?state=${state}&code=code`);
    expect(res.headers.get("Location")).toContain("connection=connected");
    expect((await getConnection(USER.id, "etsy"))?.status).toBe("connected");
  });
});
