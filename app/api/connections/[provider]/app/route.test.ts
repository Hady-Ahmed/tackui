import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockGetCurrentUser = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/context", () => ({
  getCurrentUser: (...a: unknown[]) => mockGetCurrentUser(...a),
}));
vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));

import { PUT } from "./route";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import { getConnection } from "@/lib/integrations/connections";

const USER = { id: "conn-app-user", role: "user", name: null, email: null, orgId: "org-1" };
const ENCRYPTION_TEST_KEY = "23".repeat(32);

function params(provider: string) {
  return { params: Promise.resolve({ provider }) };
}

function put(body: unknown, provider = "etsy") {
  return PUT(
    new NextRequest("http://localhost:3000/api/connections/etsy/app", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    params(provider),
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv("DB_ENCRYPTION_KEY", ENCRYPTION_TEST_KEY);
  await runMigrations();
  await query(`DELETE FROM oauth_connections WHERE user_id = $1`, [USER.id]);
  mockGetCurrentUser.mockResolvedValue(USER);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("PUT /api/connections/:provider/app", () => {
  it("saves the app write-only and returns presence only", async () => {
    const res = await put({
      keystring: " 101112 ",
      sharedSecret: " 131415 ",
      appName: "Seller app",
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.connection).toMatchObject({
      provider: "etsy",
      appConfigured: true,
      appName: "Seller app",
      connected: false,
    });
    expect(JSON.stringify(body)).not.toContain("101112");
    expect(JSON.stringify(body)).not.toContain("131415");

    const row = await getConnection(USER.id, "etsy");
    expect(row?.appKeyEncrypted).not.toBe("101112");
  });

  it("rejects a missing field, blank values, and an invalid body", async () => {
    for (const body of [
      { keystring: "k" },
      { keystring: "", sharedSecret: "s" },
      { keystring: "k", sharedSecret: "   " },
      { keystring: "k", sharedSecret: "s", appName: "x".repeat(121) },
    ]) {
      const res = await put(body);
      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toMatchObject({
        error: "Validation failed",
      });
    }

    const invalid = await PUT(
      new NextRequest("http://localhost:3000/api/connections/etsy/app", {
        method: "PUT",
        body: "not json",
      }),
      params("etsy"),
    );
    expect(invalid.status).toBe(400);
    await expect(invalid.json()).resolves.toMatchObject({
      code: "CONNECTION_INVALID",
    });
  });

  it("requires a session and a known provider", async () => {
    mockGetCurrentUser.mockResolvedValueOnce(null);
    expect(
      (
        await put({ keystring: "k", sharedSecret: "s" })
      ).status,
    ).toBe(401);

    expect(
      (
        await put({ keystring: "k", sharedSecret: "s" }, "github")
      ).status,
    ).toBe(404);
  });

  it("replaces the app and drops the previous grant", async () => {
    await put({ keystring: "k1", sharedSecret: "s1" });
    await query(
      `UPDATE oauth_connections SET status = 'connected',
         refresh_token_encrypted = 'r', access_token_encrypted = 'a',
         account_id = 'shop'
       WHERE user_id = $1`,
      [USER.id],
    );

    const res = await put({ keystring: "k2", sharedSecret: "s2" });
    expect(res.status).toBe(200);
    const row = await getConnection(USER.id, "etsy");
    expect(row?.status).toBe("disconnected");
    expect(row?.refreshTokenEncrypted).toBeNull();
    expect(row?.accountId).toBeNull();
  });
});
