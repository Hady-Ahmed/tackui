import { describe, it, expect, vi, afterEach } from "vitest";
import { NextResponse } from "next/server";

// Mock the rate limiter — defaults to "always allow".
vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));

// Mock auth context — getCurrentUser returns a user by default.
vi.mock("@/lib/auth/context", () => ({
  getCurrentUser: vi.fn().mockResolvedValue({
    id: "u1",
    role: "user",
    name: "User",
    email: null,
    orgId: "org-1",
  }),
}));

// Mock the SSRF guard — defaults to "safe" (resolves). Tests for the
// SSRF path override to throw UnsafeUrlError.
vi.mock("@/lib/net/safe-fetch", () => ({
  assertSafeUrl: vi.fn().mockResolvedValue(undefined),
  fetchGuarded: vi.fn((...args: Parameters<typeof fetch>) => fetch(...args)),
  UnsafeUrlError: class UnsafeUrlError extends Error {
    constructor(public readonly reason: string) {
      super(reason);
      this.name = "UnsafeUrlError";
    }
  },
}));

// Mock the SaaS rejection message so we don't depend on env state.
vi.mock("@/lib/config/saas", () => ({
  SSRF_REJECTION_MESSAGE: "not permitted",
}));

import { POST } from "./route";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { getCurrentUser } from "@/lib/auth/context";
import { assertSafeUrl, fetchGuarded, UnsafeUrlError } from "@/lib/net/safe-fetch";
import { TEXT_LIMIT } from "@/lib/log/error";

const originalFetch = globalThis.fetch;

function mockFetchOk(status: number) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({ status }),
  );
}

function mockFetchError(error: Error) {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(error));
}

afterEach(() => {
  vi.stubGlobal("fetch", originalFetch);
  vi.restoreAllMocks();
  // Clear call history on factory mocks (assertSafeUrl, canManageAgents,
  // getCurrentUser, checkUserLimit) — restoreAllMocks only resets
  // vi.spyOn spies, not vi.mock factory mocks. Without this, call-count
  // assertions leak across tests.
  vi.clearAllMocks();
});

function makeRequest(body: unknown) {
  return new Request("http://localhost/api/agents/reachability-probe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const validBody = {
  endpoint: "http://localhost:8000/agent",
};

describe("POST /api/agents/reachability-probe", () => {
  it("returns ok when server responds", async () => {
    mockFetchOk(200);
    const res = await POST(makeRequest(validBody));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(data.status).toBe(200);
    expect(data.message).toContain("reachable");
  });

  it("returns ok for non-2xx (server still reachable)", async () => {
    mockFetchOk(404);
    const res = await POST(makeRequest(validBody));
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(data.status).toBe(404);
  });

  it("returns not ok when fetch fails", async () => {
    mockFetchError(new TypeError("fetch failed"));
    const res = await POST(makeRequest(validBody));
    const data = await res.json();
    expect(data.ok).toBe(false);
    expect(data.message).toContain("Cannot reach server");
  });

  it("returns not ok on timeout", async () => {
    mockFetchError(new Error("The operation was aborted due to timeout"));
    Object.defineProperty(Error, "name", { value: "TimeoutError" });
    const err = new Error("timed out");
    Object.defineProperty(err, "name", { value: "TimeoutError" });
    mockFetchError(err);

    const res = await POST(makeRequest(validBody));
    const data = await res.json();
    expect(data.ok).toBe(false);
    expect(data.message).toContain("timed out");
  });

  it("returns 400 for invalid endpoint", async () => {
    const res = await POST(
      makeRequest({ ...validBody, endpoint: "not-a-url" }),
    );
    expect(res.status).toBe(400);
  });

  it("accepts legacy bodies that still send kind (unknown fields stripped)", async () => {
    mockFetchOk(200);
    const res = await POST(makeRequest({ ...validBody, kind: "agui" }));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(true);
  });

  it("returns 400 for invalid JSON", async () => {
    const res = await POST(
      new Request("http://localhost/api/agents/reachability-probe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "not json",
      }),
    );
    expect(res.status).toBe(400);
  });

  it("masks raw error messages in the response", async () => {
    mockFetchError(new TypeError("getaddrinfo ENOTFOUND internal-db.local"));
    const res = await POST(makeRequest(validBody));
    const data = await res.json();
    expect(data.ok).toBe(false);
    // The raw error message (with internal hostname) must not leak
    expect(data.message).not.toContain("internal-db.local");
    expect(data.message).not.toContain("getaddrinfo");
    expect(data.message).toContain("Cannot reach server");
  });

  it("the fetch-failure log bounds the client-controlled endpoint (#364)", async () => {
    // endpoint comes from the request body through z.url() with no max
    // length — a resolvable-but-dead host (any fetch failure: refused
    // connection, timeout, TLS failure) lands it verbatim in the failure
    // log. A DNS-failing host never gets here: assertSafeUrl fails
    // closed on unresolvable hostnames and the probe 400s instead. The
    // logged rendering is bounded head-kept; the probe response
    // (masking, status shape) is untouched.
    mockFetchError(new TypeError("fetch failed"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const longEndpoint =
      "https://" + "a".repeat(600) + "-TAIL-SENTINEL.example.com";
    const res = await POST(makeRequest({ endpoint: longEndpoint }));
    const data = await res.json();
    expect(data.ok).toBe(false);
    expect(data.message).toContain("Cannot reach server");
    const payload = errSpy.mock.calls[0]?.[1] as { endpoint: string };
    expect(payload.endpoint).toBe(longEndpoint.slice(0, TEXT_LIMIT));
    expect(payload.endpoint).not.toContain("TAIL-SENTINEL");
  });

  it("returns 429 when rate limited", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 }),
    );
    const res = await POST(makeRequest(validBody));
    expect(res.status).toBe(429);
  });

  it("returns 401 when no user", async () => {
    vi.mocked(getCurrentUser).mockResolvedValueOnce(null);
    const res = await POST(makeRequest(validBody));
    expect(res.status).toBe(401);
    // Auth gates first — the per-user limiter is keyed on user.id and
    // must never be consulted for an anonymous request (the probe is the
    // most expensive mutation: an outbound fetch).
    expect(vi.mocked(checkUserLimit)).not.toHaveBeenCalled();
  });

  it("rejects unsafe (private-IP) endpoints with the SSRF message", async () => {
    vi.mocked(assertSafeUrl).mockRejectedValueOnce(
      new UnsafeUrlError("hostname resolves to a private address"),
    );
    // Stub fetch so we can assert it was never reached.
    const fetchSpy = vi.fn().mockResolvedValue({ status: 200 });
    vi.stubGlobal("fetch", fetchSpy);
    const res = await POST(makeRequest(validBody));
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toBe("not permitted");
    // fetch must not be reached when the SSRF guard rejects.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("lets assertSafeUrl runtime errors propagate (not masked as SSRF)", async () => {
    vi.mocked(assertSafeUrl).mockRejectedValueOnce(new Error("DNS blew up"));
    await expect(POST(makeRequest(validBody))).rejects.toThrow("DNS blew up");
  });

  it("reports a private destination rejected by the connection as a guarded endpoint", async () => {
    vi.mocked(fetchGuarded).mockRejectedValueOnce(new UnsafeUrlError("private address"));
    const res = await POST(makeRequest(validBody));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "not permitted" });
  });
});
