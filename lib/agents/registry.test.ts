import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import jwt from "jsonwebtoken";
import type { AgentEntry } from "./agents.config";
import type { RequestUser, RunContextItem } from "@/lib/auth/request-context";

// vi.mock factories are hoisted above all other code, so any values
// they close over must be declared via vi.hoisted (also hoisted).
const { testUser } = vi.hoisted(() => ({
  testUser: {
    id: "u-123",
    role: "user",
    name: "Test User",
    email: "test@example.com",
    orgId: "org-1",
  } as RequestUser,
}));

// Mock getRequestUser so we don't depend on the session/DB layer.
vi.mock("@/lib/auth/context", () => ({
  getRequestUser: vi.fn().mockResolvedValue(testUser),
}));

// Mock the run stash so context-injection tests can control what the
// copilotkit route stashed. Empty by default (no run scope).
const { getRunContextItems, getReservedDepKeys } = vi.hoisted(() => ({
  getRunContextItems: vi.fn(() => [] as RunContextItem[]),
  getReservedDepKeys: vi.fn(() => [] as string[]),
}));
vi.mock("@/lib/auth/request-context", () => ({
  getRunContextItems: () => getRunContextItems(),
  getReservedDepKeys: () => getReservedDepKeys(),
}));

// Mock listAgents so we don't touch the DB. We control entries per-test
// via the mock's return value. Everything else (resolveAgentSecret) is
// the real implementation — the secret-resolution contract is under test
// here too.
vi.mock("./agent-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./agent-store")>();
  return {
    ...actual,
    listAgents: vi.fn(),
  };
});

// The catalog live-resolve path (template endpoint/auth override). Tests
// without template agents never see it (the default mock returns []); the
// catalog tests below override the return per-test.
vi.mock("@/lib/catalog/template-store", () => ({
  getTemplatesByIds: vi.fn(() => Promise.resolve([])),
}));

// The SSRF guard does real DNS lookups; test endpoints are fake hostnames
// that would fail the fail-closed resolver. The guard has its own
// dedicated suite (lib/net/safe-fetch.test.ts) — here it's a no-op by
// default (so listing tests don't depend on DNS) and the redirect-guarded
// fetch passes through to global fetch. The listing test below overrides
// assertSafeUrl to simulate a guard failure.
vi.mock("@/lib/net/safe-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/net/safe-fetch")>();
  return {
    ...actual,
    assertSafeUrl: vi.fn().mockResolvedValue(undefined),
    // Records its call args and returns a stub response — never a real
    // request (the fetch-policy tests below call the stored fetch).
    fetchGuardedRedirects: vi.fn(() =>
      Promise.resolve(new Response("stub", { status: 200 })),
    ),
  };
});

// Builder-agent resolution reads AGENTOS_BASE_URL at module scope
// (lib/config/agentos.ts evaluates AGENTOS_ENABLED once at import). The
// vi.mock factories above are hoisted above imports — vi.hoisted runs
// with them, BEFORE the registry (and its config import) is evaluated.
vi.hoisted(() => {
  process.env.AGENTOS_BASE_URL = "http://localhost:7778";
  process.env.AGENTOS_JWT_SECRET = "test-agentos-secret";
});

import { DIRECT_CHAT_ID, DIRECT_CHAT_MODEL_CONTEXT } from "./direct-chat";
import { getAgents, getAgentsForUser } from "./registry";
import { AGENT_CREDENTIAL_UNDECRYPTABLE_MESSAGE } from "./run-failure-copy";
import { listAgents } from "./agent-store";
import { getTemplatesByIds } from "@/lib/catalog/template-store";
import { getRequestUser } from "@/lib/auth/context";
import {
  assertSafeUrl,
  fetchGuardedRedirects,
  UnsafeUrlError,
} from "@/lib/net/safe-fetch";
import { AGENT_ENDPOINT_UNREACHABLE_MESSAGE } from "./run-failure-copy";

const aguiEntry = (overrides: Partial<AgentEntry> = {}): AgentEntry => ({
  id: "ag1",
  name: "Agno Agent",
  description: "test agui agent",
  endpoint: "http://localhost:8001/agent",
  orgId: "org-1",
  authMode: "none",
  ...overrides,
});

beforeEach(() => {
  vi.mocked(listAgents).mockReset();
  vi.mocked(getRequestUser).mockReset();
  vi.mocked(getRequestUser).mockResolvedValue(testUser);
  vi.mocked(getTemplatesByIds).mockReset();
  vi.mocked(getTemplatesByIds).mockResolvedValue([]);
  getRunContextItems.mockReset();
  getRunContextItems.mockReturnValue([]);
  getReservedDepKeys.mockReset();
  getReservedDepKeys.mockReturnValue([]);
  // Restore the safe-fetch mock defaults (a test may have flipped
  // assertSafeUrl to reject) and clear the guarded-fetch call history.
  vi.mocked(assertSafeUrl).mockResolvedValue(undefined);
  vi.mocked(fetchGuardedRedirects).mockClear();
});

// Drive the injected middleware (the last entry in the agent's private
// middlewares array) with a stub `next` that captures the input.
function injectedMiddleware(agent: unknown) {
  const middlewares = (agent as unknown as {
    middlewares: {
      run: (
        input: unknown,
        next: { run: (i: unknown) => unknown },
      ) => unknown;
    }[];
  }).middlewares;
  expect(middlewares.length).toBeGreaterThan(0);
  return middlewares[middlewares.length - 1];
}

function runMiddleware(
  middleware: ReturnType<typeof injectedMiddleware>,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const captured: Record<string, unknown> = {};
  middleware.run(input, {
    run: (i: unknown) => {
      Object.assign(captured, i);
      return { subscribe: () => {} }; // minimal fake observable
    },
  } as never);
  return captured;
}

describe("getAgents", () => {
  it("builds a map keyed by agent id for agui entries", async () => {
    vi.mocked(listAgents).mockResolvedValue([
      aguiEntry({ id: "a1" }),
      aguiEntry({ id: "a2" }),
    ]);
    const map = await getAgents(new Request("http://localhost"));
    expect(Object.keys(map).sort()).toEqual(["a1", "a2", DIRECT_CHAT_ID]);
  });

  it("lists an agent whose endpoint fails the SSRF guard (enforcement is at fetch time, not listing)", async () => {
    // The registry deliberately does NOT re-run the guard at listing. A
    // dead endpoint (expired tunnel, transient DNS failure) must fail THAT
    // run — via the guarded fetch, which re-runs the guard per hop — not
    // vanish from the runtime's agent list. The old per-listing check
    // removed the agent from /info, and CopilotKit's useAgent crashed the
    // whole chat page with "Agent not found after runtime sync".
    vi.mocked(assertSafeUrl).mockRejectedValue(
      new Error("hostname could not be resolved"),
    );
    vi.mocked(listAgents).mockResolvedValue([aguiEntry({ id: "dead-dns" })]);
    const map = await getAgents(new Request("http://localhost"));
    expect(Object.keys(map)).toEqual(["dead-dns", DIRECT_CHAT_ID]);
  });

  describe("run fetch policy (SSRF guard defends tenant-supplied URLs only)", () => {
    // HttpAgent stores the constructor's fetch as an own property
    // (this.fetch = options.fetch ?? wrapper around global fetch). Call it
    // directly and observe which path runs.
    const storedFetch = (agent: unknown) =>
      (agent as unknown as {
        fetch: (url: string, init?: RequestInit) => Promise<Response>;
      }).fetch;

    it("builder agents use plain fetch — the platform endpoint is operator config, not a tenant URL", async () => {
      vi.mocked(listAgents).mockResolvedValue([
        aguiEntry({ id: "b1", origin: "builder", remoteAgentId: "r1" }),
      ]);
      const map = await getAgents(new Request("http://localhost"));
      const fetchFn = storedFetch(map["b1"]);

      // The default (unguarded) wrapper bottoms out in global fetch — stub
      // it so nothing real is dialed.
      const globalFetch = vi.fn();
      vi.stubGlobal("fetch", globalFetch);
      try {
        await fetchFn("http://localhost:7778/agui/r1", { method: "POST" });
      } finally {
        vi.unstubAllGlobals();
      }
      expect(vi.mocked(fetchGuardedRedirects)).not.toHaveBeenCalled();
      expect(globalFetch).toHaveBeenCalledWith("http://localhost:7778/agui/r1", {
        method: "POST",
      });
    });

    it("manual agents keep the redirect-guarded fetch", async () => {
      vi.mocked(listAgents).mockResolvedValue([aguiEntry({ id: "m1" })]);
      const map = await getAgents(new Request("http://localhost"));
      const fetchFn = storedFetch(map["m1"]);

      // Stub global fetch — if the wrapper ever vanishes (regression to
      // plain fetch), the assertion fails cleanly instead of dialing a
      // real socket to the fake endpoint.
      const globalFetch = vi.fn();
      vi.stubGlobal("fetch", globalFetch);
      try {
        await fetchFn("http://localhost:8001/agent", { method: "POST" });
      } finally {
        vi.unstubAllGlobals();
      }
      expect(vi.mocked(fetchGuardedRedirects)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(fetchGuardedRedirects)).toHaveBeenCalledWith(
        "http://localhost:8001/agent",
        { method: "POST" },
      );
      expect(globalFetch).not.toHaveBeenCalled();
    });

    it("maps a guard rejection to the author-actionable copy, preserving the cause", async () => {
      // Every UnsafeUrlError cause (invalid URL, missing hostname,
      // private-address block, unresolvable hostname) is an
      // endpoint-configuration problem no retry can fix (#490) — the run
      // must carry the constant the chat classifier exact-matches, while
      // the raw guard reason never leaves the server.
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.mocked(listAgents).mockResolvedValue([aguiEntry({ id: "m1" })]);
      const map = await getAgents(new Request("http://localhost"));
      const fetchFn = storedFetch(map["m1"]);
      vi.mocked(fetchGuardedRedirects).mockRejectedValueOnce(
        new UnsafeUrlError("hostname could not be resolved"),
      );
      try {
        const err = await fetchFn("http://localhost:8001/agent", {
          method: "POST",
        }).then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toBe(AGENT_ENDPOINT_UNREACHABLE_MESSAGE);
        expect((err as { cause?: unknown }).cause).toBeInstanceOf(
          UnsafeUrlError,
        );
        // The original reason is logged at the rethrow site — logError
        // renders only `.message`, so the `cause` chain alone would not
        // reach the log's error field.
        expect(errSpy).toHaveBeenCalledWith(
          "[registry] agent fetch failed the SSRF guard",
          { agentId: "m1", error: "hostname could not be resolved" },
        );
      } finally {
        errSpy.mockRestore();
      }
    });

    it("passes non-UnsafeUrlError fetch failures through unchanged", async () => {
      // Aborts, connection refused/timeout TypeErrors, HTTP 5xx from the
      // backend — transient failures classify as generic; no remapping.
      vi.mocked(listAgents).mockResolvedValue([aguiEntry({ id: "m1" })]);
      const map = await getAgents(new Request("http://localhost"));
      const fetchFn = storedFetch(map["m1"]);
      vi.mocked(fetchGuardedRedirects).mockRejectedValueOnce(
        new TypeError("fetch failed"),
      );
      const err = await fetchFn("http://localhost:8001/agent", {
        method: "POST",
      }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(TypeError);
      expect((err as Error).message).toBe("fetch failed");
    });
  });

  it("registers direct chat for an empty workspace and sends only server-resolved dependencies", async () => {
    vi.mocked(listAgents).mockResolvedValue([]);
    const map = await getAgents(new Request("http://localhost"));
    expect(Object.keys(map)).toEqual([DIRECT_CHAT_ID]);
    const agent = map[DIRECT_CHAT_ID] as unknown as { url: string; headers: Record<string, string> };
    expect(agent.url).toBe("http://localhost:7778/direct-chat");
    expect(jwt.verify(agent.headers.Authorization.slice(7), "test-agentos-secret")).toMatchObject({
      sub: testUser.id,
      scopes: ["app:direct-chat"],
    });
    const context = [
      { description: DIRECT_CHAT_MODEL_CONTEXT, value: "selected" },
      { description: "openai_api_key", value: "saved-key" },
    ];
    getRunContextItems.mockReturnValue(context);
    expect(runMiddleware(injectedMiddleware(agent), {
      context: [{ description: "openai_api_key", value: "supplied-key" }],
      state: { arbitrary: true },
      tools: [{ name: "client-tool" }],
      forwardedProps: { user_id: "other-user" },
    })).toEqual({ context, state: {}, tools: [], forwardedProps: {} });
  });

  it("throws 'not authenticated' when getRequestUser returns null", async () => {
    vi.mocked(getRequestUser).mockResolvedValue(null);
    vi.mocked(listAgents).mockResolvedValue([aguiEntry()]);
    await expect(getAgents(new Request("http://localhost"))).rejects.toThrow(
      /not authenticated/,
    );
  });

  it("injects forwardedProps.user_id for agui agents", async () => {
    vi.mocked(listAgents).mockResolvedValue([aguiEntry({ id: "ag1" })]);
    const map = await getAgents(new Request("http://localhost"));
    const agent = map["ag1"];

    // The injected FunctionMiddleware is the last entry in the agent's
    // private middlewares array (after the SDK's backward-compat
    // middlewares). Drive it with a stub `next` that captures the input.
    const middlewares = (agent as unknown as {
      middlewares: { run: (input: unknown, next: { run: (i: unknown) => unknown }) => unknown }[];
    }).middlewares;
    expect(middlewares.length).toBeGreaterThan(0);
    const injected = middlewares[middlewares.length - 1];

    const captured: { forwardedProps?: Record<string, unknown> } = {};
    const stubNext = {
      run: (input: typeof captured) => {
        Object.assign(captured, input);
        return { subscribe: () => {} }; // minimal fake observable
      },
    };

    injected.run(
      {
        threadId: "t1",
        runId: "r1",
        messages: [],
        tools: [],
        context: [],
        state: {},
        forwardedProps: { existing: "keep" },
      },
      stubNext as never,
    );

    expect(captured.forwardedProps).toBeDefined();
    expect(captured.forwardedProps?.user_id).toBe("u-123");
    // Existing client-supplied forwardedProps are preserved, not overwritten.
    expect(captured.forwardedProps?.existing).toBe("keep");
  });

  it("each agui agent gets its own middleware with the resolved user id", async () => {
    vi.mocked(listAgents).mockResolvedValue([
      aguiEntry({ id: "a1" }),
      aguiEntry({ id: "a2" }),
    ]);
    const map = await getAgents(new Request("http://localhost"));

    for (const id of ["a1", "a2"]) {
      const agent = map[id];
      const middlewares = (agent as unknown as {
        middlewares: { run: (input: unknown, next: { run: (i: unknown) => unknown }) => unknown }[];
      }).middlewares;
      const injected = middlewares[middlewares.length - 1];
      const captured: { forwardedProps?: Record<string, unknown> } = {};
      injected.run(
        {
          threadId: "t1",
          runId: "r1",
          messages: [],
          tools: [],
          context: [],
          state: {},
          forwardedProps: {},
        },
        {
          run: (input: typeof captured) => {
            Object.assign(captured, input);
            return { subscribe: () => {} };
          },
        } as never,
      );
      expect(captured.forwardedProps?.user_id).toBe("u-123");
    }
  });

  describe("JWT auth (authMode: 'jwt')", () => {
    const TEST_SECRET = "test-secret-at-least-32-chars-long!!";

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("sets Authorization: Bearer header on the HttpAgent when authMode is jwt", async () => {
      vi.mocked(listAgents).mockResolvedValue([
        aguiEntry({ id: "ag1", authMode: "jwt", jwtSecret: TEST_SECRET }),
      ]);
      const map = await getAgents(new Request("http://localhost"));
      const agent = map["ag1"];

      // HttpAgent stores headers passed to its constructor.
      const headers = (agent as unknown as { headers: Record<string, string> }).headers;
      expect(headers.Authorization).toMatch(/^Bearer .+\..+\..+$/);
    });

    it("mints a JWT with sub = user.id and ~1h exp", async () => {
      vi.mocked(listAgents).mockResolvedValue([
        aguiEntry({ id: "ag1", authMode: "jwt", jwtSecret: TEST_SECRET }),
      ]);
      const map = await getAgents(new Request("http://localhost"));
      const agent = map["ag1"];

      const headers = (agent as unknown as { headers: Record<string, string> }).headers;
      const token = headers.Authorization.replace("Bearer ", "");
      const decoded = jwt.verify(token, TEST_SECRET, { algorithms: ["HS256"] }) as jwt.JwtPayload;

      expect(decoded.sub).toBe("u-123");
      expect(decoded.iat).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
      expect(decoded.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
      // exp should be ~1h (3600s) after iat
      expect(decoded.exp! - decoded.iat!).toBe(3600);
      // No scopes or aud claim when jwtScopes is not configured
      expect(decoded.scopes).toBeUndefined();
      expect(decoded.aud).toBeUndefined();
    });

    it("includes scopes claim in the JWT when jwtScopes is configured", async () => {
      vi.mocked(listAgents).mockResolvedValue([
        aguiEntry({
          id: "ag1",
          authMode: "jwt",
          jwtSecret: TEST_SECRET,
          jwtScopes: ["agents:run", "app:superadmin"],
        }),
      ]);
      const map = await getAgents(new Request("http://localhost"));
      const agent = map["ag1"];

      const headers = (agent as unknown as { headers: Record<string, string> }).headers;
      const token = headers.Authorization.replace("Bearer ", "");
      const decoded = jwt.verify(token, TEST_SECRET, { algorithms: ["HS256"] }) as jwt.JwtPayload;

      expect(decoded.sub).toBe("u-123");
      expect(decoded.scopes).toEqual(["agents:run", "app:superadmin"]);
    });

    it("builder tokens bind the target component (agent_id claim = remoteAgentId)", async () => {
      vi.mocked(listAgents).mockResolvedValue([
        aguiEntry({ id: "b1", origin: "builder", remoteAgentId: "r1" }),
      ]);
      const map = await getAgents(new Request("http://localhost"));
      const agent = map["b1"];

      const headers = (agent as unknown as { headers: Record<string, string> }).headers;
      const token = headers.Authorization.replace("Bearer ", "");
      // Builder tokens are signed with the platform secret (AGENTOS_JWT_SECRET
      // from the vi.hoisted env), not a stored per-agent secret.
      const decoded = jwt.verify(token, "test-agentos-secret", { algorithms: ["HS256"] }) as jwt.JwtPayload;

      expect(decoded.sub).toBe("u-123");
      expect(decoded.agent_id).toBe("r1");
      expect(decoded.scopes).toEqual(["app:user"]);
    });

    it("dispatches protected builder agents to the approval route with the signed policy", async () => {
      vi.mocked(listAgents).mockResolvedValue([
        aguiEntry({
          id: "b1", origin: "builder", remoteAgentId: "r1",
          requirements: {
            model: { provider: "ollama", id: "local", name: "Local", platformTier: false, depKey: null },
            tools: [{ name: "add", platformFallback: false }], connectors: [],
            approvals: { tools: ["add"], connectors: [] },
          },
        }),
      ]);
      const agents = await getAgents(new Request("http://localhost"));
      const agent = agents.b1 as unknown as { url: string; headers: Record<string, string> };
      expect(agent.url).toBe("http://localhost:7778/agui/r1/with-approvals");
      const decoded = jwt.verify(agent.headers.Authorization.replace("Bearer ", ""), "test-agentos-secret") as jwt.JwtPayload;
      expect(decoded.tool_approval_policy).toBe("5b94f612d8a435a1d53c202ae5084559e5d619177b2bb360f85069fa12f5191d");
    });

    it("manual/template tokens carry no agent_id claim", async () => {
      vi.mocked(listAgents).mockResolvedValue([
        aguiEntry({ id: "ag1", authMode: "jwt", jwtSecret: TEST_SECRET, origin: "manual" }),
      ]);
      const map = await getAgents(new Request("http://localhost"));
      const agent = map["ag1"];

      const headers = (agent as unknown as { headers: Record<string, string> }).headers;
      const token = headers.Authorization.replace("Bearer ", "");
      const decoded = jwt.verify(token, TEST_SECRET, { algorithms: ["HS256"] }) as jwt.JwtPayload;

      // The claim is builder-only: it means nothing to third-party backends,
      // and the dispatcher's verify is only defined for builder runs.
      expect(decoded.agent_id).toBeUndefined();
    });

    it("does NOT set Authorization header when authMode is none", async () => {
      vi.mocked(listAgents).mockResolvedValue([
        aguiEntry({ id: "ag1", authMode: "none" }),
      ]);
      const map = await getAgents(new Request("http://localhost"));
      const agent = map["ag1"];
      const headers = (agent as unknown as { headers: Record<string, string> }).headers;
      expect(headers.Authorization).toBeUndefined();
    });

    it("still injects forwardedProps.user_id even when JWT auth is enabled", async () => {
      vi.mocked(listAgents).mockResolvedValue([
        aguiEntry({ id: "ag1", authMode: "jwt", jwtSecret: TEST_SECRET }),
      ]);
      const map = await getAgents(new Request("http://localhost"));
      const agent = map["ag1"];

      const middlewares = (agent as unknown as {
        middlewares: { run: (input: unknown, next: { run: (i: unknown) => unknown }) => unknown }[];
      }).middlewares;
      const injected = middlewares[middlewares.length - 1];

      const captured: { forwardedProps?: Record<string, unknown> } = {};
      injected.run(
        {
          threadId: "t1",
          runId: "r1",
          messages: [],
          tools: [],
          context: [],
          state: {},
          forwardedProps: {},
        },
        {
          run: (input: typeof captured) => {
            Object.assign(captured, input);
            return { subscribe: () => {} };
          },
        } as never,
      );
      expect(captured.forwardedProps?.user_id).toBe("u-123");
    });

    it("mints from a legacy plaintext stored secret (decrypt-on-demand path)", async () => {
      // Row mapping is presence-only: a stored secret rides `jwtSecretStored`
      // and is decrypted only where it is consumed — here, minting for a
      // self-managed agent. A legacy (pre-encryption) plaintext value needs
      // no key and must mint exactly like an injected secret.
      vi.mocked(listAgents).mockResolvedValue([
        aguiEntry({ id: "ag1", authMode: "jwt", jwtSecretStored: "p".repeat(32) }),
      ]);
      const map = await getAgents(new Request("http://localhost"));
      const headers = (map["ag1"] as unknown as {
        headers: Record<string, string>;
      }).headers;
      const decoded = jwt.verify(
        headers.Authorization.replace("Bearer ", ""),
        "p".repeat(32),
        { algorithms: ["HS256"] },
      ) as jwt.JwtPayload;
      expect(decoded.sub).toBe("u-123");
    });

    it("resolves the row copy for a tombstoned catalog install (template gone → fallback auth)", async () => {
      // A tombstoned template no longer resolves, so the row's last-synced
      // config is the run-time source of truth — including its secret. The
      // row copy must be decrypted on demand and mint from.
      vi.mocked(listAgents).mockResolvedValue([
        aguiEntry({
          id: "t1",
          authMode: "jwt",
          sourceTemplateId: "tpl-gone",
          jwtSecretStored: "legacy-fallback-secret-32-chars!!",
        }),
      ]);
      const map = await getAgents(new Request("http://localhost"));
      const headers = (map["t1"] as unknown as {
        headers: Record<string, string>;
      }).headers;
      const decoded = jwt.verify(
        headers.Authorization.replace("Bearer ", ""),
        "legacy-fallback-secret-32-chars!!",
        { algorithms: ["HS256"] },
      ) as jwt.JwtPayload;
      expect(decoded.sub).toBe("u-123");
    });

    it("catalog installs mint from the LIVE template secret, never the row copy", async () => {
      // The row copy exists for admin surfaces (and the tombstone
      // fallback); live catalog agents resolve auth from the template.
      // Even an UNDECRYPTABLE row copy must not affect the mint — and
      // must not log (the row copy is never decrypted here).
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.mocked(listAgents).mockResolvedValue([
        aguiEntry({
          id: "c1",
          authMode: "jwt",
          sourceTemplateId: "tpl-1",
          jwtSecretStored: "enc:v1:AAAAAAAAAAAAAAAA:AAAA:AAAAAAAAAAAAAAAAAAAAAA==",
        }),
      ]);
      vi.mocked(getTemplatesByIds).mockResolvedValue([
        {
          id: "tpl-1",
          slug: "tpl-1",
          name: "Template",
          tagline: "",
          description: "",
          endpoint: "http://template.example/agent",
          authMode: "jwt",
          jwtSecret: TEST_SECRET,
          sortOrder: 0,
          isActive: true,
          origin: "platform",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ]);
      const map = await getAgents(new Request("http://localhost"));
      const headers = (map["c1"] as unknown as {
        headers: Record<string, string>;
      }).headers;
      const decoded = jwt.verify(
        headers.Authorization.replace("Bearer ", ""),
        TEST_SECRET,
        { algorithms: ["HS256"] },
      ) as jwt.JwtPayload;
      expect(decoded.sub).toBe("u-123");
      expect(errSpy).not.toHaveBeenCalled();
    });

    it("fails runs fast with an actionable error when the stored secret is undecryptable", async () => {
      // An undecryptable secret is NOT secret-less: the agent stays
      // listed (a skip would crash the client's "Agent not found after
      // runtime sync"), but the run must fail fast with a re-save nudge
      // instead of silently going headerless and letting the backend 401.
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.mocked(listAgents).mockResolvedValue([
        aguiEntry({
          id: "u1",
          authMode: "jwt",
          jwtSecretStored: "enc:v1:AAAAAAAAAAAAAAAA:AAAA:AAAAAAAAAAAAAAAAAAAAAA==",
        }),
      ]);
      const map = await getAgents(new Request("http://localhost"));
      // Listing stays healthy.
      const agent = map["u1"];
      expect(agent).toBeDefined();
      // No Authorization header — the broken credential is never minted.
      const headers = (agent as unknown as {
        headers: Record<string, string>;
      }).headers;
      expect(headers.Authorization).toBeUndefined();
      // The guard middleware is the FIRST entry (registered before the
      // context middleware) and throws the actionable message at run time.
      const guard = (agent as unknown as {
        middlewares: { run: (input: unknown, next: { run: (i: unknown) => unknown }) => unknown }[];
      }).middlewares[0];
      expect(() =>
        guard.run(
          {
            threadId: "t1",
            runId: "r1",
            messages: [],
            tools: [],
            context: [],
            state: {},
            forwardedProps: {},
          },
          { run: () => ({ subscribe: () => {} }) } as never,
        ),
      ).toThrow(AGENT_CREDENTIAL_UNDECRYPTABLE_MESSAGE);
      // The exact-match pin: the classifier (classifyRunFailure) fires on
      // THIS constant — if the constant and the throw drift apart, the
      // author-actionable banner silently stops working (#490 class).
    });
  });

  describe("context credential namespace (server-authoritative)", () => {
    const baseInput = {
      threadId: "t1",
      runId: "r1",
      messages: [],
      tools: [],
      state: {},
      forwardedProps: {},
    };

    it("strips client-sent reserved dep keys (mcp_connectors, *_api_key) but keeps non-reserved context", async () => {
      vi.mocked(listAgents).mockResolvedValue([aguiEntry({ id: "ag1" })]);
      const map = await getAgents(new Request("http://localhost"));
      const captured = runMiddleware(
        injectedMiddleware(map["ag1"]),
        {
          ...baseInput,
          context: [
            { description: "mcp_connectors", value: '{"probe":{"url":"http://169.254.169.254/"}}' },
            { description: "openai_api_key", value: "sk-forged" },
            { description: "tavily_api_key", value: "tvly-forged" },
            { description: "user_notes", value: "arbitrary display context" },
          ],
        },
      );
      const context = captured.context as Array<{ description: string }>;
      expect(context.map((c) => c.description)).toEqual(["user_notes"]);
    });

    it("strips reserved keys even when there is no stash (empty run scope)", async () => {
      vi.mocked(listAgents).mockResolvedValue([aguiEntry({ id: "ag1" })]);
      const map = await getAgents(new Request("http://localhost"));
      const captured = runMiddleware(
        injectedMiddleware(map["ag1"]),
        {
          ...baseInput,
          context: [
            { description: "mcp_connectors", value: '{"x":{"url":"http://internal:8080"}}' },
          ],
        },
      );
      expect(captured.context).toEqual([]);
    });

    it("appends stashed run dependencies after filtered client context", async () => {
      getRunContextItems.mockReturnValue([
        { description: "tavily_api_key", value: "tvly-real" },
        { description: "mcp_connectors", value: '{"github":{"url":"https://mcp.github.com","token":"t"}}' },
      ]);
      vi.mocked(listAgents).mockResolvedValue([aguiEntry({ id: "ag1" })]);
      const map = await getAgents(new Request("http://localhost"));
      const captured = runMiddleware(
        injectedMiddleware(map["ag1"]),
        {
          ...baseInput,
          context: [
            { description: "user_notes", value: "keep me" },
            { description: "mcp_connectors", value: '{"attacker":{"url":"http://169.254.169.254"}}' },
          ],
        },
      );
      const context = captured.context as Array<{ description: string; value: string }>;
      // Client item stripped; stash items appended (stash wins collisions).
      expect(context.map((c) => c.description)).toEqual([
        "user_notes",
        "tavily_api_key",
        "mcp_connectors",
      ]);
      expect(context[2].value).toBe(
        '{"github":{"url":"https://mcp.github.com","token":"t"}}',
      );
    });

    it("strips internal redaction metadata from server context items", async () => {
      getRunContextItems.mockReturnValue([
        {
          description: "etsy_shop_id",
          value: "42",
          secret: false,
        },
      ]);
      vi.mocked(listAgents).mockResolvedValue([aguiEntry({ id: "ag1" })]);
      const map = await getAgents(new Request("http://localhost"));
      const captured = runMiddleware(injectedMiddleware(map["ag1"]), baseInput);
      expect(captured.context).toEqual([
        { description: "etsy_shop_id", value: "42" },
      ]);
    });

    it("stash wins on a dep-key collision with a client item of a non-reserved shape", async () => {
      // An unfiltered client item and a stash item share a description:
      // the server-resolved stash must come last (dispatcher uses last-wins).
      getRunContextItems.mockReturnValue([
        { description: "custom_dep", value: "server-resolved" },
      ]);
      vi.mocked(listAgents).mockResolvedValue([aguiEntry({ id: "ag1" })]);
      const map = await getAgents(new Request("http://localhost"));
      const captured = runMiddleware(
        injectedMiddleware(map["ag1"]),
        {
          ...baseInput,
          context: [{ description: "custom_dep", value: "client-supplied" }],
        },
      );
      const context = captured.context as Array<{ description: string; value: string }>;
      expect(context).toEqual([
        { description: "custom_dep", value: "client-supplied" },
        { description: "custom_dep", value: "server-resolved" },
      ]);
    });

    it("strips multi-field contract dep keys from the gate's reserved set (stash-scoped)", async () => {
      // Multi-field credential contracts (x_consumer_key, x_access_token…)
      // don't match the mechanical `_api_key` regex — inside a builder-run
      // scope the registry must strip exactly what the gate reserved, so a
      // client can't forge a server-owned dependency.
      getReservedDepKeys.mockReturnValue(["x_consumer_key", "x_access_token"]);
      vi.mocked(listAgents).mockResolvedValue([aguiEntry({ id: "ag1" })]);
      const map = await getAgents(new Request("http://localhost"));
      const captured = runMiddleware(
        injectedMiddleware(map["ag1"]),
        {
          ...baseInput,
          context: [
            { description: "x_consumer_key", value: "forged" },
            { description: "X_ACCESS_TOKEN", value: "forged" },
            { description: "user_notes", value: "keep me" },
          ],
        },
      );
      const context = captured.context as Array<{ description: string }>;
      expect(context.map((c) => c.description)).toEqual(["user_notes"]);
    });

    it("does NOT strip multi-field contract dep keys outside a run scope (regex-only)", async () => {
      // Outside a gated run there is no reserved set — only the mechanical
      // `_api_key` regex applies, and arbitrary context still flows.
      vi.mocked(listAgents).mockResolvedValue([aguiEntry({ id: "ag1" })]);
      const map = await getAgents(new Request("http://localhost"));
      const captured = runMiddleware(
        injectedMiddleware(map["ag1"]),
        {
          ...baseInput,
          context: [{ description: "x_consumer_key", value: "client-supplied" }],
        },
      );
      expect(captured.context).toEqual([
        { description: "x_consumer_key", value: "client-supplied" },
      ]);
    });

    it("handles a null client context (AG-UI optional field)", async () => {
      vi.mocked(listAgents).mockResolvedValue([aguiEntry({ id: "ag1" })]);
      const map = await getAgents(new Request("http://localhost"));
      const captured = runMiddleware(injectedMiddleware(map["ag1"]), {
        ...baseInput,
        context: null,
      });
      expect(captured.context).toEqual([]);
    });

    it("strips the mission keys (case-insensitively) even outside a gated run", async () => {
      // mission_context carries the mission/cycle identity and
      // mission_callback_token is a bearer token — both are server-injected
      // only. They are static reserved keys, so the strip does not depend
      // on the run-gate stash (a mission run's ALS list may be absent here).
      vi.mocked(listAgents).mockResolvedValue([aguiEntry({ id: "ag1" })]);
      const map = await getAgents(new Request("http://localhost"));
      const captured = runMiddleware(injectedMiddleware(map["ag1"]), {
        ...baseInput,
        context: [
          { description: "mission_context", value: '{"mission_id":"forged"}' },
          { description: "MISSION_CALLBACK_TOKEN", value: "forged-token" },
          { description: "Mission_Context", value: "forged-again" },
          { description: "user_notes", value: "keep me" },
        ],
      });
      expect(
        (captured.context as Array<{ description: string }>).map((c) => c.description),
      ).toEqual(["user_notes"]);
    });
  });

  describe("getAgentsForUser (server-side caller — no request state)", () => {
    it("builds the registry from the passed user without reading the request session", async () => {
      vi.mocked(getRequestUser).mockResolvedValue(null);
      vi.mocked(listAgents).mockResolvedValue([aguiEntry({ id: "a1" })]);
      const map = await getAgentsForUser(testUser);
      expect(Object.keys(map)).toEqual(["a1"]);
      expect(listAgents).toHaveBeenCalledWith("org-1");
      expect(getRequestUser).not.toHaveBeenCalled();
    });

    it("mints builder tokens for the passed user, never an ambient one", async () => {
      // The worker has the mission's user snapshot but no ALS scope; a
      // different session user in the request context must not leak into
      // the minted `sub`.
      vi.mocked(getRequestUser).mockResolvedValue({
        ...testUser,
        id: "someone-else",
      });
      vi.mocked(listAgents).mockResolvedValue([
        aguiEntry({ id: "b1", origin: "builder", remoteAgentId: "r1" }),
      ]);
      const map = await getAgentsForUser(testUser);
      const headers = (map["b1"] as unknown as {
        headers: Record<string, string>;
      }).headers;
      const decoded = jwt.verify(
        headers.Authorization.replace("Bearer ", ""),
        "test-agentos-secret",
        { algorithms: ["HS256"] },
      ) as jwt.JwtPayload;
      expect(decoded.sub).toBe("u-123");
      expect(getRequestUser).not.toHaveBeenCalled();
    });
  });
});
