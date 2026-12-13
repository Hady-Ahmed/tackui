/**
 * Etsy access-token broker.
 *
 * ONLY this module refreshes Etsy tokens. The toolkit always receives a
 * fresh `etsy_access_token` dep from the run gate. The row lock serializes
 * concurrent refreshes across web and worker processes; the second waiter
 * sees the first one's fresh token.
 *
 * A refresh happens while the row lock is held: Etsy rotates the refresh
 * token, so the read-refresh-write must be atomic. A failure to persist the
 * rotated token would strand the connection.
 */

import { withTransaction } from "@/lib/db/pg";
import { decryptSecret, encryptSecret } from "@/lib/crypto/encrypt";
import { logError } from "@/lib/log/error";
import {
  CONNECTION_PROVIDERS,
  connectionAppSecrets,
  getConnectionForUpdate,
  type ConnectionRow,
} from "@/lib/integrations/connections";
import { EtsyOAuthError, refreshEtsyToken } from "./oauth";

/** The connection cannot run until the user reconnects the shop. */
export class ConnectionNeedsReauthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectionNeedsReauthError";
  }
}

/** A transient refresh failure — the caller should surface a connection
 *  blocker for this cycle; the next attempt retries the refresh. */
export class ConnectionRefreshFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectionRefreshFailedError";
  }
}

const FRESH_MARGIN_MS = 5 * 60 * 1000;

function isFresh(row: ConnectionRow, now: number): boolean {
  return Boolean(
    row.accessTokenEncrypted &&
      row.accessExpiresAt &&
      row.accessExpiresAt.getTime() - now > FRESH_MARGIN_MS,
  );
}

function decryptOrNull(
  value: string | null,
  context: Record<string, string>,
): string | null {
  if (!value) return null;
  try {
    return decryptSecret(value);
  } catch (err) {
    logError("[etsy-tokens] failed to decrypt a stored token", err, context);
    return null;
  }
}

/**
 * Return a usable Etsy access token for `userId`, refreshing it if it is
 * about to expire. Throws `ConnectionNeedsReauthError` when the grant is
 * gone and `ConnectionRefreshFailedError` when Etsy is transiently
 * unreachable.
 */
type BrokerResult = { token: string } | { reauth: string };

export async function getEtsyAccessToken(userId: string): Promise<string> {
  const requestedScopes = [...CONNECTION_PROVIDERS.etsy.requiredScopes];
  const result = await withTransaction<BrokerResult>(async (client) => {
    const row = await getConnectionForUpdate(client, userId, "etsy");
    if (!row) {
      throw new ConnectionNeedsReauthError(
        "Connect your Etsy shop before this agent can run.",
      );
    }
    const app = connectionAppSecrets(row);
    if (!app) {
      throw new ConnectionNeedsReauthError(
        "Add your Etsy Seller App credentials before this agent can run.",
      );
    }
    if (row.status === "needs_reauth" || row.status === "disconnected") {
      throw new ConnectionNeedsReauthError(
        "Reconnect your Etsy shop before this agent can run.",
      );
    }
    if (isFresh(row, Date.now())) {
      const token = decryptOrNull(row.accessTokenEncrypted, { provider: "etsy" });
      if (token) return { token };
    }

    const refreshToken = decryptOrNull(row.refreshTokenEncrypted, {
      provider: "etsy",
    });
    if (!refreshToken) {
      await setNeedsReauthTx(client, userId);
      // Return, do not throw: the throw would roll this status write back.
      return {
        reauth:
          "Your Etsy connection has no refresh token — reconnect the shop.",
      };
    }

    try {
      const grant = await refreshEtsyToken({
        keystring: app.keystring,
        sharedSecret: app.sharedSecret,
        refreshToken,
        requestedScopes,
      });
      // Persist the rotated refresh token and new expiry in the SAME
      // transaction that holds the row lock.
      await client.query(
        `UPDATE oauth_connections SET
           access_token_encrypted = $3,
           refresh_token_encrypted = $4,
           access_expires_at = $5,
           scopes = $6,
           status = 'connected',
           last_error = NULL,
           updated_at = now()
         WHERE user_id = $1 AND provider = $2`,
        [
          userId,
          "etsy",
          encryptSecret(grant.accessToken),
          encryptSecret(grant.refreshToken),
          grant.expiresAt,
          grant.scopes.length > 0 ? grant.scopes : row.scopes,
        ],
      );
      return { token: grant.accessToken };
    } catch (err) {
      // Only Etsy's `invalid_grant` means the grant is dead. A malformed
      // request (also 400) is our bug/transport shape, not a reconnect.
      if (err instanceof EtsyOAuthError && err.code === "invalid_grant") {
        await setNeedsReauthTx(client, userId);
        return {
          reauth: "Etsy rejected the saved connection — reconnect your shop.",
        };
      }
      logError("[etsy-tokens] refresh failed", err, { provider: "etsy" });
      throw new ConnectionRefreshFailedError(
        "Etsy is temporarily unreachable — the mission will retry.",
      );
    }
  });
  if ("reauth" in result) {
    throw new ConnectionNeedsReauthError(result.reauth);
  }
  return result.token;
}

async function setNeedsReauthTx(
  client: { query: (sql: string, values?: unknown[]) => Promise<unknown> },
  userId: string,
): Promise<void> {
  await client.query(
    `UPDATE oauth_connections SET
       status = 'needs_reauth',
       last_error = 'Etsy rejected the saved grant — reconnect the shop.',
       updated_at = now()
     WHERE user_id = $1 AND provider = 'etsy'`,
    [userId],
  );
}
