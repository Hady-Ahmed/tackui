import { describe, it, expect, beforeEach, vi } from "vitest";

// The CopilotKit runtime is a third-party integration — stubbed so the
// route module boots without it. The inner handler never runs meaningfully
// in these tests: they exercise the gating wrapper AROUND it.
// runtimeCapture records the constructor options: the identifyUser wiring
// (runtime v2's thread-list gate) is tested against the captured callback.
const runtimeCapture = vi.hoisted(() => ({ options: undefined as unknown }));
vi.mock("@copilotkit/runtime/v2", () => ({
  CopilotRuntime: class {
    constructor(opts: unknown) {
      runtimeCapture.options = opts; // construction-only mock — the tests never drive the runtime
    }
  },
  createCopilotRuntimeHandler: vi.fn(() => () => new Response("ok")),
}));

// The mission-thread guard is the subject of a separate suite; these tests
// only need the runtime wrapper to see a non-mission thread.
vi.mock("@/lib/missions/thread-guard", () => ({
  missionRunThreadResponse: vi.fn().mockResolvedValue(null),
}));

// Third-party/auth seams the route touches at import or per request.
vi.mock("@/lib/agents/registry", () => ({ getAgents: vi.fn().mockResolvedValue({}) }));
vi.mock("@/lib/agents/runner-instance", () => ({ runner: {} }));
vi.mock("@/lib/auth/auth", () => ({ isAuthDisabled: vi.fn().mockReturnValue(false) }));
vi.mock("@/lib/config/saas", () => ({ SAAS_MODE: true }));
vi.mock("@/lib/auth/context", () => ({
  getRequestUser: vi.fn(),
  getSyntheticAdmin: vi.fn(),
}));
vi.mock("@/lib/auth/request-context", () => ({
  getRunnerUser: vi.fn(),
  runWithUserAsync: vi.fn(async (_u: unknown, fn: () => Promise<Response>) => fn()),
  // Signature matches the route's call: (user, contextItems, reservedDepKeys, fn).
  // The reservedDepKeys param MUST stay in the list — the first test that
  // passes context items would otherwise invoke the array as a function.
  runWithRunnerContext: vi.fn(
    async (_u: unknown, _c: unknown, _k: unknown, fn: () => Promise<Response>) => fn(),
  ),
}));
vi.mock("@/lib/ratelimit/stream-wrap", () => ({
  wrapStreamWithRelease: vi.fn((res: Response) => res),
}));

// The rate limiter: checkUserLimit allows; acquireConcurrent hands out a
// tracked release per test. The limiter itself is tested in lib/ratelimit/.
vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
  acquireConcurrent: vi.fn(),
}));

// Plan enforcement: default allow. Tested in lib/plans/enforcement.test.ts.
vi.mock("@/lib/plans/enforcement", () => ({
  getEnforcementLimits: vi
    .fn()
    .mockResolvedValue({ plan: "free", limits: { runsPerMinute: 10, concurrentRuns: 1 } }),
  checkCatalogRunGates: vi.fn().mockResolvedValue(null),
}));

// The builder gate is the subject under test here — configured per test.
vi.mock("@/lib/agents/run-gate", () => ({
  emptyBuilderRunResolution: vi.fn(() => ({
    response: null,
    contextItems: [],
    platformKeyRun: false,
    reservedDepKeys: [],
  })),
  checkBuilderRunGate: vi.fn(),
  consumeBuilderRunQuota: vi.fn(),
}));

vi.mock("@/lib/agents/direct-chat-gate", () => ({ checkDirectChatRun: vi.fn() }));
vi.mock("@/lib/ratelimit/free-router-quota", () => ({
  consumeFreeRouterQuota: vi.fn(),
}));

import { POST } from "./route";
import { checkDirectChatRun } from "@/lib/agents/direct-chat-gate";
import { consumeFreeRouterQuota } from "@/lib/ratelimit/free-router-quota";
import { DIRECT_CHAT_ID, DIRECT_CHAT_KEY_REQUIRED } from "@/lib/agents/direct-chat";
import { NextResponse } from "next/server";
import { getRequestUser, getSyntheticAdmin } from "@/lib/auth/context";
import { isAuthDisabled } from "@/lib/auth/auth";
import { acquireConcurrent, checkUserLimit } from "@/lib/ratelimit/middleware";
import { wrapStreamWithRelease } from "@/lib/ratelimit/stream-wrap";
import { checkBuilderRunGate, consumeBuilderRunQuota } from "@/lib/agents/run-gate";
import { missionRunThreadResponse } from "@/lib/missions/thread-guard";
import {
  getRunnerUser,
  runWithRunnerContext,
  runWithUserAsync,
} from "@/lib/auth/request-context";
import type { BuilderRunResolution } from "@/lib/agents/run-gate";
import { TEXT_LIMIT } from "@/lib/log/error";

const USER = {
  id: "user-1",
  role: "member",
  name: "Test User",
  email: "test@example.com",
  orgId: "org-1",
};
const RUN_URL = "http://localhost:3000/api/copilotkit/agent/test-agent/run";

function resolution(overrides: Partial<BuilderRunResolution> = {}): BuilderRunResolution {
  return {
    response: null,
    contextItems: [],
    platformKeyRun: false,
    reservedDepKeys: [],
    blockers: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getRequestUser).mockResolvedValue(USER);
  vi.mocked(checkBuilderRunGate).mockResolvedValue(resolution());
  vi.mocked(consumeBuilderRunQuota).mockResolvedValue(null);
});

describe("copilotkit route — direct chat gate wiring", () => {
  const directRun = () => new Request(`http://localhost:3000/api/copilotkit/agent/${DIRECT_CHAT_ID}/run`, {
    method: "POST",
  });

  it("refuses a run before starting it when the provider key is missing", async () => {
    vi.mocked(checkDirectChatRun).mockResolvedValue(resolution({
      response: NextResponse.json({ code: DIRECT_CHAT_KEY_REQUIRED }, { status: 402 }),
    }));

    const response = await POST(directRun());

    expect(response.status).toBe(402);
    expect(checkDirectChatRun).toHaveBeenCalledWith(USER, expect.any(Request));
    expect(checkBuilderRunGate).not.toHaveBeenCalled();
    expect(acquireConcurrent).not.toHaveBeenCalled();
    expect(runWithRunnerContext).not.toHaveBeenCalled();
  });

  it("charges the shared router quota after acquiring concurrency and releases the slot if exhausted", async () => {
    const release = vi.fn();
    vi.mocked(checkDirectChatRun).mockResolvedValue(resolution({ freeRouterRun: true }));
    vi.mocked(acquireConcurrent).mockReturnValue(release);
    vi.mocked(consumeFreeRouterQuota).mockReturnValue(NextResponse.json({}, { status: 429 }));

    expect((await POST(directRun())).status).toBe(429);
    expect(consumeFreeRouterQuota).toHaveBeenCalledWith(USER.id);
    expect(acquireConcurrent).toHaveBeenCalledBefore(vi.mocked(consumeFreeRouterQuota));
    expect(release).toHaveBeenCalledOnce();
    expect(consumeBuilderRunQuota).not.toHaveBeenCalled();
    expect(runWithRunnerContext).not.toHaveBeenCalled();
  });

  it("runs through the normal limits and delivers only the resolved context", async () => {
    const contextItems = [{ description: "openai_api_key", value: "saved-key" }];
    const reservedDepKeys = ["openai_api_key"];
    vi.mocked(checkDirectChatRun).mockResolvedValue(resolution({ contextItems, reservedDepKeys }));
    vi.mocked(acquireConcurrent).mockReturnValue(vi.fn<() => void>());

    expect((await POST(directRun())).status).toBe(200);
    expect(checkUserLimit).toHaveBeenCalledWith(USER.id, "copilotkit", { max: 10 });
    expect(runWithRunnerContext).toHaveBeenCalledWith(USER, contextItems, reservedDepKeys, expect.any(Function));
    expect(consumeBuilderRunQuota).toHaveBeenCalledWith(USER, false);
  });
});

describe("copilotkit route — builder run gate wiring", () => {
  it("releases the concurrent slot when the platform-key quota refuses (402)", async () => {
    // The invariant this pins: a quota 402 comes AFTER the slot was
    // acquired, so the route must give the slot back — otherwise a user
    // at their concurrent cap who fires a platform-key run loses a daily
    // run without any run happening.
    const release = vi.fn();
    vi.mocked(acquireConcurrent).mockReturnValue(release);
    vi.mocked(checkBuilderRunGate).mockResolvedValue(resolution({ platformKeyRun: true }));
    vi.mocked(consumeBuilderRunQuota).mockResolvedValue(
      NextResponse.json({ error: "quota" }, { status: 402 }),
    );

    const res = await POST(new Request(RUN_URL, { method: "POST" }));

    expect(res.status).toBe(402);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("never acquires a concurrent slot for a gate-refused run", async () => {
    // Phase ordering: the gate phase (402s for unsatisfiable requirements)
    // runs BEFORE slot acquisition — a refused run must hold nothing.
    vi.mocked(checkBuilderRunGate).mockResolvedValue(
      resolution({ response: NextResponse.json({ error: "gated" }, { status: 402 }) }),
    );

    const res = await POST(new Request(RUN_URL, { method: "POST" }));

    expect(res.status).toBe(402);
    expect(acquireConcurrent).not.toHaveBeenCalled();
  });

  it("never pushes per-run dependencies for a gate-refused run (guard before push)", async () => {
    // Phase ordering, credential half: the per-run dependency stash is
    // created inside runWithRunnerContext — a gate-refused run must never
    // reach it, otherwise the registry middleware could deliver resolved
    // credentials for a run the gate already refused.
    vi.mocked(checkBuilderRunGate).mockResolvedValue(
      resolution({
        response: NextResponse.json({ error: "gated" }, { status: 402 }),
        contextItems: [{ description: "tavily_api_key", value: "tvly-secret" }],
        reservedDepKeys: ["tavily_api_key"],
      }),
    );

    const res = await POST(new Request(RUN_URL, { method: "POST" }));

    expect(res.status).toBe(402);
    expect(runWithRunnerContext).not.toHaveBeenCalled();
    expect(consumeBuilderRunQuota).not.toHaveBeenCalled();
  });

  it("leaves the slot to the stream wrapper on the happy path", async () => {
    // On success the slot is released when the SSE stream closes
    // (wrapStreamWithRelease), NOT synchronously — releasing here would
    // admit a concurrent run beyond the cap. The release simply must not
    // have been called by the time the response returns.
    const release = vi.fn();
    vi.mocked(acquireConcurrent).mockReturnValue(release);
    vi.mocked(checkBuilderRunGate).mockResolvedValue(resolution({ platformKeyRun: true }));
    vi.mocked(consumeBuilderRunQuota).mockResolvedValue(null);

    const res = await POST(new Request(RUN_URL, { method: "POST" }));

    expect(res.status).toBe(200);
    // And the slot genuinely moved to the stream wrapper: the response
    // body must be wrapped so a client disconnect / cancel closes the
    // stream and decrements the concurrent counter (otherwise an
    // abandoned stream would leak the slot for the whole cap window).
    expect(wrapStreamWithRelease).toHaveBeenCalledWith(res, release);
    expect(release).not.toHaveBeenCalled();
  });

  it("releases the slot when the quota check itself throws", async () => {
    // consumeBuilderRunQuota does a DB round-trip AFTER the slot was
    // acquired — a throw there must not leak the slot to the watchdog.
    const release = vi.fn();
    vi.mocked(acquireConcurrent).mockReturnValue(release);
    vi.mocked(checkBuilderRunGate).mockResolvedValue(resolution({ platformKeyRun: true }));
    vi.mocked(consumeBuilderRunQuota).mockRejectedValue(new Error("db down"));

    await expect(POST(new Request(RUN_URL, { method: "POST" }))).rejects.toThrow(
      "db down",
    );
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("routes a gated builder run with an EMPTY stash through the runner context (exact-set strip applies even with nothing delivered)", async () => {
    // Keyless model, no keyed tools → no contextItems, but the run is
    // still gated: the registry must strip any client-supplied reserved
    // dep keys (e.g. a forged ollama_api_key), which only the
    // runner-context path guarantees. Keying this selection on
    // contextItems.length would silently drop the strip.
    vi.mocked(checkBuilderRunGate).mockResolvedValue(
      resolution({ contextItems: [], reservedDepKeys: ["mcp_connectors", "ollama_api_key"] }),
    );

    await POST(new Request(RUN_URL, { method: "POST" }));

    expect(runWithRunnerContext).toHaveBeenCalledTimes(1);
    expect(runWithUserAsync).not.toHaveBeenCalled();
  });

  it("routes a non-builder run through the plain user context", async () => {
    // emptyBuilderRunResolution (no reservedDepKeys) — no gate, no stash,
    // no strip needed.
    vi.mocked(checkBuilderRunGate).mockResolvedValue(
      resolution({ reservedDepKeys: [] }),
    );

    await POST(new Request(RUN_URL, { method: "POST" }));

    expect(runWithUserAsync).toHaveBeenCalledTimes(1);
    expect(runWithRunnerContext).not.toHaveBeenCalled();
  });
});

describe("copilotkit route — solo mode (self-host)", () => {
  it("applies the builder gate and delivers deps WITHOUT any rate limiting or slot acquisition", async () => {
    vi.mocked(isAuthDisabled).mockReturnValue(true);
    const synthetic = { ...USER, id: "synthetic-admin", orgId: "solo-org" };
    vi.mocked(getSyntheticAdmin).mockResolvedValue(synthetic);
    vi.mocked(checkBuilderRunGate).mockResolvedValue(
      resolution({
        contextItems: [{ description: "openai_api_key", value: "sk-test" }],
        reservedDepKeys: ["mcp_connectors", "openai_api_key"],
      }),
    );

    const res = await POST(new Request(RUN_URL, { method: "POST" }));

    expect(res.status).toBe(200);
    // The member path is skipped entirely — no auth lookup, no limits.
    expect(getRequestUser).not.toHaveBeenCalled();
    expect(acquireConcurrent).not.toHaveBeenCalled();
    // But the builder gate and dependency delivery still run, keyed on
    // the synthetic user.
    expect(checkBuilderRunGate).toHaveBeenCalledWith(synthetic, "test-agent");
    expect(runWithRunnerContext).toHaveBeenCalledTimes(1);
  });

  it("returns a gate refusal for a tombstoned catalog agent", async () => {
    vi.mocked(isAuthDisabled).mockReturnValue(true);
    const synthetic = { ...USER, id: "synthetic-admin", orgId: "solo-org" };
    vi.mocked(getSyntheticAdmin).mockResolvedValue(synthetic);
    const { checkCatalogRunGates } = await import("@/lib/plans/enforcement");
    vi.mocked(checkCatalogRunGates).mockResolvedValue(
      NextResponse.json({ error: "gated" }, { status: 410 }),
    );

    const res = await POST(new Request(RUN_URL, { method: "POST" }));

    expect(res.status).toBe(410);
    expect(checkBuilderRunGate).not.toHaveBeenCalled();
  });
});

describe("copilotkit route — mission thread guard", () => {
  it("returns 409 before the rate limit and the inner handler for a mission thread", async () => {
    vi.mocked(missionRunThreadResponse).mockResolvedValueOnce(
      NextResponse.json(
        { error: "mission thread", code: "MISSION_THREAD" },
        { status: 409 },
      ),
    );

    const res = await POST(
      new Request(RUN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threadId: "mission-thread-1" }),
      }),
    );

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({ code: "MISSION_THREAD" });
    expect(vi.mocked(checkUserLimit)).not.toHaveBeenCalled();
    expect(vi.mocked(acquireConcurrent)).not.toHaveBeenCalled();
  });
});

describe("copilotkit route — run-shaped path fails closed", () => {
  beforeEach(async () => {
    // An earlier test pins a 410 implementation on this mock — reset it
    // so these tests exercise the path-classification layer only.
    const { checkCatalogRunGates } = await import("@/lib/plans/enforcement");
    vi.mocked(checkCatalogRunGates).mockResolvedValue(null);
    // Same leak discipline as the suggest describe: the solo-mode describe
    // pins isAuthDisabled→true and clearAllMocks keeps implementations —
    // these paths must exercise member (SaaS-mode) gate wiring.
    vi.mocked(isAuthDisabled).mockReturnValue(false);
  });

  it("404s a POST to /agent/<id>/run/<extra> before the inner handler", async () => {
    const res = await POST(
      new Request("http://localhost:3000/api/copilotkit/agent/test-agent/run/extra", {
        method: "POST",
        body: JSON.stringify({}),
      }),
    );
    expect(res.status).toBe(404);
    expect(checkBuilderRunGate).not.toHaveBeenCalled();
  });

  it("404s POST /agent/<id>/run/connect (run-shape outranks control classification)", async () => {
    // `/run/connect` collides with the substring-based control-path check:
    // classified as control it would skip the fail-closed 404, every gate,
    // and the rate limit before reaching the inner handler. Run-shape must
    // win — the path is still a run request, and a run with a trailing
    // segment fails closed.
    const res = await POST(
      new Request("http://localhost:3000/api/copilotkit/agent/test-agent/run/connect", {
        method: "POST",
        body: JSON.stringify({}),
      }),
    );
    expect(res.status).toBe(404);
    expect(checkBuilderRunGate).not.toHaveBeenCalled();
  });

  it("sends a stray-% run path through the gates (URL sanitizes %% to %25)", async () => {
    // The WHATWG URL class normalizes an invalid "%" to "%25" at parse
    // time, so a "malformed" agent id always decodes by the time it
    // reaches the handler — no URIError, no gate skip. The request must
    // flow through the normal gate path, not die in a 404.
    await POST(
      new Request("http://localhost:3000/api/copilotkit/agent/%25%25/run", {
        method: "POST",
        body: JSON.stringify({}),
      }),
    );
    expect(checkBuilderRunGate).toHaveBeenCalledTimes(1);
  });

  it("does not 404 a well-formed run path", async () => {
    const res = await POST(
      new Request(RUN_URL, { method: "POST", body: JSON.stringify({}) }),
    );
    expect(res.status).not.toBe(404);
  });
});

describe("copilotkit route — suggest path is gated like a run", () => {
  beforeEach(async () => {
    // The solo describe above pins isAuthDisabled→true and a 410 on the
    // catalog gate — clearAllMocks keeps implementations, so both are
    // reset here for the member-path (SaaS-mode) behavior under test.
    vi.mocked(isAuthDisabled).mockReturnValue(false);
    const { checkCatalogRunGates } = await import("@/lib/plans/enforcement");
    vi.mocked(checkCatalogRunGates).mockResolvedValue(null);
  });

  // CopilotKit's runtime exposes POST /agent/:id/suggest as a stateless
  // suggestion run that executes the provider agent DIRECTLY. Before the
  // (run|suggest) attribution, a suggest request was classified as a run
  // for rate limiting but skipped every gate (runAgentIdFromPath only
  // matched /run) — a real agent execution with no plan gate, no builder
  // gate, no credential requirements.
  it("applies the builder gate to POST /agent/<id>/suggest", async () => {
    await POST(
      new Request("http://localhost:3000/api/copilotkit/agent/test-agent/suggest", {
        method: "POST",
        body: JSON.stringify({}),
      }),
    );
    expect(checkBuilderRunGate).toHaveBeenCalledTimes(1);
    expect(checkBuilderRunGate).toHaveBeenCalledWith(USER, "test-agent");
  });

  it("returns a gate refusal for a suggest path instead of running ungated", async () => {
    vi.mocked(checkBuilderRunGate).mockResolvedValue(
      resolution({ response: NextResponse.json({ error: "gated" }, { status: 402 }) }),
    );

    const res = await POST(
      new Request("http://localhost:3000/api/copilotkit/agent/test-agent/suggest", {
        method: "POST",
        body: JSON.stringify({}),
      }),
    );

    expect(res.status).toBe(402);
  });

  it("404s a suggest path with trailing segments before the inner handler", async () => {
    const res = await POST(
      new Request("http://localhost:3000/api/copilotkit/agent/test-agent/suggest/extra", {
        method: "POST",
        body: JSON.stringify({}),
      }),
    );
    expect(res.status).toBe(404);
    expect(checkBuilderRunGate).not.toHaveBeenCalled();
  });
});

describe("copilotkit route — duplicate-slash run paths normalize into the gates", () => {
  beforeEach(async () => {
    // Same leak discipline as the suggest describe above.
    vi.mocked(isAuthDisabled).mockReturnValue(false);
    const { checkCatalogRunGates } = await import("@/lib/plans/enforcement");
    vi.mocked(checkCatalogRunGates).mockResolvedValue(null);
  });

  // A `//run` path slipped past the gate regex (`[^/]+` can't match the
  // empty segment between the double slashes) while still reaching the
  // inner handler — the agent ran with every gate skipped. The handler
  // now collapses duplicate slashes before attribution.
  it("gates POST /agent/<id>//run instead of skipping attribution", async () => {
    await POST(
      new Request("http://localhost:3000/api/copilotkit/agent/test-agent//run", {
        method: "POST",
        body: JSON.stringify({}),
      }),
    );
    expect(checkBuilderRunGate).toHaveBeenCalledTimes(1);
    expect(checkBuilderRunGate).toHaveBeenCalledWith(USER, "test-agent");
  });

  it("404s a //run path with trailing segments (still fail-closed)", async () => {
    const res = await POST(
      new Request("http://localhost:3000/api/copilotkit/agent/test-agent//run/extra", {
        method: "POST",
        body: JSON.stringify({}),
      }),
    );
    expect(res.status).toBe(404);
    expect(checkBuilderRunGate).not.toHaveBeenCalled();
  });
});

describe("copilotkit route — /threads/clear refusal + run-classification exemptions", () => {
  beforeEach(async () => {
    // Same leak discipline as the suggest describe above.
    vi.mocked(isAuthDisabled).mockReturnValue(false);
    const { checkCatalogRunGates } = await import("@/lib/plans/enforcement");
    vi.mocked(checkCatalogRunGates).mockResolvedValue(null);
  });

  // POST /threads/clear reaches the runner's clearThreads() — which
  // deletes EVERY tenant's runs/messages/state with no user filter. The
  // proxy route refuses it unconditionally, before auth and before any
  // rate-limit accounting. The inner handler only ever returns "ok" (200),
  // so a 403 body proves the short-circuit happened before dispatch.
  it("refuses POST /threads/clear with 403 before the inner handler", async () => {
    const res = await POST(
      new Request("http://localhost:3000/api/copilotkit/threads/clear", {
        method: "POST",
        body: JSON.stringify({}),
      }),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Not available" });
  });

  it("refuses the double-slash variant too (normalization happens before the guard)", async () => {
    // `/threads//clear` normalizes to `/threads/clear` — the guard must
    // still fire on the collapsed path, not be bypassed by the raw path
    // (the same normalization the run gates rely on).
    const res = await POST(
      new Request("http://localhost:3000/api/copilotkit/threads//clear", {
        method: "POST",
        body: JSON.stringify({}),
      }),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Not available" });
  });

  it("refuses the percent-encoded variant too (the guard decodes before matching)", async () => {
    // `/threads/%63lear` percent-encodes the leading "c" — a literal
    // `endsWith("/threads/clear")` check misses it while the runtime's
    // own segment matching could still resolve it. The guard decodes the
    // (non-run-shaped) pathname before matching, so encoding cannot
    // smuggle the destructive endpoint past it.
    const res = await POST(
      new Request("http://localhost:3000/api/copilotkit/threads/%63lear", {
        method: "POST",
        body: JSON.stringify({}),
      }),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Not available" });
  });

  // Stopping a run at the concurrent cap must not 429: stop/connect are
  // classified as control requests, not runs — no per-minute limit, no
  // concurrent slot. (If they were misclassified, an at-cap user's stop
  // would try to acquire a 4th slot and the run would become unstoppable.)
  it("stop and connect paths skip the rate limit and the concurrent slot", async () => {
    vi.mocked(acquireConcurrent).mockReturnValue(() => {});

    const stopRes = await POST(
      new Request("http://localhost:3000/api/copilotkit/agent/test-agent/stop/t-1", {
        method: "POST",
        body: JSON.stringify({}),
      }),
    );
    const connectRes = await POST(
      new Request("http://localhost:3000/api/copilotkit/agent/test-agent/connect", {
        method: "POST",
        body: JSON.stringify({}),
      }),
    );

    expect(stopRes.status).toBe(200);
    expect(connectRes.status).toBe(200);
    expect(checkUserLimit).not.toHaveBeenCalled();
    expect(acquireConcurrent).not.toHaveBeenCalled();
  });

  it("a plain run on the same URL shape still consumes the limit + slot (contrast pin)", async () => {
    vi.mocked(acquireConcurrent).mockReturnValue(() => {});

    await POST(new Request(RUN_URL, { method: "POST", body: JSON.stringify({}) }));

    expect(checkUserLimit).toHaveBeenCalledTimes(1);
    expect(acquireConcurrent).toHaveBeenCalledTimes(1);
  });
});

describe("copilotkit route — runtime identifyUser wiring", () => {
  // Runtime v2 gates the local thread LIST route behind caller identity:
  // without identifyUser the /info capability says list:false and the
  // client's useThreads() never fetches (the 1.84 E2E sidebar regression).
  // These tests pin the wiring against the captured constructor options.
  interface IdentifyUser {
    (): Promise<{ id: string; name: string }>;
  }
  function identifyUser(): IdentifyUser {
    const opts = runtimeCapture.options as { identifyUser?: IdentifyUser } | undefined;
    const identify = opts?.identifyUser;
    expect(identify, "CopilotRuntime must be constructed with identifyUser").toBeTypeOf(
      "function",
    );
    return identify as IdentifyUser;
  }

  it("resolves the caller from the ALS request user", async () => {
    vi.mocked(getRunnerUser).mockReturnValue(USER);
    await expect(identifyUser()()).resolves.toEqual({
      id: USER.id,
      name: USER.name,
    });
  });

  it("fails closed when no request user is stamped in the context", async () => {
    vi.mocked(getRunnerUser).mockReturnValue(null);
    await expect(identifyUser()()).rejects.toThrow(/no request user in context/);
  });
});

describe("copilotkit route — handler-error log bounding", () => {
  beforeEach(() => {
    // Leak discipline: earlier describes pin isAuthDisabled→true and
    // clearAllMocks keeps implementations — this path must exercise the
    // member (SaaS-mode) branch.
    vi.mocked(isAuthDisabled).mockReturnValue(false);
  });

  it("the handler-error log bounds the client-controlled url (#364)", async () => {
    // request.url is fully client-controlled (path + query): any request
    // with an arbitrarily long URL/query that fails inside the handler
    // lands it verbatim in the log payload. The logged rendering is
    // bounded head-kept; method stays the constant-safe literal, and the
    // thrown error still propagates (the rethrow is unchanged).
    vi
      .mocked(getRequestUser)
      .mockRejectedValue(new Error("session lookup failed"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const longUrl =
      "http://localhost:3000/api/copilotkit/agent/test-agent/run?pad=" +
      "a".repeat(600) +
      "TAIL-SENTINEL";
    await expect(
      POST(new Request(longUrl, { method: "POST" })),
    ).rejects.toThrow("session lookup failed");
    const payload = errSpy.mock.calls[0]?.[1] as {
      method: string;
      url: string;
    };
    expect(payload.method).toBe("POST");
    expect(payload.url).toBe(longUrl.slice(0, TEXT_LIMIT));
    expect(payload.url).not.toContain("TAIL-SENTINEL");
    errSpy.mockRestore();
  });
});
