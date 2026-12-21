import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import { EtsyOAuthError } from "./etsy/oauth";

const refreshEtsyToken = vi.hoisted(() => vi.fn());
vi.mock("./etsy/oauth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./etsy/oauth")>();
  return { ...actual, refreshEtsyToken };
});
import {
  CONNECTION_PROVIDERS,
  connectionAppSecrets,
  connectionReadiness,
  consumeOAuthState,
  createOAuthState,
  deleteConnection,
  getConnection,
  publicConnection,
  resolveConnectionDeps,
  saveConnectionApp,
  storeConnectionTokens,
  updateConnectionAccount,
  type ConnectionProvider,
} from "./connections";

const ENCRYPTION_TEST_KEY = "ab".repeat(32);
const USER_ID = "conn-user";
const OTHER_USER_ID = "conn-other";
const NOW = new Date();

function expiry(ms: number): Date {
  return new Date(Date.now() + ms);
}

async function seedApp(
  userId = USER_ID,
  provider: ConnectionProvider = "etsy",
) {
  return saveConnectionApp({
    userId,
    orgId: "org-1",
    provider,
    appName: "My app",
    appKey: "key-123",
    appSecret: "secret-456",
  });
}

async function seedGrant(userId = USER_ID) {
  await updateConnectionAccount(userId, "etsy", "shop-9", "Shop Nine");
  return storeConnectionTokens({
    userId,
    provider: "etsy",
    accessToken: "access-9",
    refreshToken: "refresh-9",
    accessExpiresAt: expiry(60 * 60 * 1000),
    scopes: ["listings_r", "listings_w", "shops_r"],
    accountId: "shop-9",
    accountName: "Shop Nine",
  });
}

beforeEach(async () => {
  vi.stubEnv("DB_ENCRYPTION_KEY", ENCRYPTION_TEST_KEY);
  await runMigrations();
  await query(`DELETE FROM oauth_connections WHERE user_id = ANY($1)`, [
    [USER_ID, OTHER_USER_ID],
  ]);
  await query(`DELETE FROM oauth_states WHERE user_id = ANY($1)`, [
    [USER_ID, OTHER_USER_ID],
  ]);
  refreshEtsyToken.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("saveConnectionApp", () => {
  it("stores the app pair encrypted and never returns plaintext", async () => {
    const row = await seedApp();
    expect(row.appKeyEncrypted).not.toBe("key-123");
    expect(row.appSecretEncrypted).not.toBe("secret-456");
    expect(row.appSource).toBe("byo");
    expect(row.status).toBe("disconnected");
    expect(connectionAppSecrets(row)).toEqual({
      appKey: "key-123",
      appSecret: "secret-456",
    });

    const pub = publicConnection(row);
    expect(pub).toMatchObject({
      provider: "etsy",
      appConfigured: true,
      appName: "My app",
      connected: false,
      status: "disconnected",
      requiredScopes: [...CONNECTION_PROVIDERS.etsy.requiredScopes],
    });
    expect(JSON.stringify(pub)).not.toContain("key-123");
    expect(JSON.stringify(pub)).not.toContain("secret-456");
  });

  it("rotates an existing app and clears the old grant", async () => {
    await seedApp();
    await seedGrant();
    expect((await getConnection(USER_ID, "etsy"))?.status).toBe("connected");

    const rotated = await saveConnectionApp({
      userId: USER_ID,
      orgId: "org-1",
      provider: "etsy",
      appName: null,
      appKey: "key-new",
      appSecret: "secret-new",
    });
    expect(rotated.status).toBe("disconnected");
    expect(rotated.refreshTokenEncrypted).toBeNull();
    expect(rotated.accessTokenEncrypted).toBeNull();
    expect(rotated.accountId).toBeNull();
    expect(rotated.scopes).toEqual([]);
    expect(rotated.appName).toBe("My app");
    expect(connectionAppSecrets(rotated)?.appKey).toBe("key-new");
  });

  it("is per user — another user's connection is untouched", async () => {
    await seedApp();
    await seedApp(OTHER_USER_ID);
    await saveConnectionApp({
      userId: OTHER_USER_ID,
      orgId: "org-2",
      provider: "etsy",
      appName: null,
      appKey: "other-key",
      appSecret: "other-secret",
    });
    const row = await getConnection(USER_ID, "etsy");
    expect(row).not.toBeNull();
    expect(connectionAppSecrets(row!)).toMatchObject({ appKey: "key-123" });
  });

  it("rejects an invalid provider slug", async () => {
    await expect(
      saveConnectionApp({
        userId: USER_ID,
        orgId: "org-1",
        provider: "bad provider" as ConnectionProvider,
        appName: null,
        appKey: "k",
        appSecret: "s",
      }),
    ).rejects.toThrow(/slug/i);
  });
});

describe("connectionReadiness", () => {
  it("demands app credentials first", async () => {
    expect(connectionReadiness(null, "etsy")).toMatchObject({
      ready: false,
      stage: "app_credentials",
      hasAppCredentials: false,
      scopes: [...CONNECTION_PROVIDERS.etsy.requiredScopes],
    });
  });

  it("then demands the OAuth grant", async () => {
    const row = await seedApp();
    expect(connectionReadiness(row, "etsy")).toMatchObject({
      ready: false,
      stage: "oauth",
      hasAppCredentials: true,
    });
  });

  it("then demands every required scope", async () => {
    await seedApp();
    await updateConnectionAccount(USER_ID, "etsy", "shop-9", "Shop Nine");
    await storeConnectionTokens({
      userId: USER_ID,
      provider: "etsy",
      accessToken: "a",
      refreshToken: "r",
      accessExpiresAt: expiry(60_000),
      scopes: ["listings_r", "listings_w"],
      accountId: "shop-9",
      accountName: null,
    });
    const row = await getConnection(USER_ID, "etsy");
    expect(connectionReadiness(row, "etsy")).toMatchObject({
      ready: false,
      stage: "scopes",
      hasAppCredentials: true,
    });
  });

  it("is ready with app, grant, shop, and scopes", async () => {
    await seedApp();
    const row = await seedGrant();
    const readiness = connectionReadiness(row, "etsy");
    expect(readiness.ready).toBe(true);
    if (readiness.ready) {
      expect(readiness.row.accountId).toBe("shop-9");
      expect(readiness.scopes).toEqual([
        "listings_r",
        "listings_w",
        "shops_r",
      ]);
    }
  });
});

describe("resolveConnectionDeps", () => {
  it("reports an unsupported provider instead of throwing", async () => {
    const resolution = await resolveConnectionDeps(USER_ID, "github");
    expect(resolution).toMatchObject({
      ok: false,
      blocker: {
        kind: "connection",
        code: "CONNECTION_UNSUPPORTED",
        provider: "github",
      },
    });
  });

  it("reports each setup stage with the authorize URL", async () => {
    const missingApp = await resolveConnectionDeps(USER_ID, "etsy");
    expect(missingApp).toMatchObject({
      ok: false,
      blocker: {
        code: "CONNECTION_APP_MISSING",
        stage: "app_credentials",
        meta: {
          provider: "etsy",
          stage: "app_credentials",
          scopes: ["listings_r", "listings_w", "shops_r"],
          hasAppCredentials: false,
          authUrl: "/api/connections/etsy/authorize",
        },
      },
    });

    await seedApp();
    expect(await resolveConnectionDeps(USER_ID, "etsy")).toMatchObject({
      ok: false,
      blocker: { code: "CONNECTION_OAUTH_MISSING", stage: "oauth" },
    });

    await updateConnectionAccount(USER_ID, "etsy", "shop-9", null);
    await storeConnectionTokens({
      userId: USER_ID,
      provider: "etsy",
      accessToken: "a",
      refreshToken: "r",
      accessExpiresAt: expiry(60_000),
      scopes: ["listings_r", "listings_w"],
      accountId: "shop-9",
      accountName: null,
    });
    expect(await resolveConnectionDeps(USER_ID, "etsy")).toMatchObject({
      ok: false,
      blocker: {
        code: "CONNECTION_SCOPES_MISSING",
        stage: "scopes",
        meta: { hasAppCredentials: true },
      },
    });
  });

  it("delivers the app pair, a fresh access token, and the shop id", async () => {
    await seedApp();
    await seedGrant();
    const resolution = await resolveConnectionDeps(USER_ID, "etsy");
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.row.accountId).toBe("shop-9");
    expect(resolution.deps.contextItems).toEqual([
      { description: "etsy_keystring", value: "key-123" },
      { description: "etsy_shared_secret", value: "secret-456" },
      { description: "etsy_access_token", value: "access-9" },
      { description: "etsy_shop_id", value: "shop-9", secret: false },
    ]);
    expect(resolution.deps.reservedDepKeys).toEqual([
      "etsy_keystring",
      "etsy_shared_secret",
      "etsy_access_token",
      "etsy_shop_id",
    ]);
  });

  it("turns a failed token refresh into a retryable blocker", async () => {
    await seedApp();
    await seedGrant();
    // Presence is ready (the refresh token remains), but the broker must
    // refresh the expired access token. A transient Etsy failure must become
    // a blocker card, not a crashed run.
    await query(
      `UPDATE oauth_connections
       SET access_expires_at = now() - interval '1 hour'
       WHERE user_id = $1`,
      [USER_ID],
    );
    refreshEtsyToken.mockRejectedValue(
      new EtsyOAuthError("Etsy answered 503", 503, null),
    );

    const resolution = await resolveConnectionDeps(USER_ID, "etsy");
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(refreshEtsyToken).toHaveBeenCalledTimes(1);
    expect(resolution.blocker.code).toBe("CONNECTION_OAUTH_MISSING");
    expect(resolution.blocker.message).toMatch(/temporarily unreachable/);
  });
});

describe("deleteConnection", () => {
  it("reports what happened without leaking another user's row", async () => {
    await seedApp(OTHER_USER_ID);
    expect(await deleteConnection(USER_ID, "etsy")).toBe(false);
    expect(await getConnection(OTHER_USER_ID, "etsy")).not.toBeNull();
    expect(await deleteConnection(OTHER_USER_ID, "etsy")).toBe(true);
    expect(await getConnection(OTHER_USER_ID, "etsy")).toBeNull();
  });
});

describe("storeConnectionTokens", () => {
  it("fails when the app row disappeared", async () => {
    await expect(
      storeConnectionTokens({
        userId: "missing",
        provider: "etsy",
        accessToken: "a",
        refreshToken: "r",
        accessExpiresAt: NOW,
        scopes: [],
        accountId: "shop",
        accountName: null,
      }),
    ).rejects.toThrow(/app credentials disappeared/);
  });

  it("dedupes scopes and truncates display strings", async () => {
    await seedApp();
    const row = await storeConnectionTokens({
      userId: USER_ID,
      provider: "etsy",
      accessToken: "a",
      refreshToken: "r",
      accessExpiresAt: NOW,
      scopes: [" listings_r ", "listings_r", "shops_r", ""],
      accountId: "s".repeat(200),
      accountName: "n".repeat(400),
    });
    expect(row.scopes).toEqual(["listings_r", "shops_r"]);
    expect(row.accountId).toHaveLength(100);
    expect(row.accountName).toHaveLength(200);
  });
});

describe("OAuth state rows", () => {
  it("consumes a state exactly once", async () => {
    await createOAuthState({
      userId: USER_ID,
      provider: "etsy",
      state: "state-abc",
      codeVerifier: "verifier-abc",
      returnTo: "/app/connections",
    });
    await expect(consumeOAuthState("state-abc")).resolves.toEqual({
      userId: USER_ID,
      provider: "etsy",
      codeVerifier: "verifier-abc",
      returnTo: "/app/connections",
    });
    await expect(consumeOAuthState("state-abc")).resolves.toBeNull();
  });

  it("stores only a hash of the state", async () => {
    await createOAuthState({
      userId: USER_ID,
      provider: "etsy",
      state: "state-xyz",
      codeVerifier: "v",
      returnTo: null,
    });
    const rows = await query<{ state_hash: string }>(
      `SELECT state_hash FROM oauth_states WHERE user_id = $1`,
      [USER_ID],
    );
    expect(rows.rows[0].state_hash).not.toBe("state-xyz");
    expect(rows.rows[0].state_hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects an expired state and an over-long state", async () => {
    await createOAuthState({
      userId: USER_ID,
      provider: "etsy",
      state: "expired-state",
      codeVerifier: "v",
      returnTo: null,
    });
    await query(
      `UPDATE oauth_states SET expires_at = now() - interval '1 second'
       WHERE user_id = $1`,
      [USER_ID],
    );
    await expect(consumeOAuthState("expired-state")).resolves.toBeNull();
    await expect(consumeOAuthState("x".repeat(201))).resolves.toBeNull();
  });

  it("prunes expired states when a new authorization starts", async () => {
    await createOAuthState({
      userId: USER_ID,
      provider: "etsy",
      state: "old-state",
      codeVerifier: "v",
      returnTo: null,
    });
    await query(
      `UPDATE oauth_states SET expires_at = now() - interval '1 second'
       WHERE user_id = $1`,
      [USER_ID],
    );
    await createOAuthState({
      userId: USER_ID,
      provider: "etsy",
      state: "new-state",
      codeVerifier: "v",
      returnTo: null,
    });
    const rows = await query(`SELECT 1 FROM oauth_states WHERE user_id = $1`, [
      USER_ID,
    ]);
    expect(rows.rowCount).toBe(1);
  });
});
