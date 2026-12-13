import { NextRequest, NextResponse } from "next/server";
import { getSessionCookie } from "better-auth/cookies";
import { checkLimit } from "@/lib/ratelimit/store";
import { LIMITS } from "@/lib/ratelimit/limits";
import { getClientIp as getClientIpFromHeaders } from "@/lib/ratelimit/client-ip";

const AUTH_DISABLED = process.env.AUTH_DISABLED === "true";
const SAAS_MODE = process.env.SAAS_MODE === "true";

// Number of trusted reverse-proxy hops in front of this server. Defined
// in lib/ratelimit/client-ip.ts next to the IP-resolution logic that uses
// it (this module re-exports nothing — the const lives there so both the
// proxy and route-level IP limiters read the same value).

// Auth pages are always public. Under SaaS mode the marketing landing page
// (`/`), legal pages (`/terms`, `/privacy`), pricing, and the public agent
// catalog are also public so anonymous visitors can read the marketing
// site. Self-host mode keeps `/` gated (it IS the chat app, auth-required)
// and redirects /catalog to /app server-side.
const AUTH_ROUTES = ["/login", "/signup", "/verify-email", "/forgot-password", "/reset-password"];
const SAAS_PUBLIC_ROUTES = ["/", "/terms", "/privacy", "/pricing", "/catalog"];
const PUBLIC_ROUTES = SAAS_MODE
  ? [...AUTH_ROUTES, ...SAAS_PUBLIC_ROUTES]
  : AUTH_ROUTES;
const AUTH_API_PREFIX = "/api/auth";
const HEALTH_PREFIX = "/api/health";
// Dispatcher → app machine callbacks (mission reports/artifacts) carry no
// session cookie; they authenticate with a mission token inside the route
// itself. The cookie-gate bypass must come AFTER the `/api/*` global IP
// flood check (the health/webhook early-return is BEFORE it — copying that
// placement would silently drop the IP cap). Only routes that verify a
// mission token may live under this prefix: never widen the bypass to an
// internal route without its own token validation.
const INTERNAL_API_PREFIX = "/api/internal/";
// Artifact downloads are reached by the mission token from the Etsy toolkit
// (no session cookie) as well as by the owner's browser session. The route
// itself requires one of the two (bearer token or session) before streaming
// bytes, so the cookie gate is redundant here and would block the toolkit.
const ARTIFACT_DOWNLOAD_PREFIX = "/api/artifacts/";
// OAuth callbacks return from the provider's cross-site redirect without a
// session cookie (Etsy may drop it). The route authenticates by the
// single-use oauth_states row and consumes it before the token exchange.
// Exact suffix, not a prefix: authorize/test/app routes still need a cookie.
const OAUTH_CALLBACK_RE = /^\/api\/connections\/[^/]+\/callback$/;
function isOAuthCallback(pathname: string): boolean {
  return OAUTH_CALLBACK_RE.test(pathname);
}
// Stripe webhooks are server-to-server with no session cookie and carry
// their own signature verification (app/api/billing/webhook/route.ts).
// Bypass the cookie gate + per-IP rate limit so Stripe's retries aren't
// throttled. Auth-disabled mode already returns next() before this runs.
const WEBHOOK_PREFIX = "/api/billing/webhook";
// The Sentry tunnel (tunnelRoute in next.config.ts) receives the browser
// SDK's envelope POSTs, which the SDK sends with `credentials: "omit"` —
// deliberately cookie-less, so the envelope proxy never forwards session
// data to Sentry. The cookie gate would 307 those POSTs to /login, which
// 405s them and silently kills all browser-side telemetry. Bypassed by
// exact path, not a prefix — the tunnel is a single endpoint, and a prefix
// match would also open /sentry-tunnelXYZ lookalikes.
const SENTRY_TUNNEL_ROUTE = "/sentry-tunnel";

// The proxy always runs on Node.js in Next.js 16 (it was the default for
// middleware too, but now it's the only option). The in-memory rate-limit
// store relies on this — a shared Map persists across requests in the same
// process. For edge deployment (not supported by the proxy), replace the
// store with a Redis backend.

/**
 * Extract the client IP from the request — the resolution order and the
 * spoofing notes live in lib/ratelimit/client-ip.ts (shared with the
 * route-level IP limiters, e.g. the deep health probe).
 */
function getClientIp(request: NextRequest): string {
  return getClientIpFromHeaders((name) => request.headers.get(name));
}

/**
 * The per-IP global flood bucket — `globalIp:${ip}`, the 300/min
 * GLOBAL_IP_RATE_MAX-overridable preset — shared by /api/* routes and the
 * /sentry-tunnel POST relay. One conservative budget per IP across all
 * anonymous/relay traffic: an attacker burning tunnel quota also burns
 * its API quota, and legit telemetry (batched SDK envelopes) is nowhere
 * near the cap. Returns the 429 response when the bucket is exhausted,
 * null when the request may proceed — one helper so both call sites
 * share the key string and the exact 429 response shape.
 */
function globalIpFloodCheck(request: NextRequest): NextResponse | null {
  const result = checkLimit(
    `globalIp:${getClientIp(request)}`,
    LIMITS.globalIp.max,
    LIMITS.globalIp.windowMs,
  );
  if (result.allowed) return null;
  const retryAfter = Math.ceil((result.resetAt - Date.now()) / 1000);
  return NextResponse.json(
    { error: "Too many requests. Try again later." },
    {
      status: 429,
      headers: {
        "X-RateLimit-Limit": String(LIMITS.globalIp.max),
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset": String(Math.floor(result.resetAt / 1000)),
        "Retry-After": String(Math.max(1, retryAfter)),
      },
    },
  );
}

export async function proxy(request: NextRequest) {
  if (AUTH_DISABLED) return NextResponse.next();

  const { pathname } = request.nextUrl;

  // /api/health is always unlimited (orchestrator probes have no session).
  // /api/billing/webhook is verified by Stripe signature, not a session.
  if (
    pathname.startsWith(HEALTH_PREFIX) ||
    pathname.startsWith(WEBHOOK_PREFIX)
  ) {
    return NextResponse.next();
  }

  // /sentry-tunnel stays auth-free (see SENTRY_TUNNEL_ROUTE above): the
  // cookie-gate bypass stands, and a POST that survives the flood check
  // still reaches the rewrite with no session — bypass and cap compose
  // because the count fires after the pass-through decision. The cap
  // applies to the POST relay only: the envelope POST is a server-side
  // forward of arbitrary caller-supplied bytes, so it is counted against
  // the SAME per-IP global flood bucket as /api/* (shared `globalIp:${ip}`
  // key — see globalIpFloodCheck). Non-POST methods are uncounted: a GET
  // to the pinned rewrite is a harmless no-op (Sentry 405s it).
  if (pathname === SENTRY_TUNNEL_ROUTE) {
    if (request.method !== "POST") return NextResponse.next();
    const blocked = globalIpFloodCheck(request);
    if (blocked) return blocked;
    return NextResponse.next();
  }

  // Per-IP global flood protection on all /api/* routes (except the
  // bypassed health + billing webhook routes, and /api/auth which has its
  // own Better Auth rate limiter configured in lib/auth/auth.ts). POST
  // /sentry-tunnel shares this same bucket — see the tunnel block above.
  if (pathname.startsWith("/api/") && !pathname.startsWith(AUTH_API_PREFIX)) {
    const blocked = globalIpFloodCheck(request);
    if (blocked) return blocked;
  }

  // Token-authenticated internal callbacks (missions) and artifact
  // downloads: each route verifies its own bearer token, so the cookie gate
  // does not apply. Placed after the flood check on purpose — these remain
  // under the per-IP cap.
  if (
    pathname.startsWith(INTERNAL_API_PREFIX) ||
    pathname.startsWith(ARTIFACT_DOWNLOAD_PREFIX) ||
    isOAuthCallback(pathname)
  ) {
    return NextResponse.next();
  }

  if (
    pathname.startsWith(AUTH_API_PREFIX) ||
    PUBLIC_ROUTES.includes(pathname)
  ) {
    return NextResponse.next();
  }

  const sessionCookie = getSessionCookie(request);
  if (!sessionCookie) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("redirect", pathname);
    return NextResponse.redirect(loginUrl);
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
