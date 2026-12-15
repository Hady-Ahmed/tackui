import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import { useRealPostgres } from "@/lib/db/test-postgres";
import { encryptSecret, decryptSecret } from "@/lib/crypto/encrypt";
import { EtsyOAuthError } from "./etsy/oauth";

const refreshEtsyToken = vi.hoisted(() => vi.fn());
vi.mock("./etsy/oauth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./etsy/oauth")>();
  return { ...actual, refreshEtsyToken };
});

import {
  ConnectionNeedsReauthError,
  ConnectionRefreshFailedError,
  getConnectionAccessToken,
} from "./tokens";

const ENCRYPTION_TEST_KEY = "ef".repeat(32);
const USER_ID = "token-user";
const NOW = Date.now();

function future(ms: number): Date {
  return new Date(NOW + ms);
}

function grant(overrides: Record<string, unknown> = {}) {
  return {
    accessToken: "fresh-access",
    refreshToken: "fresh-refresh",
    expiresAt: future(60 * 60 * 1000),
    scopes: ["listings_r", "listings_w", "shops_r"],
    ...overrides,
  };
}

async function seedRow(overrides: {
  accessExpiresAt?: Date | null;
  accessToken?: string | null;
  refreshToken?: string | null;
  status?: string;
  scopes?: string[];
} = {}) {
  const accessExpiresAt =
    overrides.accessExpiresAt === undefined
      ? future(60 * 60 * 1000)
      : overrides.accessExpiresAt;
  const accessToken =
    overrides.accessToken === undefined ? "stored-access" : overrides.accessToken;
  const refreshToken =
    overrides.refreshToken === undefined ? "stored-refresh" : overrides.refreshToken;
  await query(
    `INSERT INTO oauth_connections
       (id, user_id, org_id, provider, app_source, app_key_encrypted,
        app_secret_encrypted, refresh_token_encrypted, access_token_encrypted,
        access_expires_at, scopes, account_id, status)
     VALUES ($1,$2,$3,'etsy','byo',$4,$5,$6,$7,$8,$9,'shop-1',$10)
     ON CONFLICT (user_id, provider) DO UPDATE SET
       app_key_encrypted = EXCLUDED.app_key_encrypted,
       app_secret_encrypted = EXCLUDED.app_secret_encrypted,
       refresh_token_encrypted = EXCLUDED.refresh_token_encrypted,
       access_token_encrypted = EXCLUDED.access_token_encrypted,
       access_expires_at = EXCLUDED.access_expires_at,
       scopes = EXCLUDED.scopes,
       status = EXCLUDED.status`,
    [
      `conn-${USER_ID}`,
      USER_ID,
      "org-1",
      encryptSecret("key-1"),
      encryptSecret("secret-1"),
      refreshToken ? encryptSecret(refreshToken) : null,
      accessToken ? encryptSecret(accessToken) : null,
      accessExpiresAt,
      overrides.scopes ?? ["listings_r", "listings_w", "shops_r"],
      overrides.status ?? "connected",
    ],
  );
}

async function readRow() {
  const result = await query<{
    access_token_encrypted: string | null;
    refresh_token_encrypted: string | null;
    access_expires_at: Date | string | null;
    scopes: string[];
    status: string;
    last_error: string | null;
  }>(
    `SELECT access_token_encrypted, refresh_token_encrypted,
            access_expires_at, scopes, status, last_error
     FROM oauth_connections WHERE user_id = $1`,
    [USER_ID],
  );
  return result.rows[0];
}

beforeEach(async () => {
  vi.stubEnv("DB_ENCRYPTION_KEY", ENCRYPTION_TEST_KEY);
  await runMigrations();
  await query(`DELETE FROM oauth_connections WHERE user_id = $1`, [USER_ID]);
  refreshEtsyToken.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("getConnectionAccessToken", () => {
  it("returns a fresh stored token without refreshing", async () => {
    await seedRow({ accessToken: "still-fresh" });
    await expect(getConnectionAccessToken(USER_ID, "etsy")).resolves.toBe("still-fresh");
    expect(refreshEtsyToken).not.toHaveBeenCalled();
  });

  it("refreshes an expiring token and persists the rotation", async () => {
    await seedRow({
      accessExpiresAt: future(60 * 1000),
      accessToken: "old-access",
      refreshToken: "old-refresh",
    });
    refreshEtsyToken.mockResolvedValue(grant());

    await expect(getConnectionAccessToken(USER_ID, "etsy")).resolves.toBe("fresh-access");

    expect(refreshEtsyToken).toHaveBeenCalledWith({
      keystring: "key-1",
      sharedSecret: "secret-1",
      refreshToken: "old-refresh",
      requestedScopes: ["listings_r", "listings_w", "shops_r"],
    });
    const row = await readRow();
    expect(decryptSecret(row.access_token_encrypted!)).toBe("fresh-access");
    expect(decryptSecret(row.refresh_token_encrypted!)).toBe("fresh-refresh");
    expect(new Date(row.access_expires_at!).getTime()).toBeGreaterThan(
      Date.now() + 50 * 60 * 1000,
    );
    expect(row.status).toBe("connected");
    expect(row.last_error).toBeNull();
  });

  it("keeps the stored scopes when the refresh response omits them", async () => {
    await seedRow({ accessExpiresAt: future(1) });
    refreshEtsyToken.mockResolvedValue(grant({ scopes: [] }));
    await getConnectionAccessToken(USER_ID, "etsy");
    expect((await readRow()).scopes).toEqual([
      "listings_r",
      "listings_w",
      "shops_r",
    ]);
  });

  it("refuses an unregistered provider", async () => {
    await expect(
      getConnectionAccessToken(USER_ID, "shopify"),
    ).rejects.toBeInstanceOf(ConnectionNeedsReauthError);
  });

  it("refuses a missing row, a missing app, and a disconnected status", async () => {
    await expect(getConnectionAccessToken(USER_ID, "etsy")).rejects.toBeInstanceOf(
      ConnectionNeedsReauthError,
    );

    await seedRow();
    await query(
      `UPDATE oauth_connections SET app_key_encrypted = NULL WHERE user_id = $1`,
      [USER_ID],
    );
    await expect(getConnectionAccessToken(USER_ID, "etsy")).rejects.toBeInstanceOf(
      ConnectionNeedsReauthError,
    );

    await seedRow({ status: "disconnected" });
    await expect(getConnectionAccessToken(USER_ID, "etsy")).rejects.toBeInstanceOf(
      ConnectionNeedsReauthError,
    );
  });

  it("marks needs_reauth when the refresh token is gone (real Postgres)", async (ctx) => {
    // The status write and the error must commit together: pg-mem ignores
    // cross-statement ROLLBACK, so only real Postgres can prove the write
    // survives the thrown ConnectionNeedsReauthError.
    const restore = await useRealPostgres();
    if (!restore) {
      ctx.skip(); // Docker-less local environment only; CI must never skip
      return;
    }
    try {
      await query(`DELETE FROM oauth_connections WHERE user_id = $1`, [USER_ID]);
      await seedRow({ accessExpiresAt: future(1), refreshToken: null });
      await expect(getConnectionAccessToken(USER_ID, "etsy")).rejects.toBeInstanceOf(
        ConnectionNeedsReauthError,
      );
      const row = await readRow();
      expect(row.status).toBe("needs_reauth");
      expect(row.last_error).toMatch(/reconnect the shop/);
    } finally {
      restore();
    }
  });

  it("marks needs_reauth on Etsy's invalid_grant and commits it (real Postgres)", async (ctx) => {
    const restore = await useRealPostgres();
    if (!restore) {
      ctx.skip(); // Docker-less local environment only; CI must never skip
      return;
    }
    try {
      await query(`DELETE FROM oauth_connections WHERE user_id = $1`, [USER_ID]);
      await seedRow({ accessExpiresAt: future(1) });
      refreshEtsyToken.mockRejectedValue(
        new EtsyOAuthError("Etsy rejected the OAuth grant", 400, "invalid_grant"),
      );
      await expect(getConnectionAccessToken(USER_ID, "etsy")).rejects.toBeInstanceOf(
        ConnectionNeedsReauthError,
      );
      const row = await readRow();
      expect(row.status).toBe("needs_reauth");
      expect(row.last_error).toMatch(/Etsy rejected/);
      // The old token pair is untouched — the user reconnects.
      expect(decryptSecret(row.refresh_token_encrypted!)).toBe("stored-refresh");
    } finally {
      restore();
    }
  });

  it("treats a non-invalid_grant 400 as transient, not a dead grant", async () => {
    await seedRow({ accessExpiresAt: future(1) });
    refreshEtsyToken.mockRejectedValue(
      new EtsyOAuthError("Malformed token request", 400, "invalid_request"),
    );
    await expect(getConnectionAccessToken(USER_ID, "etsy")).rejects.toBeInstanceOf(
      ConnectionRefreshFailedError,
    );
    const row = await readRow();
    expect(row.status).toBe("connected");
    expect(row.last_error).toBeNull();
  });

  it("reports a transient refresh failure without changing the row", async () => {
    await seedRow({ accessExpiresAt: future(1) });
    refreshEtsyToken.mockRejectedValue(
      new EtsyOAuthError("Etsy answered 503", 503, null),
    );
    await expect(getConnectionAccessToken(USER_ID, "etsy")).rejects.toBeInstanceOf(
      ConnectionRefreshFailedError,
    );
    expect((await readRow()).status).toBe("connected");
  });

  it("retries the refresh after a transient failure", async () => {
    await seedRow({ accessExpiresAt: future(1) });
    refreshEtsyToken
      .mockRejectedValueOnce(new EtsyOAuthError("down", 502, null))
      .mockResolvedValueOnce(grant());
    await expect(getConnectionAccessToken(USER_ID, "etsy")).rejects.toBeInstanceOf(
      ConnectionRefreshFailedError,
    );
    await expect(getConnectionAccessToken(USER_ID, "etsy")).resolves.toBe("fresh-access");
  });

  it("serializes concurrent refreshes behind the row lock (real Postgres)", async (ctx) => {
    const restore = await useRealPostgres();
    if (!restore) {
      ctx.skip(); // Docker-less local environment only; CI must never skip
      return;
    }
    try {
      await query(`DELETE FROM oauth_connections WHERE user_id = $1`, [USER_ID]);
      await seedRow({ accessExpiresAt: future(1) });
      refreshEtsyToken.mockResolvedValue(grant());

      const [first, second] = await Promise.all([
        getConnectionAccessToken(USER_ID, "etsy"),
        getConnectionAccessToken(USER_ID, "etsy"),
      ]);
      expect(first).toBe("fresh-access");
      expect(second).toBe("fresh-access");
      // The second transaction blocks at SELECT ... FOR UPDATE until the
      // first commits the rotated token, then observes it as fresh — so
      // exactly ONE refresh call reaches Etsy.
      expect(refreshEtsyToken).toHaveBeenCalledTimes(1);
      expect((await readRow()).status).toBe("connected");
    } finally {
      restore();
    }
  });
});
