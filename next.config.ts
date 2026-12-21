import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs";

const isDev = process.env.NODE_ENV === "development";
const isProd = process.env.NODE_ENV === "production";

// Content-Security-Policy:
// - scripts/styles from 'self' + 'unsafe-inline' (Next needs inline styles
//   for Tailwind/hydration; nonce-based CSP is a future improvement)
// - 'unsafe-eval' only in development (HMR/React DevTools need it)
// - connect-src 'self' + https + data (CopilotKit SSE is same-origin via
//   /api/copilotkit; https covers any future CDN fetches)
// - frame-ancestors 'none' — prevents clickjacking (nobody can iframe us)
// - Optional: when NEXT_PUBLIC_UMAMI_URL is set (build time), its origin is
//   added to script-src so the tracker script can load cross-origin.
const umamiUrl = process.env.NEXT_PUBLIC_UMAMI_URL;
const umamiOrigin = umamiUrl ? new URL(umamiUrl).origin : null;

const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}${umamiOrigin ? ` ${umamiOrigin}` : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self' data: https:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  // Legacy clickjacking defense (modern browsers use CSP frame-ancestors)
  { key: "X-Frame-Options", value: "DENY" },
  // Prevent MIME-type sniffing
  { key: "X-Content-Type-Options", value: "nosniff" },
  // Only send origin (not full URL) to cross-origin destinations
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // Deny access to device features the app doesn't use
  {
    key: "Permissions-Policy",
    value: "geolocation=(), microphone=(), camera=(), payment=(), usb=()",
  },
  // HSTS — production only. Tells browsers to always use HTTPS for this
  // domain for 1 year. Only safe to send when the app is behind a
  // TLS-terminating reverse proxy (documented in README). Never sent in
  // dev — would lock the browser out of http://localhost.
  ...(isProd
    ? [{ key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" }]
    : []),
];

const nextConfig: NextConfig = {
  // Produce a self-contained .next/standalone/ directory with a minimal
  // server.js — smaller Docker image, no need to copy all of node_modules.
  // Migration SQL files are copied separately in the Dockerfile.
  output: "standalone",
  // The separately bundled Mission worker resolves this package at runtime.
  serverExternalPackages: ["moment-timezone"],
  // Don't advertise the framework via X-Powered-By header
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: securityHeaders,
      },
    ];
  },
};

export default withSentryConfig(nextConfig, {
  // Suppresses all Sentry instrumentation when SENTRY_DSN is not set
  // (self-hosters who opt out).
  silent: true,
  // Disable Sentry's own telemetry collection.
  telemetry: false,
  // Route client-side envelopes through a same-origin proxy endpoint to
  // bypass ad blockers (uBlock/AdBlock filter-list Sentry's ingest domain).
  // With no app/sentry-tunnel/route.ts handler file, @sentry/nextjs wires
  // this in "rewrite" mode: it injects a rewrite (matching the ?o=&p=
  // query params it appends to the transport URL) that proxies envelopes
  // straight to Sentry's ingest — no route handler is created or emitted.
  // proxy.ts bypasses the cookie gate for the exact path — the two path
  // constants must stay in sync: proxy.ts SENTRY_TUNNEL_ROUTE and this
  // tunnelRoute (the SDK posts envelopes with credentials: "omit", so a
  // gated POST would 307 to /login, which 405s it — see docs/security.md).
  tunnelRoute: "/sentry-tunnel",
});
