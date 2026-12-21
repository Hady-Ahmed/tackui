import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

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
import {
  connectionAppSecrets,
  getConnection,
  saveConnectionApp,
} from "@/lib/integrations/connections";

const USER = { id: "conn-auth-user", role: "user", name: null, email: null, orgId: "org-1" };
const ENCRYPTION_TEST_KEY = "34".repeat(32);

function params(provider: string) {
  return { params: Promise.resolve({ provider }) };
}

function authorize(query: string, provider = "etsy") {
  return GET(
    new NextRequest(`http://localhost:3000/api/connections/${provider}/authorize${query}`),
    params(provider),
  );
}

async function seedApp() {
  return saveConnectionApp({
    userId: USER.id,
    orgId: USER.orgId,
    provider: "etsy",
    appName: null,
    appKey: "key-1",
    appSecret: "secret-1",
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv("DB_ENCRYPTION_KEY", ENCRYPTION_TEST_KEY);
  vi.stubEnv("ETSY_OAUTH_AUTHORIZE_URL", "https://mock.etsy.test/consent");
  await runMigrations();
  await query(`DELETE FROM oauth_connections WHERE user_id = $1`, [USER.id]);
  await query(`DELETE FROM oauth_states WHERE user_id = $1`, [USER.id]);
  mockGetCurrentUser.mockResolvedValue(USER);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /api/connections/:provider/authorize", () => {
  it("redirects to Etsy with PKCE and persists a single-use state", async () => {
    await seedApp();
    const res = await authorize("?return_to=%2Fapp%2Fmissions%3Fid%3Dm1");
    expect(res.status).toBe(303);
    const location = new URL(res.headers.get("Location") ?? "");
    expect(location.origin + location.pathname).toBe(
      "https://mock.etsy.test/consent",
    );
    expect(location.searchParams.get("client_id")).toBe("key-1");
    expect(location.searchParams.get("scope")).toBe(
      "listings_r listings_w shops_r",
    );
    expect(location.searchParams.get("redirect_uri")).toBe(
      "http://localhost:3000/api/connections/etsy/callback",
    );
    expect(location.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(location.searchParams.get("code_challenge")).toMatch(
      /^[A-Za-z0-9_-]{43}$/,
    );
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");

    const rows = await query<{ return_to: string | null; provider: string }>(
      `SELECT return_to, provider FROM oauth_states WHERE user_id = $1`,
      [USER.id],
    );
    expect(rows.rows).toEqual([
      { return_to: "/app/missions?id=m1", provider: "etsy" },
    ]);
    // No secret reaches the redirect or the state row's plaintext columns.
    expect(JSON.stringify(rows.rows)).not.toContain("secret-1");
  });

  it("does not store an off-site return_to (open-redirect guard)", async () => {
    await seedApp();
    const res = await authorize(
      "?return_to=https%3A%2F%2Fevil.example%2Fsteal",
    );
    expect(res.status).toBe(303);
    const rows = await query<{ return_to: string | null }>(
      `SELECT return_to FROM oauth_states WHERE user_id = $1`,
      [USER.id],
    );
    expect(rows.rows[0].return_to).toBe("/app/connections");

    await query(`DELETE FROM oauth_states WHERE user_id = $1`, [USER.id]);
    const protocolRelative = await authorize(
      "?return_to=%2F%2Fevil.example%2Fsteal",
    );
    expect(protocolRelative.status).toBe(303);
    const after = await query<{ return_to: string | null }>(
      `SELECT return_to FROM oauth_states WHERE user_id = $1`,
      [USER.id],
    );
    expect(after.rows[0].return_to).toBe("/app/connections");
  });

  it("sends the user to setup when the app credentials are missing", async () => {
    const res = await authorize("?return_to=%2Fapp%2Fconnections");
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe(
      "http://localhost:3000/app/connections?connection=error&reason=app_credentials&provider=etsy",
    );
  });

  it("requires a session and a known provider", async () => {
    mockGetCurrentUser.mockResolvedValueOnce(null);
    expect((await authorize("")).status).toBe(401);

    const unknown = await authorize("", "github");
    expect(unknown.status).toBe(404);
    await expect(unknown.json()).resolves.toMatchObject({
      code: "CONNECTION_PROVIDER_UNKNOWN",
    });
  });

  it("ignores a stored app with unreadable ciphertext", async () => {
    await seedApp();
    const row = await getConnection(USER.id, "etsy");
    expect(row).not.toBeNull();
    expect(connectionAppSecrets(row!)).not.toBeNull();
    // Simulate a key rotation: the row has ciphertext the current key can't read.
    await query(
      `UPDATE oauth_connections SET app_key_encrypted = 'enc:v1:broken'
       WHERE user_id = $1`,
      [USER.id],
    );
    const res = await authorize("");
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toContain("reason=app_credentials");
  });
});
