/**
 * Shared OAuth redirect and PKCE helpers. The callback URI must match the
 * one registered in the provider's developer portal byte-for-byte, so it is
 * built from one configured origin (BETTER_AUTH_URL) rather than the
 * request's Host header.
 */

import { createHash, randomBytes } from "node:crypto";

/** A 43–128 char base64url verifier (RFC 7636 §4.1). */
export function createCodeVerifier(): string {
  return randomBytes(64).toString("base64url");
}

export function codeChallengeFor(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

/** A high-entropy CSRF state token; only its hash is stored. */
export function createStateToken(): string {
  return randomBytes(32).toString("base64url");
}

/** The public origin the app is reachable at, with no trailing slash. */
export function appBaseUrl(requestOrigin: string): string {
  return (process.env.BETTER_AUTH_URL || requestOrigin).replace(/\/+$/, "");
}

export function connectionRedirectUri(baseUrl: string, provider: string): string {
  return `${baseUrl}/api/connections/${provider}/callback`;
}

/**
 * Accept only a relative path or a same-origin absolute URL; anything else
 * is an open redirect. The returned value is always a path the app can use
 * in `NextResponse.redirect`.
 */
export function safeReturnTo(
  value: string | null,
  origin: string,
  fallback = "/app/connections",
): string {
  if (!value) return fallback;
  if (value.startsWith("/") && !value.startsWith("//") && !value.startsWith("/\\")) {
    return value;
  }
  try {
    const url = new URL(value);
    const base = new URL(origin);
    if (url.origin !== base.origin) return fallback;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return fallback;
  }
}

/** Append a query param to a validated relative path. */
export function withQuery(
  path: string,
  params: Record<string, string>,
): string {
  const url = new URL(path, "http://local.invalid");
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  return `${url.pathname}${url.search}${url.hash}`;
}
