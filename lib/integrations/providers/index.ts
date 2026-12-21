/**
 * The connection-provider registry. This is the single list every layer
 * consults: routes validate `[provider]` against it, the store/readiness
 * layer reads its metadata, the token broker picks its adapter, and the
 * connections UI renders from the same public metadata.
 *
 * Adding a provider is one adapter module plus one entry here.
 */

import { etsyProvider } from "./etsy";
import type {
  ConnectionProviderAdapter,
  ConnectionProviderMeta,
} from "./types";

export const CONNECTION_ADAPTERS = {
  etsy: etsyProvider,
} as const;

export type ConnectionProvider = keyof typeof CONNECTION_ADAPTERS;

/** Stable ordering for the connections page and provider pickers. */
export const CONNECTION_PROVIDER_SLUGS = Object.keys(
  CONNECTION_ADAPTERS,
) as ConnectionProvider[];

export const CONNECTION_PROVIDERS: {
  [K in ConnectionProvider]: ConnectionProviderMeta;
} = {
  etsy: etsyProvider.meta,
};

export function isConnectionProvider(
  value: string,
): value is ConnectionProvider {
  return Object.hasOwn(CONNECTION_ADAPTERS, value);
}

export function getConnectionProvider(
  provider: string,
): ConnectionProviderAdapter | null {
  return isConnectionProvider(provider)
    ? CONNECTION_ADAPTERS[provider]
    : null;
}

/** Typed registry lookup for a slug already narrowed to ConnectionProvider. */
export function connectionProvider(
  provider: ConnectionProvider,
): ConnectionProviderAdapter {
  return CONNECTION_ADAPTERS[provider];
}

export function connectionProviderMeta(
  provider: ConnectionProvider,
): ConnectionProviderMeta {
  return CONNECTION_PROVIDERS[provider];
}
