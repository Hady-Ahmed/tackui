/**
 * Access-token broker for every connection provider.
 *
 * ONLY this module refreshes connection tokens. A toolkit always receives a
 * fresh `<provider>_access_token` dep from the run gate. The row lock
 * serializes concurrent refreshes across web and worker processes; the
 * second waiter sees the first one's fresh token.
 *
 * A refresh happens while the row lock is held: providers may rotate the
 * refresh token (Etsy does), so the read-refresh-write must be atomic. A
 * failure to persist the rotated token would strand the connection.
 *
 * Provider specifics come from the adapter: which refresh call to make, how
 * to classify a dead grant, and the copy naming the app/account.
 */

import { withTransaction } from "@/lib/db/pg";
import { decryptSecret, encryptSecret } from "@/lib/crypto/encrypt";
import { logError } from "@/lib/log/error";
import {
  connectionAppSecrets,
  getConnectionForUpdate,
  type ConnectionRow,
} from "@/lib/integrations/connections";
import { getConnectionProvider } from "@/lib/integrations/providers";

/** The connection cannot run until the user reconnects the account. */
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
    logError("[connections] failed to decrypt a stored token", err, context);
    return null;
  }
}

type BrokerResult = { token: string } | { reauth: string };

/**
 * Return a usable access token for `userId`/`provider`, refreshing it if it
 * is about to expire. Throws `ConnectionNeedsReauthError` when the grant is
 * gone and `ConnectionRefreshFailedError` when the provider is transiently
 * unreachable.
 */
export async function getConnectionAccessToken(
  userId: string,
  provider: string,
): Promise<string> {
  const adapter = getConnectionProvider(provider);
  if (!adapter) {
    throw new ConnectionNeedsReauthError(
      `The ${provider} connection is not supported.`,
    );
  }
  const { label, appLabel, accountNoun, requiredScopes } = adapter.meta;
  const requestedScopes = [...requiredScopes];

  const result = await withTransaction<BrokerResult>(async (client) => {
    const row = await getConnectionForUpdate(userId, provider, client);
    if (!row) {
      throw new ConnectionNeedsReauthError(
        `Connect your ${label} ${accountNoun} before this agent can run.`,
      );
    }
    const app = connectionAppSecrets(row);
    if (!app) {
      throw new ConnectionNeedsReauthError(
        `Add your ${label} ${appLabel} credentials before this agent can run.`,
      );
    }
    if (row.status === "needs_reauth" || row.status === "disconnected") {
      throw new ConnectionNeedsReauthError(
        `Reconnect your ${label} ${accountNoun} before this agent can run.`,
      );
    }
    if (isFresh(row, Date.now())) {
      const token = decryptOrNull(row.accessTokenEncrypted, { provider });
      if (token) return { token };
    }

    const refreshToken = decryptOrNull(row.refreshTokenEncrypted, {
      provider,
    });
    if (!refreshToken) {
      await setNeedsReauthTx(
        client,
        userId,
        provider,
        `${label} rejected the saved grant — reconnect the ${accountNoun}.`,
      );
      // Return, do not throw: the throw would roll this status write back.
      return {
        reauth: `Your ${label} connection has no refresh token — reconnect the ${accountNoun}.`,
      };
    }

    try {
      const grant = await adapter.refreshToken({
        appKey: app.appKey,
        appSecret: app.appSecret,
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
          provider,
          encryptSecret(grant.accessToken),
          encryptSecret(grant.refreshToken),
          grant.expiresAt,
          grant.scopes.length > 0 ? grant.scopes : row.scopes,
        ],
      );
      return { token: grant.accessToken };
    } catch (err) {
      // Only the provider's dead-grant signal means reconnect. A malformed
      // request (also 400) is our bug/transport shape, not a reconnect.
      if (adapter.isInvalidGrantError(err)) {
        await setNeedsReauthTx(
          client,
          userId,
          provider,
          `${label} rejected the saved grant — reconnect the ${accountNoun}.`,
        );
        return {
          reauth: `${label} rejected the saved connection — reconnect your ${accountNoun}.`,
        };
      }
      logError("[connections] token refresh failed", err, { provider });
      throw new ConnectionRefreshFailedError(
        `${label} is temporarily unreachable — the mission will retry.`,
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
  provider: string,
  message: string,
): Promise<void> {
  await client.query(
    `UPDATE oauth_connections SET
       status = 'needs_reauth',
       last_error = $3,
       updated_at = now()
     WHERE user_id = $1 AND provider = $2`,
    [userId, provider, message],
  );
}
