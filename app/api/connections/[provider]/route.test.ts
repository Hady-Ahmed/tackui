import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const mockGetCurrentUser = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/context", () => ({
  getCurrentUser: (...a: unknown[]) => mockGetCurrentUser(...a),
}));
vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));

import { GET, DELETE } from "./route";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import { saveConnectionApp } from "@/lib/integrations/connections";
import { checkUserLimit } from "@/lib/ratelimit/middleware";

const USER = { id: "conn-get-user", role: "user", name: null, email: null, orgId: "org-1" };
const ENCRYPTION_TEST_KEY = "12".repeat(32);

function params(provider: string) {
  return { params: Promise.resolve({ provider }) };
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv("DB_ENCRYPTION_KEY", ENCRYPTION_TEST_KEY);
  await runMigrations();
  await query(`DELETE FROM oauth_connections WHERE user_id = $1`, [USER.id]);
  mockGetCurrentUser.mockResolvedValue(USER);
  vi.mocked(checkUserLimit).mockReturnValue(null);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /api/connections/:provider", () => {
  it("returns a disconnected default without a row", async () => {
    const res = await GET(
      new NextRequest("http://localhost:3000/api/connections/etsy"),
      params("etsy"),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    await expect(res.json()).resolves.toMatchObject({
      provider: "etsy",
      label: "Etsy",
      callbackUrl: "http://localhost:3000/api/connections/etsy/callback",
      connection: {
        provider: "etsy",
        appConfigured: false,
        connected: false,
        status: "disconnected",
        requiredScopes: ["listings_r", "listings_w", "shops_r"],
      },
    });
  });

  it("reports app presence without ever returning the saved secret", async () => {
    await saveConnectionApp({
      userId: USER.id,
      orgId: USER.orgId,
      provider: "etsy",
      appName: "My app",
      keystring: "visible-key",
      sharedSecret: "never-visible",
    });
    const res = await GET(
      new NextRequest("http://localhost:3000/api/connections/etsy"),
      params("etsy"),
    );
    const body = await res.json();
    expect(body.connection).toMatchObject({
      appConfigured: true,
      appName: "My app",
      connected: false,
    });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("visible-key");
    expect(serialized).not.toContain("never-visible");
  });

  it("requires a session, a known provider, and the read limit", async () => {
    mockGetCurrentUser.mockResolvedValueOnce(null);
    expect(
      (
        await GET(
          new NextRequest("http://localhost:3000/api/connections/etsy"),
          params("etsy"),
        )
      ).status,
    ).toBe(401);

    expect(
      (
        await GET(
          new NextRequest("http://localhost:3000/api/connections/unknown"),
          params("unknown"),
        )
      ).status,
    ).toBe(404);

    vi.mocked(checkUserLimit).mockReturnValueOnce(
      NextResponse.json({ error: "Too many requests" }, { status: 429 }),
    );
    expect(
      (
        await GET(
          new NextRequest("http://localhost:3000/api/connections/etsy"),
          params("etsy"),
        )
      ).status,
    ).toBe(429);
  });
});

describe("DELETE /api/connections/:provider", () => {
  it("404s when nothing is connected", async () => {
    const res = await DELETE(
      new NextRequest("http://localhost:3000/api/connections/etsy", {
        method: "DELETE",
      }),
      params("etsy"),
    );
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toMatchObject({
      code: "CONNECTION_NOT_FOUND",
    });
  });

  it("removes the connection and its grant", async () => {
    await saveConnectionApp({
      userId: USER.id,
      orgId: USER.orgId,
      provider: "etsy",
      appName: null,
      keystring: "k",
      sharedSecret: "s",
    });
    const res = await DELETE(
      new NextRequest("http://localhost:3000/api/connections/etsy", {
        method: "DELETE",
      }),
      params("etsy"),
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      provider: "etsy",
      deleted: true,
    });
    const rows = await query(
      `SELECT 1 FROM oauth_connections WHERE user_id = $1`,
      [USER.id],
    );
    expect(rows.rowCount).toBe(0);
  });
});
