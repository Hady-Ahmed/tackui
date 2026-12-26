/**
 * Per-user OAuth connection store (migration 0024, generalized in 0026).
 *
 * One row per `(user_id, provider)`. Connections are personal — the lookup
 * is by user, never org — and the `org_id` column records where the
 * connection was created for audit/display only.
 *
 * The store is provider-agnostic: the columns hold the provider's app key
 * and secret pair plus the connected account id/name. Provider-specific
 * OAuth, account lookup, run-time dep keys, and UI copy live in
 * `lib/integrations/providers/<provider>.ts`.
 *
 * App credentials and tokens are encrypted at rest. Every response shape in
 * this module is write-only for secrets: it carries presence booleans and
 * display fields, never the app key/secret or tokens in plaintext.
 */

import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { query, type PgQueryable } from "@/lib/db/pg";
import { decryptSecret, encryptSecret } from "@/lib/crypto/encrypt";
import { logError } from "@/lib/log/error";
import type { RunGateBlocker } from "@/lib/agents/run-gate";
import type {
  ConnectionDeps,
  ConnectionStage,
  ConnectionStatus,
  PublicConnection,
  PublicConnectionProvider,
} from "./providers/types";
import {
  CONNECTION_PROVIDERS,
  connectionProviderMeta,
  type ConnectionProvider,
  getConnectionProvider,
  isConnectionProvider,
} from "./providers";

export { CONNECTION_PROVIDERS, isConnectionProvider, connectionProviderMeta };
export type { ConnectionProvider };
export type {
  ConnectionDeps,
  ConnectionStage,
  ConnectionStatus,
  PublicConnection,
  PublicConnectionProvider,
};

export interface ConnectionRow {
  id: string;
  userId: string;
  orgId: string;
  provider: string;
  appSource: "byo" | "platform";
  appName: string | null;
  appKeyEncrypted: string | null;
  appSecretEncrypted: string | null;
  refreshTokenEncrypted: string | null;
  accessTokenEncrypted: string | null;
  accessExpiresAt: Date | null;
  scopes: string[];
  accountId: string | null;
  accountName: string | null;
  status: ConnectionStatus;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface ConnectionDbRow {
  id: string;
  user_id: string;
  org_id: string;
  provider: string;
  app_source: string;
  app_name: string | null;
  app_key_encrypted: string | null;
  app_secret_encrypted: string | null;
  refresh_token_encrypted: string | null;
  access_token_encrypted: string | null;
  access_expires_at: Date | string | null;
  scopes: string[] | null;
  account_id: string | null;
  account_name: string | null;
  status: string;
  last_error: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const COLUMNS = `id, user_id, org_id, provider, app_source, app_name,
  app_key_encrypted, app_secret_encrypted, refresh_token_encrypted,
  access_token_encrypted, access_expires_at, scopes, account_id, account_name,
  status, last_error, created_at, updated_at`;

const providerSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^\w[\w-]*$/, "Provider must be a slug");

const secretSchema = z.string().min(1).max(1024);

function rowToConnection(row: ConnectionDbRow): ConnectionRow {
  return {
    id: row.id,
    userId: row.user_id,
    orgId: row.org_id,
    provider: row.provider,
    appSource: row.app_source === "platform" ? "platform" : "byo",
    appName: row.app_name,
    appKeyEncrypted: row.app_key_encrypted,
    appSecretEncrypted: row.app_secret_encrypted,
    refreshTokenEncrypted: row.refresh_token_encrypted,
    accessTokenEncrypted: row.access_token_encrypted,
    accessExpiresAt: row.access_expires_at
      ? new Date(row.access_expires_at)
      : null,
    scopes: row.scopes ?? [],
    accountId: row.account_id,
    accountName: row.account_name,
    status: row.status as ConnectionStatus,
    lastError: row.last_error,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

export function publicConnection(
  row: ConnectionRow | null,
): PublicConnection | null {
  if (!row) return null;
  const meta = isConnectionProvider(row.provider)
    ? CONNECTION_PROVIDERS[row.provider]
    : null;
  const appConfigured = Boolean(
    row.appKeyEncrypted && row.appSecretEncrypted,
  );
  return {
    provider: row.provider,
    appConfigured,
    appName: row.appName,
    status: row.status,
    connected:
      row.status === "connected" && Boolean(row.refreshTokenEncrypted),
    accountId: row.accountId,
    accountName: row.accountName,
    scopes: [...row.scopes],
    requiredScopes: meta ? [...meta.requiredScopes] : [],
    accessExpiresAt: row.accessExpiresAt?.toISOString() ?? null,
    lastError: row.lastError,
  };
}

export function publicConnectionProvider(
  provider: ConnectionProvider,
  row: ConnectionRow | null,
  callbackUrl: string,
): PublicConnectionProvider {
  const meta = CONNECTION_PROVIDERS[provider];
  return {
    provider,
    label: meta.label,
    appLabel: meta.appLabel,
    accountNoun: meta.accountNoun,
    appFieldsSummary: meta.appFieldsSummary,
    authorizePath: meta.authorizePath,
    requiredScopes: [...meta.requiredScopes],
    callbackUrl,
    ui: meta.ui,
    connection: publicConnection(row) ?? {
      provider,
      appConfigured: false,
      appName: null,
      status: "disconnected",
      connected: false,
      accountId: null,
      accountName: null,
      scopes: [],
      requiredScopes: [...meta.requiredScopes],
      accessExpiresAt: null,
      lastError: null,
    },
  };
}

export async function getConnection(
  userId: string,
  provider: string,
  tx?: PgQueryable,
): Promise<ConnectionRow | null> {
  const normalized = providerSchema.parse(provider);
  const sql = `SELECT ${COLUMNS} FROM oauth_connections
    WHERE user_id = $1 AND provider = $2`;
  const result = tx
    ? await tx.query<ConnectionDbRow>(sql, [userId, normalized])
    : await query<ConnectionDbRow>(sql, [userId, normalized]);
  return result.rows[0] ? rowToConnection(result.rows[0]) : null;
}

/** Row lock for the token broker — serializes concurrent refreshes. */
export async function getConnectionForUpdate(
  userId: string,
  provider: string,
  tx: PgQueryable,
): Promise<ConnectionRow | null> {
  const normalized = providerSchema.parse(provider);
  const result = await tx.query<ConnectionDbRow>(
    `SELECT ${COLUMNS} FROM oauth_connections
     WHERE user_id = $1 AND provider = $2 FOR UPDATE`,
    [userId, normalized],
  );
  return result.rows[0] ? rowToConnection(result.rows[0]) : null;
}

export interface SaveConnectionAppInput {
  userId: string;
  orgId: string;
  provider: ConnectionProvider;
  appName: string | null;
  appKey: string;
  appSecret: string;
}

/**
 * Save (or rotate) the BYO app credentials. Saving a new app invalidates the
 * old OAuth grant — the refresh token belongs to the old app — so tokens,
 * account, and scopes are cleared and the status returns to `disconnected`.
 */
export async function saveConnectionApp(
  input: SaveConnectionAppInput,
): Promise<ConnectionRow> {
  const provider = providerSchema.parse(input.provider);
  const appKey = secretSchema.parse(input.appKey.trim());
  const appSecret = secretSchema.parse(input.appSecret.trim());
  const appName = input.appName?.trim().slice(0, 120) || null;
  // The app form is key/secret only, so a rotation normally omits the
  // display name. Keep the stored one instead of erasing an API-set value.
  const result = await query<ConnectionDbRow>(
    `INSERT INTO oauth_connections
       (id, user_id, org_id, provider, app_source, app_name,
        app_key_encrypted, app_secret_encrypted, status)
     VALUES ($1,$2,$3,$4,'byo',$5,$6,$7,'disconnected')
     ON CONFLICT (user_id, provider) DO UPDATE SET
       org_id = EXCLUDED.org_id,
       app_source = 'byo',
       app_name = COALESCE(EXCLUDED.app_name, oauth_connections.app_name),
       app_key_encrypted = EXCLUDED.app_key_encrypted,
       app_secret_encrypted = EXCLUDED.app_secret_encrypted,
       refresh_token_encrypted = NULL,
       access_token_encrypted = NULL,
       access_expires_at = NULL,
       scopes = '{}',
       account_id = NULL,
       account_name = NULL,
       status = 'disconnected',
       last_error = NULL,
       updated_at = now()
     RETURNING ${COLUMNS}`,
    [
      randomUUID(),
      input.userId,
      input.orgId,
      provider,
      appName,
      encryptSecret(appKey),
      encryptSecret(appSecret),
    ],
  );
  return rowToConnection(result.rows[0]);
}

export async function deleteConnection(
  userId: string,
  provider: string,
): Promise<boolean> {
  const normalized = providerSchema.parse(provider);
  const result = await query(
    `DELETE FROM oauth_connections WHERE user_id = $1 AND provider = $2`,
    [userId, normalized],
  );
  return result.rowCount !== null && result.rowCount > 0;
}

export interface StoreConnectionTokensInput {
  userId: string;
  provider: ConnectionProvider;
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: Date;
  scopes: string[];
  accountId: string;
  accountName: string | null;
}

/** Persist a completed OAuth grant. The app row must already exist. */
export async function storeConnectionTokens(
  input: StoreConnectionTokensInput,
): Promise<ConnectionRow> {
  const provider = providerSchema.parse(input.provider);
  const scopes = [
    ...new Set(input.scopes.map((scope) => scope.trim()).filter(Boolean)),
  ].slice(0, 50);
  const result = await query<ConnectionDbRow>(
    `UPDATE oauth_connections SET
       access_token_encrypted = $3,
       refresh_token_encrypted = $4,
       access_expires_at = $5,
       scopes = $6,
       account_id = $7,
       account_name = $8,
       status = 'connected',
       last_error = NULL,
       updated_at = now()
     WHERE user_id = $1 AND provider = $2
     RETURNING ${COLUMNS}`,
    [
      input.userId,
      provider,
      encryptSecret(input.accessToken),
      encryptSecret(input.refreshToken),
      input.accessExpiresAt,
      scopes,
      input.accountId.slice(0, 100),
      input.accountName?.slice(0, 200) ?? null,
    ],
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error("The connection's app credentials disappeared during OAuth");
  }
  return rowToConnection(row);
}

export async function updateConnectionAccount(
  userId: string,
  provider: ConnectionProvider,
  accountId: string,
  accountName: string | null,
): Promise<ConnectionRow | null> {
  const result = await query<ConnectionDbRow>(
    `UPDATE oauth_connections SET
       account_id = $3, account_name = $4, updated_at = now()
     WHERE user_id = $1 AND provider = $2
     RETURNING ${COLUMNS}`,
    [
      userId,
      provider,
      accountId.slice(0, 100),
      accountName?.slice(0, 200) ?? null,
    ],
  );
  return result.rows[0] ? rowToConnection(result.rows[0]) : null;
}

export interface ConnectionAppSecrets {
  appKey: string;
  appSecret: string;
}

/** Decrypt the app pair for a request. Callers never echo these values. */
export function connectionAppSecrets(
  row: ConnectionRow,
): ConnectionAppSecrets | null {
  if (!row.appKeyEncrypted || !row.appSecretEncrypted) return null;
  try {
    return {
      appKey: decryptSecret(row.appKeyEncrypted),
      appSecret: decryptSecret(row.appSecretEncrypted),
    };
  } catch (err) {
    logError(
      "[connections] failed to decrypt app credentials — treating as absent",
      err,
      { provider: row.provider },
    );
    return null;
  }
}

export type ConnectionReadiness =
  | { ready: true; row: ConnectionRow; scopes: string[] }
  | {
      ready: false;
      stage: ConnectionStage;
      scopes: string[];
      hasAppCredentials: boolean;
    };

/**
 * Readiness gate shared by the run gate, the blocker resolve, and the OAuth
 * callback. Ordered: app credentials first, then the OAuth grant, then scopes.
 */
export function connectionReadiness(
  row: ConnectionRow | null,
  provider: ConnectionProvider,
): ConnectionReadiness {
  const required = [...CONNECTION_PROVIDERS[provider].requiredScopes];
  const hasAppCredentials = Boolean(
    row?.appKeyEncrypted && row?.appSecretEncrypted,
  );
  if (!row || !hasAppCredentials) {
    return {
      ready: false,
      stage: "app_credentials",
      scopes: required,
      hasAppCredentials: false,
    };
  }
  if (
    row.status !== "connected" ||
    !row.refreshTokenEncrypted ||
    !row.accessTokenEncrypted ||
    !row.accountId
  ) {
    return {
      ready: false,
      stage: "oauth",
      scopes: required,
      hasAppCredentials: true,
    };
  }
  if (required.some((scope) => !row.scopes.includes(scope))) {
    return {
      ready: false,
      stage: "scopes",
      scopes: required,
      hasAppCredentials: true,
    };
  }
  return { ready: true, row, scopes: required };
}

export type ConnectionResolution =
  | { ok: true; deps: ConnectionDeps; row: ConnectionRow }
  | { ok: false; blocker: RunGateBlocker };

function connectionBlocker(
  provider: ConnectionProvider,
  stage: ConnectionStage,
  scopes: string[],
  hasAppCredentials: boolean,
  message: string,
): RunGateBlocker {
  const meta = connectionProviderMeta(provider);
  return {
    kind: "connection",
    code:
      stage === "app_credentials"
        ? "CONNECTION_APP_MISSING"
        : stage === "scopes"
          ? "CONNECTION_SCOPES_MISSING"
          : "CONNECTION_OAUTH_MISSING",
    message,
    provider,
    stage,
    meta: {
      provider,
      stage,
      scopes,
      hasAppCredentials,
      authUrl: meta.authorizePath,
    },
  };
}

/**
 * Resolve a connection-backed toolkit's run dependencies. Returns a
 * structured `needs_connection` blocker instead of throwing when the user
 * still has setup to do (the run gate aggregates it with everything else).
 *
 * Interactive runs and mission cycles share this path — the worker calls
 * `checkBuilderRunGate`, so a refresh failure becomes a blocker card rather
 * than a failed cycle.
 */
export async function resolveConnectionDeps(
  userId: string,
  provider: string,
  checkOnly = false,
): Promise<ConnectionResolution> {
  const adapter = getConnectionProvider(provider);
  if (!adapter || !isConnectionProvider(provider)) {
    return {
      ok: false,
      blocker: {
        kind: "connection",
        code: "CONNECTION_UNSUPPORTED",
        message: `This agent needs a ${provider} connection, but the platform doesn't support that provider yet.`,
        provider,
        stage: "oauth",
        meta: {
          provider,
          stage: "oauth",
          scopes: [],
          hasAppCredentials: false,
        },
      },
    };
  }
  const meta = adapter.meta;
  const row = await getConnection(userId, provider);
  const readiness = connectionReadiness(row, provider);
  const label = meta.label;
  const accountNoun = meta.accountNoun;
  if (!readiness.ready) {
    const message =
      readiness.stage === "app_credentials"
        ? `This agent uses the ${label} toolkit — add your own ${label} ${meta.appLabel} ${meta.appFieldsSummary} to connect your ${accountNoun}.`
        : readiness.stage === "scopes"
          ? `This agent's ${label} connection is missing permissions — reconnect your ${accountNoun} and approve ${readiness.scopes.join(", ")}.`
          : `This agent uses the ${label} toolkit — connect your ${label} ${accountNoun} to run it.`;
    return {
      ok: false,
      blocker: connectionBlocker(
        provider,
        readiness.stage,
        readiness.scopes,
        readiness.hasAppCredentials,
        message,
      ),
    };
  }

  const app = connectionAppSecrets(readiness.row);
  if (!app) {
    return {
      ok: false,
      blocker: connectionBlocker(
        provider,
        "app_credentials",
        readiness.scopes,
        false,
        `This agent uses the ${label} toolkit — re-enter your ${label} ${meta.appLabel} credentials to run it.`,
      ),
    };
  }

  // A setup-status read must not rotate a token or make provider requests.
  if (checkOnly) return { ok: true, deps: { contextItems: [], reservedDepKeys: [] }, row: readiness.row };

  try {
    // Lazy import avoids a runtime cycle: the token broker imports this
    // module's row helpers, and this module is imported by the run gate.
    const { getConnectionAccessToken } = await import(
      "@/lib/integrations/tokens"
    );
    const accessToken = await getConnectionAccessToken(userId, provider);
    const accountId = readiness.row.accountId;
    if (!accountId) {
      return {
        ok: false,
        blocker: connectionBlocker(
          provider,
          "oauth",
          readiness.scopes,
          true,
          `This agent's ${label} connection has no ${accountNoun} — reconnect the ${accountNoun}.`,
        ),
      };
    }
    return {
      ok: true,
      deps: adapter.buildRunDeps({
        provider,
        appKey: app.appKey,
        appSecret: app.appSecret,
        accessToken,
        accountId,
      }),
      row: readiness.row,
    };
  } catch (err) {
    const message =
      err instanceof Error && err.message
        ? err.message
        : `${label} is temporarily unreachable — try again shortly.`;
    return {
      ok: false,
      blocker: connectionBlocker(
        provider,
        "oauth",
        readiness.scopes,
        true,
        message,
      ),
    };
  }
}

/* ------------------------------------------------------------------ */
/* OAuth state rows                                                    */
/* ------------------------------------------------------------------ */

export interface OAuthState {
  userId: string;
  provider: string;
  codeVerifier: string;
  returnTo: string | null;
}

function hashState(state: string): string {
  return createHash("sha256").update(state).digest("hex");
}

export const OAUTH_STATE_TTL_SECONDS = 10 * 60;

export async function createOAuthState(input: {
  userId: string;
  provider: ConnectionProvider;
  state: string;
  codeVerifier: string;
  returnTo: string | null;
}): Promise<void> {
  // Opportunistic cleanup: expired state rows are useless and no other
  // process reaps them. A failure here must not block a new authorization.
  try {
    await query(`DELETE FROM oauth_states WHERE expires_at <= now()`);
  } catch (err) {
    logError("[connections] failed to prune expired OAuth states", err);
  }
  await query(
    `INSERT INTO oauth_states
       (state_hash, user_id, provider, code_verifier_encrypted, return_to, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [
      hashState(input.state),
      input.userId,
      input.provider,
      encryptSecret(input.codeVerifier),
      input.returnTo,
      new Date(Date.now() + OAUTH_STATE_TTL_SECONDS * 1000),
    ],
  );
}

/**
 * Consume a state row atomically. The DELETE is the single-use guarantee: a
 * replayed callback finds no row and is rejected before any token exchange.
 */
export async function consumeOAuthState(
  state: string,
): Promise<OAuthState | null> {
  if (!state || state.length > 200) return null;
  const result = await query<{
    user_id: string;
    provider: string;
    code_verifier_encrypted: string;
    return_to: string | null;
  }>(
    `DELETE FROM oauth_states
     WHERE state_hash = $1 AND expires_at > now()
     RETURNING user_id, provider, code_verifier_encrypted, return_to`,
    [hashState(state)],
  );
  const row = result.rows[0];
  if (!row) return null;
  try {
    return {
      userId: row.user_id,
      provider: row.provider,
      codeVerifier: decryptSecret(row.code_verifier_encrypted),
      returnTo: row.return_to,
    };
  } catch (err) {
    logError("[connections] failed to decrypt an OAuth state verifier", err, {
      provider: row.provider,
    });
    return null;
  }
}
