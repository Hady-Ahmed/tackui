import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const mockGetCurrentUser = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/context", () => ({
  getCurrentUser: (...a: unknown[]) => mockGetCurrentUser(...a),
}));
vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));

import { GET } from "./route";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import { saveConnectionApp } from "@/lib/integrations/connections";
import { checkUserLimit } from "@/lib/ratelimit/middleware";

const USER = {
  id: "conn-list-user",
  role: "user",
  name: null,
  email: null,
  orgId: "org-1",
};
const ENCRYPTION_TEST_KEY = "67".repeat(32);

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

describe("GET /api/connections", () => {
  it("lists every registered provider with public UI metadata", async () => {
    const res = await GET(
      new NextRequest("http://localhost:3000/api/connections"),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await res.json();
    const etsy = body.providers.find(
      (provider: { provider: string }) => provider.provider === "etsy",
    );
    expect(etsy).toMatchObject({
      provider: "etsy",
      label: "Etsy",
      appLabel: "Seller App",
      accountNoun: "shop",
      authorizePath: "/api/connections/etsy/authorize",
      callbackUrl: "http://localhost:3000/api/connections/etsy/callback",
      ui: {
        fields: [
          { key: "keystring", label: "Keystring", kind: "text" },
          { key: "sharedSecret", label: "Shared secret", kind: "secret" },
        ],
      },
      connection: {
        appConfigured: false,
        connected: false,
        status: "disconnected",
      },
    });
  });

  it("never serializes a saved secret", async () => {
    await saveConnectionApp({
      userId: USER.id,
      orgId: USER.orgId,
      provider: "etsy",
      appName: "My app",
      appKey: "visible-key",
      appSecret: "never-visible",
    });

    const res = await GET(
      new NextRequest("http://localhost:3000/api/connections"),
    );
    const serialized = JSON.stringify(await res.json());
    expect(serialized).not.toContain("visible-key");
    expect(serialized).not.toContain("never-visible");
  });

  it("requires a session and the read limit", async () => {
    mockGetCurrentUser.mockResolvedValueOnce(null);
    expect(
      (
        await GET(new NextRequest("http://localhost:3000/api/connections"))
      ).status,
    ).toBe(401);

    vi.mocked(checkUserLimit).mockReturnValueOnce(
      NextResponse.json({ error: "Too many requests" }, { status: 429 }),
    );
    expect(
      (
        await GET(new NextRequest("http://localhost:3000/api/connections"))
      ).status,
    ).toBe(429);
  });
});
