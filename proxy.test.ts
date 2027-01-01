import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest, NextResponse } from "next/server";

// Mock better-auth/cookies — the proxy uses getSessionCookie for the
// session check. Default: no session cookie (unauthenticated).
const mockGetSessionCookie = vi.fn().mockReturnValue(null);
vi.mock("better-auth/cookies", () => ({
  getSessionCookie: (...args: unknown[]) => mockGetSessionCookie(...args),
}));

// Use the real rate-limit store — reset between tests so limits don't
// bleed across test cases.
import { _resetForTests } from "@/lib/ratelimit/store";

function makeRequest(
  pathname: string,
  opts: {
    ip?: string;
    cookie?: string;
    method?: string;
    headers?: Record<string, string>;
  } = {},
) {
  const url = `http://localhost${pathname}`;
  const headers = new Headers(opts.headers);
  if (opts.ip) headers.set("x-forwarded-for", opts.ip);
  if (opts.cookie) headers.set("cookie", opts.cookie);
  return new NextRequest(url, { method: opts.method ?? "GET", headers });
}

async function importProxy() {
  vi.resetModules();
  const mod = await import("./proxy");
  return mod.proxy;
}

beforeEach(() => {
  _resetForTests();
  mockGetSessionCookie.mockReturnValue(null);
  vi.clearAllMocks();
});

afterEach(() => {
  _resetForTests();
});

describe("proxy — AUTH_DISABLED=true", () => {
  it("bypasses all checks when AUTH_DISABLED", async () => {
    // AUTH_DISABLED is set to "true" in vitest.setup.ts, so the default
    // import already has it. But we reset modules in importProxy, so
    // we need to ensure the env is still "true".
    const proxy = await importProxy();
    const res = await proxy(makeRequest("/api/agents"));
    expect(res.status).toBe(200);
  });
});

describe("proxy — per-IP rate limiting (AUTH_DISABLED=false)", () => {
  let proxy: (req: NextRequest) => Promise<NextResponse>;

  beforeEach(async () => {
    const orig = process.env.AUTH_DISABLED;
    process.env.AUTH_DISABLED = "false";
    proxy = await importProxy();
    process.env.AUTH_DISABLED = orig;
  });

  it("allows requests under the limit", async () => {
    const res = await proxy(makeRequest("/api/agents", { ip: "1.2.3.4" }));
    // Passes the rate limit → hits the cookie gate → 401 (no session).
    // The point is it's NOT 429.
    expect(res.status).toBe(401);
  });

  it("blocks requests over the limit with 429", async () => {
    // Exhaust the limit (300/min)
    for (let i = 0; i < 300; i++) {
      await proxy(makeRequest("/api/agents", { ip: "1.2.3.4" }));
    }
    const res = await proxy(makeRequest("/api/agents", { ip: "1.2.3.4" }));
    expect(res.status).toBe(429);
    const data = await res.json();
    expect(data.error).toContain("Too many requests");
    expect(res.headers.get("X-RateLimit-Limit")).toBe("300");
    expect(res.headers.get("Retry-After")).toBeTruthy();
  });

  it("tracks IPs independently", async () => {
    // Exhaust IP 1.2.3.4
    for (let i = 0; i < 300; i++) {
      await proxy(makeRequest("/api/agents", { ip: "1.2.3.4" }));
    }
    // Different IP should still be allowed
    const res = await proxy(makeRequest("/api/agents", { ip: "5.6.7.8" }));
    expect(res.status).not.toBe(429);
  });

  it("/api/health is exempt from rate limiting", async () => {
    // Exhaust the limit
    for (let i = 0; i < 300; i++) {
      await proxy(makeRequest("/api/agents", { ip: "1.2.3.4" }));
    }
    // /api/health should still pass
    const res = await proxy(makeRequest("/api/health", { ip: "1.2.3.4" }));
    expect(res.status).toBe(200);
  });

  it("/api/auth/* is exempt from the global IP limiter", async () => {
    // Exhaust the limit
    for (let i = 0; i < 300; i++) {
      await proxy(makeRequest("/api/agents", { ip: "1.2.3.4" }));
    }
    // /api/auth/* should not be limited by the global IP limiter
    const res = await proxy(makeRequest("/api/auth/sign-in", { ip: "1.2.3.4" }));
    expect(res.status).not.toBe(429);
  });

  it("/api/billing/webhook is exempt from rate limiting + cookie gate", async () => {
    // Exhaust the limit
    for (let i = 0; i < 300; i++) {
      await proxy(makeRequest("/api/agents", { ip: "1.2.3.4" }));
    }
    // No session cookie — must still pass (Stripe calls server-to-server)
    const res = await proxy(
      makeRequest("/api/billing/webhook", { ip: "1.2.3.4" }),
    );
    expect(res.status).toBe(200);
  });

  it("extracts IP from X-Forwarded-For as the trusted rightmost hop", async () => {
    // TRUSTED_PROXY_HOPS defaults to 1: the bucket key is the LAST entry
    // (10.0.0.2 — the IP your proxy appended), not the first.
    for (let i = 0; i < 300; i++) {
      await proxy(
        makeRequest("/api/agents", {
          ip: "1.2.3.4, 10.0.0.1, 10.0.0.2",
        }),
      );
    }
    // Same trusted entry → same bucket → limited.
    const res = await proxy(
      makeRequest("/api/agents", {
        ip: "9.9.9.9, 10.0.0.1, 10.0.0.2",
      }),
    );
    expect(res.status).toBe(429);
  });

  it("leftmost X-Forwarded-For rotation cannot evade the bucket (spoof defense)", async () => {
    // A client appendable header: the attacker prepends a fresh fake IP
    // per request while the trusted proxy keeps appending the SAME real
    // IP. Leftmost-taking would give each request a new bucket; the
    // rightmost-trusted-hop key stays fixed and the flood is capped.
    mockGetSessionCookie.mockReturnValue("session=stubbed");
    try {
      for (let i = 0; i < 300; i++) {
        const res = await proxy(
          makeRequest("/api/agents", {
            cookie: "better-auth.session=stubbed",
            ip: `10.9.9.${i % 250}, 10.9.9.${(i + 1) % 250}, 203.0.113.99`,
          }),
        );
        expect(res.status).toBe(200);
      }
      const res = await proxy(
        makeRequest("/api/agents", {
          cookie: "better-auth.session=stubbed",
          ip: "anything, 203.0.113.99",
        }),
      );
      expect(res.status).toBe(429);
    } finally {
      mockGetSessionCookie.mockReturnValue(null);
    }
  });

  it("ignores CF-Connecting-IP when Cloudflare trust is off (default outside SaaS mode)", async () => {
    // Without SAAS_MODE or TRUST_CF_CONNECTING_IP, the header is treated
    // as client-suppliable: a spoofed value must NOT open a fresh bucket.
    // Exhaust the XFF-derived bucket, then send a request carrying both a
    // spoofed CF header and the same XFF — it must land in the SAME
    // (exhausted) bucket, proving the CF header was ignored.
    for (let i = 0; i < 300; i++) {
      await proxy(makeRequest("/api/agents", { ip: "203.0.113.50" }));
    }
    const res = await proxy(
      makeRequest("/api/agents", {
        ip: "203.0.113.50",
        headers: { "cf-connecting-ip": "1.1.1.1" },
      }),
    );
    expect(res.status).toBe(429);
  });

  it("honors CF-Connecting-IP when TRUST_CF_CONNECTING_IP=true (CF-fronted self-host)", async () => {
    // importProxy() re-evaluates the module consts, so BOTH env vars must
    // be pinned for the re-import (AUTH_DISABLED=false restored by the
    // beforeEach would otherwise bypass the limiter entirely).
    const origAuth = process.env.AUTH_DISABLED;
    process.env.TRUST_CF_CONNECTING_IP = "true";
    process.env.AUTH_DISABLED = "false";
    try {
      proxy = await importProxy();
      for (let i = 0; i < 300; i++) {
        await proxy(
          makeRequest("/api/agents", {
            headers: { "cf-connecting-ip": "198.51.100.77" },
          }),
        );
      }
      const res = await proxy(
        makeRequest("/api/agents", {
          headers: { "cf-connecting-ip": "198.51.100.77" },
        }),
      );
      expect(res.status).toBe(429);
      // And the XFF path is a DIFFERENT bucket — the CF trust didn't
      // collapse the two resolution orders into one key. (The CF-side
      // requests above exhaust the limiter BEFORE the cookie gate, so
      // they don't need a session — this request must pass the gate.)
      mockGetSessionCookie.mockReturnValue("session=stubbed");
      const other = await proxy(
        makeRequest("/api/agents", {
          cookie: "better-auth.session=stubbed",
          ip: "203.0.113.200",
        }),
      );
      expect(other.status).toBe(200);
    } finally {
      delete process.env.TRUST_CF_CONNECTING_IP;
      process.env.AUTH_DISABLED = origAuth;
    }
  });

  it("non-API routes are not rate limited by the IP layer", async () => {
    // Exhaust the limit on API routes
    for (let i = 0; i < 300; i++) {
      await proxy(makeRequest("/api/agents", { ip: "1.2.3.4" }));
    }
    // A page route should not be 429'd by the IP limiter (it might
    // redirect to login, but that's the cookie gate, not rate limiting)
    const res = await proxy(makeRequest("/agents", { ip: "1.2.3.4" }));
    expect(res.status).not.toBe(429);
  });

  it("leaves artifact downloads to the route's own token/session check", async () => {
    // The Etsy toolkit has no session cookie; the route validates the
    // mission token before streaming bytes.
    const allowed = await proxy(makeRequest("/api/artifacts/a-1"));
    expect(allowed.status).toBe(200);

    // Exact prefix, not a lookalike: ordinary API routes still need a cookie.
    const gated = await proxy(makeRequest("/api/artifactsXYZ"));
    expect(gated.status).toBe(401);
  });

  it("leaves only the OAuth callback to its single-use state check", async () => {
    // The provider's cross-site redirect may drop the session cookie; the
    // callback authenticates by the oauth_states row it consumes.
    const callback = await proxy(makeRequest("/api/connections/etsy/callback"));
    expect(callback.status).toBe(200);

    // The authorize/setup routes still need a session cookie.
    const authorize = await proxy(makeRequest("/api/connections/etsy/authorize"));
    expect(authorize.status).toBe(401);

    // Exact `<provider>/callback` shape — lookalikes are not the callback.
    for (const path of [
      "/api/connections/etsy/callbackXYZ",
      "/api/connections/callback",
      "/api/connections/a/b/callback",
      "/api/connections/",
    ]) {
      expect((await proxy(makeRequest(path))).status).toBe(401);
    }
  });

  it("still caps /api/internal/* with the global IP flood limit (cookie bypass comes after the count)", async () => {
    // Internal mission callbacks bypass the cookie gate (token auth in the
    // route) but must remain under the per-IP cap. Exhaust the bucket with
    // internal POSTs themselves — if the bypass had been placed before the
    // flood check (like health/webhook), none of these would count.
    for (let i = 0; i < 300; i++) {
      const ok = await proxy(
        makeRequest("/api/internal/missions/m-1/report", {
          ip: "1.2.3.4",
          method: "POST",
        }),
      );
      expect(ok.status).toBe(200);
    }
    const res = await proxy(
      makeRequest("/api/internal/missions/m-1/report", {
        ip: "1.2.3.4",
        method: "POST",
      }),
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("X-RateLimit-Limit")).toBe("300");
  });
});

describe("proxy — /sentry-tunnel flood cap (AUTH_DISABLED=false)", () => {
  let proxy: (req: NextRequest) => Promise<NextResponse>;

  beforeEach(async () => {
    const orig = process.env.AUTH_DISABLED;
    process.env.AUTH_DISABLED = "false";
    proxy = await importProxy();
    process.env.AUTH_DISABLED = orig;
  });

  it("caps POST /sentry-tunnel with the same 429 shape as /api/*", async () => {
    // Exhaust the shared globalIp bucket (300/min) with relay POSTs.
    for (let i = 0; i < 300; i++) {
      await proxy(
        makeRequest("/sentry-tunnel?o=123456&p=789", {
          ip: "1.2.3.4",
          method: "POST",
        }),
      );
    }
    const res = await proxy(
      makeRequest("/sentry-tunnel?o=123456&p=789", {
        ip: "1.2.3.4",
        method: "POST",
      }),
    );
    expect(res.status).toBe(429);
    const data = await res.json();
    expect(data.error).toContain("Too many requests");
    expect(res.headers.get("X-RateLimit-Limit")).toBe("300");
    expect(res.headers.get("X-RateLimit-Remaining")).toBe("0");
    expect(res.headers.get("X-RateLimit-Reset")).toBeTruthy();
    expect(res.headers.get("Retry-After")).toBeTruthy();
    // The exhausted bucket is the SHARED one — /api/* for the same IP is
    // blocked too, not just the tunnel.
    const api = await proxy(makeRequest("/api/agents", { ip: "1.2.3.4" }));
    expect(api.status).toBe(429);
  });

  it("lets cookie-less envelope bursts under the cap pass through", async () => {
    // The bypass composes with the cap: no session cookie anywhere (the
    // SDK sends credentials: "omit"), yet POSTs under the cap reach the
    // rewrite — 200 pass-through, never a 401, 307 or 429. This is the
    // bypass attempt the cap must NOT break: the cookie gate stays off
    // the tunnel, only the flood counter extends to it.
    mockGetSessionCookie.mockReturnValue(null);
    for (let i = 0; i < 30; i++) {
      const res = await proxy(
        makeRequest("/sentry-tunnel?o=123456&p=789", {
          ip: "1.2.3.4",
          method: "POST",
        }),
      );
      expect(res.status).toBe(200);
    }
  });

  it("does not count GET /sentry-tunnel — a GET flood never 429s nor eats the POST budget", async () => {
    // 350 GETs blow past the 300/min cap without a single 429.
    for (let i = 0; i < 350; i++) {
      const res = await proxy(
        makeRequest("/sentry-tunnel?o=123456&p=789", { ip: "1.2.3.4" }),
      );
      expect(res.status).toBe(200);
    }
    // ...and the GET flood left the POST budget intact — the forwarding
    // exposure is the POST; a GET to the pinned rewrite is a harmless
    // no-op (Sentry 405s it).
    const post = await proxy(
      makeRequest("/sentry-tunnel?o=123456&p=789", {
        ip: "1.2.3.4",
        method: "POST",
      }),
    );
    expect(post.status).toBe(200);
  });

  it("shares the globalIp bucket with /api/* — tunnel and API POSTs sum into one cap", async () => {
    // 150 relay POSTs + 150 API POSTs from one IP = 300 consumed across
    // both surfaces; the 301st — taken from the tunnel side — must 429.
    // A tunnel-private bucket key would leave the API count at 150 and
    // let this through; an uncounted tunnel would leave the relay at
    // 150. Only the shared `globalIp:${ip}` key produces this 429.
    for (let i = 0; i < 150; i++) {
      await proxy(
        makeRequest("/sentry-tunnel?o=123456&p=789", {
          ip: "1.2.3.4",
          method: "POST",
        }),
      );
    }
    for (let i = 0; i < 150; i++) {
      await proxy(
        makeRequest("/api/agents", { ip: "1.2.3.4", method: "POST" }),
      );
    }
    const res = await proxy(
      makeRequest("/sentry-tunnel?o=123456&p=789", {
        ip: "1.2.3.4",
        method: "POST",
      }),
    );
    expect(res.status).toBe(429);
  });
});

describe("proxy — cookie gate (AUTH_DISABLED=false)", () => {
  let proxy: (req: NextRequest) => Promise<NextResponse>;

  beforeEach(async () => {
    const orig = process.env.AUTH_DISABLED;
    process.env.AUTH_DISABLED = "false";
    proxy = await importProxy();
    process.env.AUTH_DISABLED = orig;
  });

  it("returns 401 for unauthenticated API requests", async () => {
    mockGetSessionCookie.mockReturnValue(null);
    const res = await proxy(makeRequest("/api/agents", { ip: "1.2.3.4" }));
    expect(res.status).toBe(401);
    const data = await res.json();
    expect(data.error).toBe("Unauthorized");
  });

  it("redirects to login for unauthenticated page requests", async () => {
    mockGetSessionCookie.mockReturnValue(null);
    const res = await proxy(makeRequest("/agents", { ip: "1.2.3.4" }));
    expect(res.status).toBe(307);
    expect(res.headers.get("Location")).toContain("/login");
    expect(res.headers.get("Location")).toContain("redirect=%2Fagents");
  });

  it("passes through when session cookie is present", async () => {
    mockGetSessionCookie.mockReturnValue("session-token-value");
    const res = await proxy(makeRequest("/api/agents", { ip: "1.2.3.4" }));
    expect(res.status).toBe(200);
  });

  it("passes through public routes (login, signup, verify-email, forgot-password, reset-password)", async () => {
    mockGetSessionCookie.mockReturnValue(null);
    for (const route of ["/login", "/signup", "/verify-email", "/forgot-password", "/reset-password"]) {
      const res = await proxy(makeRequest(route, { ip: "1.2.3.4" }));
      expect(res.status).toBe(200);
    }
  });

  it("passes through a POST /sentry-tunnel without a session (Sentry envelopes are sent cookie-less)", async () => {
    // The browser Sentry SDK posts envelopes to the tunnel with
    // credentials: "omit" — no session cookie is ever present, even for
    // signed-in users. The gate must not 307 them to /login (a POST to a
    // page route 405s), or all browser-side telemetry dies. This POST
    // also passes through the per-IP global flood counter — the bypass
    // and the cap compose (pinned in the rate-limiting suite below); a
    // single envelope is far under the cap. The query params (?o=&p=)
    // that identify a real envelope ride along and are irrelevant to
    // the gate.
    mockGetSessionCookie.mockReturnValue(null);
    const res = await proxy(
      makeRequest("/sentry-tunnel?o=123456&p=789", {
        ip: "1.2.3.4",
        method: "POST",
      }),
    );
    expect(res.status).toBe(200);
  });

  it("passes through non-POST /sentry-tunnel too (the cookie-gate bypass is pathname-exact, not method-scoped)", async () => {
    // The cookie-gate exemption is deliberately pathname-only: both GET
    // and POST pass the gate (a gated POST to a page route 405s; a GET
    // falls through to the pinned rewrite, which Sentry 405s, or the app
    // 404s without envelope params — either way harmless, and never a
    // 307 to /login). The flood cap layered on top IS method-scoped —
    // only the POST relay is counted against the globalIp bucket — but
    // that narrows the accounting, not the pass-through.
    mockGetSessionCookie.mockReturnValue(null);
    const res = await proxy(
      makeRequest("/sentry-tunnel?o=123456&p=789", { ip: "1.2.3.4" }),
    );
    expect(res.status).toBe(200);
  });

  it("passes through /sentry-tunnel under SAAS_MODE too", async () => {
    // The bypass is mode-independent; pin the re-import so PUBLIC_ROUTES
    // takes the SaaS branch while the tunnel still passes. BOTH env vars
    // must be pinned for the re-import: vitest.setup.ts leaves
    // AUTH_DISABLED=true, and re-importing with it still "true" binds the
    // module's solo-mode short-circuit — proxy() returns next() before any
    // gate logic runs, so the test would pass without ever reaching the
    // SaaS-mode cookie gate.
    const origSaas = process.env.SAAS_MODE;
    const origAuth = process.env.AUTH_DISABLED;
    process.env.SAAS_MODE = "true";
    process.env.AUTH_DISABLED = "false";
    try {
      proxy = await importProxy();
    } finally {
      // Guarded restore: a bare assignment would leave SAAS_MODE set to
      // the string "undefined" when it started unset (every reader here
      // compares === "true", but the guarded idiom keeps the env honest
      // for any future truthy-check consumer sharing the worker).
      if (origSaas === undefined) delete process.env.SAAS_MODE;
      else process.env.SAAS_MODE = origSaas;
      process.env.AUTH_DISABLED = origAuth;
    }
    mockGetSessionCookie.mockReturnValue(null);
    // The gate must actually be running in this module instance: a
    // cookie-less API request 401s (with the solo-mode short-circuit still
    // bound it would 200). This guards the env pinning above.
    const gated = await proxy(makeRequest("/api/agents", { ip: "1.2.3.4" }));
    expect(gated.status).toBe(401);
    // The SaaS branch of PUBLIC_ROUTES is live: the marketing landing page
    // is public under SaaS mode (self-host keeps `/` gated).
    const landing = await proxy(makeRequest("/", { ip: "1.2.3.4" }));
    expect(landing.status).toBe(200);
    // ...and the cookie-less tunnel POST still passes through that mode.
    const res = await proxy(
      makeRequest("/sentry-tunnel", { ip: "1.2.3.4", method: "POST" }),
    );
    expect(res.status).toBe(200);
  });

  it("does not make `/` public in self-host mode (PUBLIC_ROUTES stays SaaS-only)", async () => {
    // The counterpart pin for the SaaS test above: `/` passes the gate
    // when SAAS_MODE=true and must NOT pass without it — a regression
    // merging SAAS_PUBLIC_ROUTES into both PUBLIC_ROUTES branches would
    // land here (cookie-less `/` would 200 instead of 307 to /login).
    const origSaas = process.env.SAAS_MODE;
    const origAuth = process.env.AUTH_DISABLED;
    delete process.env.SAAS_MODE;
    process.env.AUTH_DISABLED = "false";
    try {
      proxy = await importProxy();
    } finally {
      if (origSaas === undefined) delete process.env.SAAS_MODE;
      else process.env.SAAS_MODE = origSaas;
      process.env.AUTH_DISABLED = origAuth;
    }
    mockGetSessionCookie.mockReturnValue(null);
    const res = await proxy(makeRequest("/", { ip: "1.2.3.4" }));
    expect(res.status).toBe(307);
    expect(res.headers.get("Location")).toContain("/login");
  });

  it("passes an unauthenticated internal callback POST through the cookie gate", async () => {
    // The mission report route authenticates with a bearer token inside the
    // route; a dispatcher callback carries no session cookie. Only the
    // /api/internal/ prefix is opened — enforced by the prefix check.
    mockGetSessionCookie.mockReturnValue(null);
    const res = await proxy(
      makeRequest("/api/internal/missions/m-1/report", {
        ip: "1.2.3.4",
        method: "POST",
      }),
    );
    expect(res.status).toBe(200);
  });

  it("does not open non-internal API routes to anonymous callers", async () => {
    // The pin for the line above: only /api/internal/ bypasses. A
    // lookalike path (/api/internals/...) stays gated and 401s.
    mockGetSessionCookie.mockReturnValue(null);
    const res = await proxy(
      makeRequest("/api/internals/missions/m-1/report", {
        ip: "1.2.3.4",
        method: "POST",
      }),
    );
    expect(res.status).toBe(401);
  });

  it("does not prefix-match the Sentry tunnel bypass (/sentry-tunnelXYZ stays gated)", async () => {
    // The bypass is an exact-path match on purpose — a prefix match would
    // also open /sentry-tunnelXYZ lookalikes to anonymous traffic.
    mockGetSessionCookie.mockReturnValue(null);
    const res = await proxy(
      makeRequest("/sentry-tunnelXYZ", { ip: "1.2.3.4", method: "POST" }),
    );
    expect(res.status).toBe(307);
    expect(res.headers.get("Location")).toContain("/login");
    expect(res.headers.get("Location")).toContain(
      "redirect=%2Fsentry-tunnelXYZ",
    );
  });
});

describe("proxy — SAAS_PUBLIC_ROUTES mode matrix", () => {
  // #521 pinned `/` both ways; this matrix pins the remaining
  // SAAS_PUBLIC_ROUTES entries across BOTH modes. The mode split is the
  // whole point of the two-branch PUBLIC_ROUTES (docs/saas-mode.md
  // "Route layout"): the marketing pages are public only under SaaS mode
  // and auth-gated under self-host. A regression that drops a route from
  // the SaaS branch makes its cookie-less GET 307 (failing the SaaS pin
  // below); one that leaks a route into the shared AUTH_ROUTES branch
  // makes its self-host GET 200 (failing the self-host pin). /catalog is
  // pinned at the gate only (200/307) — its page rendering is SaaS-aware
  // elsewhere and irrelevant here.
  const SAAS_MARKETING_ROUTES = [
    "/terms", "/privacy", "/pricing", "/catalog", "/apps", "/demo",
    "/apple-icon", "/opengraph-image", "/twitter-image",
  ];

  // #521's re-import pattern: the proxy evaluates env into consts at
  // module load, so every case gets a fresh import under the env it
  // pins, restored afterwards with the guarded delete-or-restore idiom
  // (a bare assignment would leave the string "undefined" set when the
  // var started unset).
  async function importProxyForMode(saasMode: boolean) {
    const origSaas = process.env.SAAS_MODE;
    const origAuth = process.env.AUTH_DISABLED;
    if (saasMode) process.env.SAAS_MODE = "true";
    else delete process.env.SAAS_MODE;
    process.env.AUTH_DISABLED = "false";
    try {
      return await importProxy();
    } finally {
      if (origSaas === undefined) delete process.env.SAAS_MODE;
      else process.env.SAAS_MODE = origSaas;
      if (origAuth === undefined) delete process.env.AUTH_DISABLED;
      else process.env.AUTH_DISABLED = origAuth;
    }
  }

  it.each(SAAS_MARKETING_ROUTES)(
    "SAAS_MODE=true: cookie-less GET %s passes the cookie gate (public)",
    async (route) => {
      const proxy = await importProxyForMode(true);
      mockGetSessionCookie.mockReturnValue(null);
      // The gate must actually be running in this module instance: a
      // cookie-less API request 401s (with the solo-mode short-circuit
      // still bound it would 200, making the pin below vacuous). Same
      // env-pinning guard as #521's SaaS-mode test.
      const gated = await proxy(makeRequest("/api/agents", { ip: "1.2.3.4" }));
      expect(gated.status).toBe(401);
      const res = await proxy(makeRequest(route, { ip: "1.2.3.4" }));
      expect(res.status).toBe(200);
    },
  );

  it.each(SAAS_MARKETING_ROUTES)(
    "self-host: cookie-less GET %s is gated (307 to /login)",
    async (route) => {
      const proxy = await importProxyForMode(false);
      mockGetSessionCookie.mockReturnValue(null);
      const res = await proxy(makeRequest(route, { ip: "1.2.3.4" }));
      expect(res.status).toBe(307);
      expect(res.headers.get("Location")).toContain("/login");
    },
  );

  it("keeps workspace Apps and the connection API gated when public browsing is enabled", async () => {
    const proxy = await importProxyForMode(true);
    mockGetSessionCookie.mockReturnValue(null);

    expect((await proxy(makeRequest("/app/apps", { ip: "1.2.3.4" }))).status).toBe(307);
    for (const route of ["/api/apps", "/api/apps/gmail/authorize", "/api/apps/callback"]) {
      expect((await proxy(makeRequest(route, { ip: "1.2.3.4" }))).status).toBe(401);
    }
  });

  it("keeps lookalike branding routes gated in SaaS mode", async () => {
    const proxy = await importProxyForMode(true);
    mockGetSessionCookie.mockReturnValue(null);

    for (const route of ["/apple-icon/private", "/opengraph-image-private", "/twitter-image/private"]) {
      expect((await proxy(makeRequest(route, { ip: "1.2.3.4" }))).status).toBe(307);
    }
  });
});
