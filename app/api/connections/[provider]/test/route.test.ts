import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockGetCurrentUser = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/context", () => ({
  getCurrentUser: (...a: unknown[]) => mockGetCurrentUser(...a),
}));
vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));
const mockAccessToken = vi.hoisted(() => vi.fn());
vi.mock("@/lib/integrations/tokens", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@/lib/integrations/tokens")
  >();
  return { ...actual, getConnectionAccessToken: mockAccessToken };
});

import { POST } from "./route";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import {
  getConnection,
  saveConnectionApp,
  storeConnectionTokens,
  updateConnectionAccount,
} from "@/lib/integrations/connections";
import { ConnectionNeedsReauthError } from "@/lib/integrations/tokens";

const USER = { id: "conn-test-user", role: "user", name: null, email: null, orgId: "org-1" };
const ENCRYPTION_TEST_KEY = "56".repeat(32);

function params(provider: string) {
  return { params: Promise.resolve({ provider }) };
}

function testRequest(provider = "etsy") {
  return POST(
    new NextRequest(`http://localhost:3000/api/connections/${provider}/test`, {
      method: "POST",
    }),
    params(provider),
  );
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function seedReadyConnection() {
  await saveConnectionApp({
    userId: USER.id,
    orgId: USER.orgId,
    provider: "etsy",
    appName: null,
    appKey: "key-1",
    appSecret: "secret-1",
  });
  await updateConnectionAccount(USER.id, "etsy", "42", null);
  await storeConnectionTokens({
    userId: USER.id,
    provider: "etsy",
    accessToken: "777.access",
    refreshToken: "refresh-1",
    accessExpiresAt: new Date(Date.now() + 3_600_000),
    scopes: ["listings_r", "listings_w", "shops_r"],
    accountId: "42",
    accountName: null,
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv("DB_ENCRYPTION_KEY", ENCRYPTION_TEST_KEY);
  vi.stubEnv("ETSY_API_BASE_URL", "https://mock.etsy.test/v3/application");
  await runMigrations();
  await query(`DELETE FROM oauth_connections WHERE user_id = $1`, [USER.id]);
  mockGetCurrentUser.mockResolvedValue(USER);
  mockAccessToken.mockResolvedValue("777.access");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("POST /api/connections/:provider/test", () => {
  it("409s until the app and grant exist", async () => {
    const res = await testRequest();
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      code: "CONNECTION_NOT_READY",
      stage: "app_credentials",
    });
  });

  it("resolves the shop by owner id and refreshes the display name", async () => {
    await seedReadyConnection();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({
          count: 1,
          results: [
            { shop_id: 42, shop_name: "Art Prints", currency_code: "USD" },
          ],
        }),
      ),
    );

    const res = await testRequest();

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      account: { id: "42", name: "Art Prints", currency: "USD" },
      connection: { connected: true, accountName: "Art Prints" },
    });
    expect((await getConnection(USER.id, "etsy"))?.accountName).toBe(
      "Art Prints",
    );
  });

  it("maps an expired grant to a reconnect ask", async () => {
    await seedReadyConnection();
    mockAccessToken.mockRejectedValue(
      new ConnectionNeedsReauthError("reconnect"),
    );
    const res = await testRequest();
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      code: "CONNECTION_NEEDS_REAUTH",
    });
  });

  it("maps an Etsy failure to 502 with safe copy", async () => {
    await seedReadyConnection();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ error: "unauthorized" }, 401)),
    );
    const res = await testRequest();
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.code).toBe("CONNECTION_TEST_FAILED");
    expect(JSON.stringify(body)).not.toContain("777.access");
    expect(JSON.stringify(body)).not.toContain("secret-1");
  });

  it("requires a session and a known provider", async () => {
    mockGetCurrentUser.mockResolvedValueOnce(null);
    expect((await testRequest()).status).toBe(401);
    expect((await testRequest("github")).status).toBe(404);
  });
});
