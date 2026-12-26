/**
 * The provider contract behind the connection layer.
 *
 * A connection provider is a third-party account a builder agent acts
 * through. The platform owns storage, readiness, OAuth state, and the token
 * broker; a provider adapter owns everything that differs: the authorize
 * URL, the code exchange, the refresh call, how the connected account is
 * resolved, and the credential keys the toolkit expects at run time.
 *
 * Etsy is the first adapter (lib/integrations/providers/etsy.ts). Adding a
 * provider means adding one adapter and registering it in ./index.ts — no
 * route, store, broker, or UI branch should need an edit.
 */

import type { z } from "zod";
import type { RunContextItem } from "@/lib/auth/request-context";

/** The toolkit-visible credentials the run gate injects for this provider. */
export interface ConnectionDeps {
  contextItems: RunContextItem[];
  reservedDepKeys: string[];
}

/**
 * One field in the provider's BYO-app form. `key` is the wire key the form
 * submits; the adapter maps it onto the store's generic app key/secret pair.
 * Providers may use different vocabulary (keystring/shared secret, client
 * id/client secret) without changing the store.
 */
export interface ProviderAppField {
  key: string;
  label: string;
  kind: "text" | "secret";
  /** Placeholder before an app is saved. */
  placeholder: string;
  /** Placeholder once an app is configured (a blank submit preserves it). */
  replacePlaceholder: string;
}

/** One ordered setup instruction on the connections card. */
export interface ProviderInstruction {
  before: string;
  link?: { label: string; href: string };
  after?: string;
  /** Render the callback URL + copy control inside this step. */
  showCallback?: boolean;
}

/** Copy the provider-aware connections UI renders. */
export interface ProviderUi {
  description: string;
  instructions: readonly ProviderInstruction[];
  /** The provider only accepts HTTPS for its authorization callback. */
  callbackRequiresHttps?: boolean;
  /** The BYO app form. Non-empty: the store's readiness gate requires an
   *  app key/secret pair, so every registered provider must collect one. */
  fields: readonly [ProviderAppField, ...ProviderAppField[]];
  connectCopy: string;
  connectLabel: string;
  /** Shown when the app credentials are still missing. */
  appRequiredHint: string;
  /** Display name when the connected account has none. */
  accountFallbackName: string;
  replaceTitle: string;
  replaceMessage: string;
  disconnectTitle: string;
  disconnectMessage: string;
}

/** Public, non-secret provider metadata (safe to serialize to the client). */
export interface ConnectionProviderMeta {
  label: string;
  requiredScopes: readonly string[];
  authorizePath: string;
  /** What the user registers with the provider, e.g. "Seller App". */
  appLabel: string;
  /** The connected account noun, e.g. "shop". */
  accountNoun: string;
  /** Human summary of the app form fields, e.g. "keystring and shared secret". */
  appFieldsSummary: string;
  ui: ProviderUi;
}

export interface ProviderAppCredentials {
  appKey: string;
  appSecret: string;
}

export interface ProviderGrant {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  scopes: string[];
}

export interface ProviderAccount {
  /** Stable provider-side account id (Etsy: shop id). */
  accountId: string;
  accountName: string | null;
  /** Non-secret extras the UI may display (Etsy: currency). */
  metadata?: Record<string, string>;
}

export interface ProviderAuthorizeInput {
  appKey: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scopes: readonly string[];
}

export interface ProviderExchangeInput extends ProviderAppCredentials {
  code: string;
  codeVerifier: string;
  redirectUri: string;
  requestedScopes: readonly string[];
}

export interface ProviderRefreshInput extends ProviderAppCredentials {
  refreshToken: string;
  requestedScopes: readonly string[];
}

export interface ProviderAccountInput extends ProviderAppCredentials {
  accessToken: string;
}

export interface ProviderRunDepsInput extends ProviderAppCredentials {
  /** Provider slug, used for the toolkit's dep-key prefix. */
  provider: string;
  accessToken: string;
  /** The adapter's fetchAccount already guaranteed this is present. */
  accountId: string;
}

export interface ParsedProviderApp {
  appKey: string;
  appSecret: string;
  appName: string | null;
}

export type ParseAppResult =
  | { success: true; data: ParsedProviderApp }
  | { success: false; error: z.ZodError };

export type ConnectionStatus =
  | "disconnected"
  | "connected"
  | "needs_reauth"
  | "error";

export type ConnectionStage = "app_credentials" | "oauth" | "scopes";

/** The public connection wire shape — no secret, no ciphertext. */
export interface PublicConnection {
  provider: string;
  appConfigured: boolean;
  appName: string | null;
  status: ConnectionStatus;
  connected: boolean;
  accountId: string | null;
  accountName: string | null;
  scopes: string[];
  requiredScopes: string[];
  accessExpiresAt: string | null;
  lastError: string | null;
}

/** One provider card: public metadata + the user's live connection. */
export interface PublicConnectionProvider {
  provider: string;
  label: string;
  appLabel: string;
  accountNoun: string;
  appFieldsSummary: string;
  authorizePath: string;
  requiredScopes: string[];
  callbackUrl: string;
  ui: ProviderUi;
  connection: PublicConnection;
}

export interface ConnectionProviderAdapter {
  /** Registry key; also the `[provider]` URL segment and DB row value. */
  readonly provider: string;
  readonly meta: ConnectionProviderMeta;
  /** Validate the provider's app form and map it to the generic pair. */
  parseAppCredentials(body: unknown): ParseAppResult;
  buildAuthorizeUrl(input: ProviderAuthorizeInput): string;
  exchangeCode(input: ProviderExchangeInput): Promise<ProviderGrant>;
  refreshToken(input: ProviderRefreshInput): Promise<ProviderGrant>;
  /** Resolve the connected account after consent / on "Check again". */
  fetchAccount(input: ProviderAccountInput): Promise<ProviderAccount>;
  /** Credential keys the provider's toolkit reads at run time. */
  buildRunDeps(input: ProviderRunDepsInput): ConnectionDeps;
  /** True when a refresh failure means the grant is dead (reconnect). */
  isInvalidGrantError(err: unknown): boolean;
  /** True for a provider-authorized/transport OAuth failure (safe copy). */
  isOAuthError(err: unknown): boolean;
}
