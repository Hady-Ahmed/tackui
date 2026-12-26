const DEFAULT_DESTINATION = "/app";
const RELATIVE_ORIGIN = "https://tackui.invalid";

/** Keep redirect targets relative, including when a browser normalizes slashes. */
export function safeAuthRedirect(value: string | null): string {
  if (value?.startsWith("/") && !/[\t\r\n]/.test(value) && !value.startsWith("//") && !value.startsWith("/\\")) {
    try {
      if (new URL(value, RELATIVE_ORIGIN).origin === RELATIVE_ORIGIN) return value;
    } catch {
      // Malformed URL. Fall back to chat.
    }
  }
  return DEFAULT_DESTINATION;
}

export function authRedirectHref(path: "/login" | "/signup" | "/verify-email", destination: string | null): string {
  const redirect = safeAuthRedirect(destination);
  return redirect === DEFAULT_DESTINATION ? path : path + "?" + new URLSearchParams({ redirect });
}

/** Keep verification on our status page and retain its validated onward link. */
export function normalizeVerificationCallback(callback: string | null): string {
  const path = new URL(safeAuthRedirect(callback), RELATIVE_ORIGIN);
  return authRedirectHref("/verify-email", path.pathname === "/verify-email" ? path.searchParams.get("redirect") : null);
}
