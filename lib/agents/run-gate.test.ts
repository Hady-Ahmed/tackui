import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";

import jwt from "jsonwebtoken";
import { DATA_SOURCE_DEP } from "@/lib/data-sources/contract";
import { FREE_ROUTER_DEP_KEY, FREE_ROUTER_MODEL } from "./free-router";

const deployment = vi.hoisted(() => ({ freeKey: "", secret: "synthetic-test-agentos-secret" }));
vi.mock("@/lib/config/agentos", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/config/agentos")>(),
  get AGENTOS_JWT_SECRET() { return deployment.secret; },
  get DIRECT_CHAT_OPENROUTER_API_KEY() { return deployment.freeKey; },
}));

// Mock the stores the run gate reads so the gate logic is tested in
// isolation (the stores have their own suites).
const mockGetAgent = vi.fn();
const mockLoadSource = vi.fn();
vi.mock("@/lib/data-sources/store", () => ({ loadDataSource: (...args: unknown[]) => mockLoadSource(...args) }));
vi.mock("@/lib/agents/agent-store", () => ({
  getAgent: (...a: unknown[]) => mockGetAgent(...a),
}));

const mockGetCredentialSecrets = vi.fn();
vi.mock("@/lib/credentials/credential-store", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/credentials/credential-store")>();
  return {
    ...actual,
    getCredentialSecrets: (...a: unknown[]) =>
      mockGetCredentialSecrets(...a),
  };
});

const mockGetConnectorsByIds = vi.fn();
vi.mock("@/lib/connectors/connector-store", () => ({
  getConnectorsByIds: (...a: unknown[]) => mockGetConnectorsByIds(...a),
}));

const mockListApproved = vi.fn();
vi.mock("@/lib/connectors/approved-mcp", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/connectors/approved-mcp")>(),
  listApprovedMcpServers: () => mockListApproved(),
}));

// The connection resolver owns the OAuth row + token broker; its own suite
// covers those. Here it stands in for the deps the gate must pass through.
const mockResolveConnectionDeps = vi.fn();
vi.mock("@/lib/integrations/connections", () => ({
  resolveConnectionDeps: (...a: unknown[]) => mockResolveConnectionDeps(...a),
}));

const mockConsumeQuota = vi.fn();
vi.mock("@/lib/ratelimit/platform-quota", () => ({
  consumePlatformKeyQuota: (...a: unknown[]) => mockConsumeQuota(...a),
}));

const mockGetEnforcementLimits = vi.fn();
vi.mock("@/lib/plans/enforcement", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/plans/enforcement")>();
  return {
    ...actual,
    getEnforcementLimits: (...a: unknown[]) =>
      mockGetEnforcementLimits(...a),
  };
});

import type { AgentEntry } from "./agents.config";
import type { Connector } from "@/lib/connectors/connector-store";

// Imported at the top so the mock wiring applies; individual tests
// re-import under the right env via loadSaaS()/plain dynamic import.
void import("./run-gate");

function connectorFixture(
  name: string,
  token = "",
  overrides: Partial<Connector> = {},
): Connector {
  return {
    id: `conn-${name}`,
    orgId: "org-1",
    name,
    url: `https://mcp.example.com/${name}`,
    token,
    tokenUndecryptable: false,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function builderAgent(
  requirements: AgentEntry["requirements"],
): AgentEntry {
  return {
    id: "agent-1",
    name: "Builder agent",
    description: "",
    endpoint: "",
    orgId: "org-1",
    authMode: "jwt",
    origin: "builder",
    authorUserId: "user-1",
    remoteAgentId: "remote-1",
    requirements,
  };
}

const miniRequirements: NonNullable<AgentEntry["requirements"]> = {
  model: { provider: "openai", id: "gpt-4o-mini", platformTier: true, depKey: "openai_api_key", name: "OpenAIChat" },
  tools: [],
  connectors: [],
};

async function loadGate() {
  delete process.env.SAAS_MODE;
  vi.resetModules();
  return await import("./run-gate");
}

async function loadSaaSGate() {
  process.env.SAAS_MODE = "true";
  vi.resetModules();
  return await import("./run-gate");
}

describe("lib/agents/run-gate", () => {
  beforeEach(() => {
    deployment.freeKey = "";
    mockGetAgent.mockReset();
    mockLoadSource.mockReset();
    mockGetCredentialSecrets.mockReset();
    mockGetConnectorsByIds.mockReset();
    mockListApproved.mockReset().mockResolvedValue([]);
    mockResolveConnectionDeps.mockReset();
    mockConsumeQuota.mockReset();
    mockGetEnforcementLimits.mockReset();
    mockConsumeQuota.mockReturnValue({
      allowed: true,
      resetAt: Date.now() + 1000,
      used: 1,
    });
    mockGetEnforcementLimits.mockResolvedValue({
      plan: "free",
      limits: {
        maxAgents: 3,
        concurrentRuns: 1,
        runsPerMinute: 10,
        platformDailyQuota: 50,
        maxMembers: 1,
        canCreateOrg: false,
        label: "Free",
      },
    });
    // The runner's credentials: provider → named field map (migration 0014;
    // single-key providers carry exactly one "api_key" field).
    mockGetCredentialSecrets.mockResolvedValue({});
  });

  afterEach(() => {
    delete process.env.SAAS_MODE;
    vi.resetModules();
  });

  it("delivers a per-agent data source grant only for the active workspace", async () => {
    const { checkBuilderRunGate } = await loadGate();
    const user = { id: "user-1", orgId: "org-1", role: "user", name: "Runner", email: null };
    mockGetAgent.mockResolvedValue({ ...builderAgent(miniRequirements), dataSourceIds: ["source-1"] });
    mockGetCredentialSecrets.mockResolvedValue({ openai: { api_key: "model-key" } });
    mockLoadSource.mockResolvedValue({ id: "source-1", name: "Reporting", settings: {}, secret: "database-key", revision: 1 });
    const run = await checkBuilderRunGate(user, "agent-1");
    expect(mockLoadSource).toHaveBeenCalledWith("org-1", "source-1");
    expect(run.response).toBeNull();
    expect(run.reservedDepKeys).toContain(DATA_SOURCE_DEP);
    const token = run.contextItems.find((item) => item.description === DATA_SOURCE_DEP)?.value ?? "";
    const claims = jwt.verify(token, deployment.secret, { audience: "tackui-data-sources", subject: user.id });
    expect(claims).toMatchObject({
      agent_id: "remote-1", org_id: user.orgId, sources: [{ id: "source-1", name: "Reporting", secret: "database-key" }],
    });
    expect(claims).not.toHaveProperty("guides");

    const check = await checkBuilderRunGate(user, "agent-1", true);
    expect(check.contextItems.some((item) => item.description === DATA_SOURCE_DEP)).toBe(false);
    mockLoadSource.mockResolvedValue(null);
    const refused = await checkBuilderRunGate(user, "agent-1");
    expect(refused.response?.status).toBe(402);
    expect(refused.blockers).toMatchObject([{ code: "DATA_SOURCE_UNAVAILABLE" }]);
    expect(refused.contextItems).toEqual([]);
  });

  it("resolves only the attached sources and delivers their latest guides on each run", async () => {
    const { checkBuilderRunGate } = await loadGate();
    const user = { id: "user-1", orgId: "org-1", role: "user", name: "Runner", email: null };
    mockGetAgent.mockResolvedValue({ ...builderAgent(miniRequirements), dataSourceIds: ["source-1", "source-2"] });
    mockGetCredentialSecrets.mockResolvedValue({ openai: { api_key: "model-key" } });
    const base = { name: "Reporting", settings: {}, secret: "database-key", revision: 1 };
    const guide = { whenToUse: "Daily volumes", importantTables: "reporting.daily_production", definitionsAndCaveats: "Gas is in Mcf." };
    mockLoadSource.mockImplementation(async (_orgId: string, id: string) => ({
      ...base, id, guide: id === "source-2" ? null : guide,
    }));
    async function claimsForRun() {
      const run = await checkBuilderRunGate(user, "agent-1");
      return jwt.verify(run.contextItems.find((item) => item.description === DATA_SOURCE_DEP)?.value ?? "", deployment.secret);
    }
    expect(await claimsForRun()).toMatchObject({ guides: { "source-1": guide } });
    expect(mockLoadSource.mock.calls).toEqual([["org-1", "source-1"], ["org-1", "source-2"]]);
    guide.definitionsAndCaveats = "Validated through yesterday.";
    expect(await claimsForRun()).toMatchObject({ guides: { "source-1": guide } });
    mockGetAgent.mockResolvedValue({ ...builderAgent(miniRequirements), dataSourceIds: ["source-2"] });
    expect(await claimsForRun()).not.toHaveProperty("guides");
  });

  it("uses only the deployment key for builder and mission requirements with the exact free-router binding", async () => {
    const user = { id: "user-1", orgId: "org-1", role: "user", name: "Runner", email: null };
    const { resolveBuilderRequirements } = await loadGate();
    const requirements = {
      ...miniRequirements,
      model: { ...FREE_ROUTER_MODEL, platformTier: false, requiresKey: false, depKey: null, name: "TackUIFreeOpenRouter" },
    };
    mockGetCredentialSecrets.mockResolvedValue({ openrouter: { api_key: "personal-key" } });
    const disabled = await resolveBuilderRequirements(user, requirements);
    expect(disabled.blockers).toMatchObject([{ kind: "config", code: "FREE_ROUTER_UNAVAILABLE" }]);
    expect(disabled.contextItems).toEqual([]);

    deployment.freeKey = "deployment-key";
    const result = await resolveBuilderRequirements(user, requirements);
    expect(result).toMatchObject({
      blockers: [], freeRouterRun: true, platformKeyRun: false,
      contextItems: [{ description: FREE_ROUTER_DEP_KEY, value: "deployment-key" }],
    });
    expect(result.reservedDepKeys).toContain(FREE_ROUTER_DEP_KEY);

    const regular = await resolveBuilderRequirements(user, {
      ...requirements,
      model: { ...requirements.model, provider: "openrouter", requiresKey: true, depKey: "openrouter_api_key" },
    });
    expect(regular.freeRouterRun).toBeUndefined();
    expect(regular.contextItems).toEqual([{ description: "openrouter_api_key", value: "personal-key" }]);
  });

  it("uses the curated runtime ID directly and only injects the runner’s own token", async () => {
    const serverId = "87bf7551-2846-482e-8a7b-ebb899fb79aa";
    const id = `approved-${serverId}`;
    const provider = `mcp_${serverId}`;
    const user = { id: "user-1", orgId: "org-1", role: "user", name: "Runner", email: null };
    mockGetAgent.mockResolvedValue({
      ...builderAgent({
        ...miniRequirements,
        connectors: [{ id, name: "Document search", approvedMcp: { serverId, sourceConnectorId: "author-server" } }],
      }),
      sourceTemplateId: "listing",
    });
    const server = { id: serverId, name: "Document search", url: "https://docs.test/mcp", authMode: "none" };
    mockListApproved.mockResolvedValue([server]);
    mockGetCredentialSecrets.mockResolvedValue({ openai: { api_key: "model-key" } });
    const { checkBuilderRunGate } = await loadGate();

    const publicRun = await checkBuilderRunGate(user, "agent-1");
    expect(publicRun.blockers).toEqual([]);
    expect(publicRun.contextItems).toContainEqual({ description: "mcp_connectors", value: JSON.stringify({ [id]: { token: "" } }) });
    expect(mockGetConnectorsByIds).not.toHaveBeenCalled();

    mockListApproved.mockResolvedValue([{ ...server, authMode: "bearer" }]);
    mockGetCredentialSecrets.mockResolvedValue({});
    const blocked = await checkBuilderRunGate(user, "agent-1", true);
    expect(blocked.blockers).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "MODEL_KEY_MISSING" }),
      expect.objectContaining({ provider, providerLabel: "Document search", code: "APPROVED_MCP_TOKEN_MISSING" }),
    ]));
    expect(blocked.contextItems).toEqual([]);

    mockGetCredentialSecrets.mockResolvedValue({ openai: { api_key: "model-key" }, [provider]: { token: "runner-token" } });
    const ready = await checkBuilderRunGate(user, "agent-1");
    expect(ready.contextItems).toContainEqual({ description: "mcp_connectors", value: JSON.stringify({ [id]: { token: "runner-token" } }) });

    mockListApproved.mockResolvedValue([]);
    const revoked = await checkBuilderRunGate(user, "agent-1");
    expect(revoked.blockers).toEqual([expect.objectContaining({ code: "APPROVED_MCP_UNAVAILABLE" })]);
    expect(revoked.contextItems).toEqual([]);
  });

  it("returns the empty resolution for a non-builder agent", async () => {
    mockGetAgent.mockResolvedValue({ id: "agent-1", origin: "manual" });
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response).toBeNull();
    expect(result.contextItems).toEqual([]);
    expect(result.platformKeyRun).toBe(false);
    expect(mockGetCredentialSecrets).not.toHaveBeenCalled();
  });

  it("BLOCKS a builder agent whose requirements are absent (stale/unparseable snapshot — never runs ungated on the platform's env-key fallback)", async () => {
    // The fail-open regression this pins: a snapshot that fails the schema
    // comes back undefined from the store. The gate used to treat that as
    // "no requirements → nothing to check", the run proceeded with NO key
    // delivered, and the platform's env-key fallback spent the PLATFORM's
    // credential on a member run. Builder rows always carry requirements,
    // so undefined ⇔ stale — fail closed with the re-save instruction.
    mockGetAgent.mockResolvedValue(builderAgent(undefined));
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response).not.toBeNull();
    expect(result.response!.status).toBe(402);
    const body = await result.response!.json();
    expect(body.error).toMatch(/out of date/);
    expect(body.code).toBe("AGENT_REQUIREMENTS_MISSING");
    expect(result.contextItems).toEqual([]);
    expect(mockGetCredentialSecrets).not.toHaveBeenCalled();
  });

  it("returns the empty resolution when the agent does not exist", async () => {
    mockGetAgent.mockResolvedValue(null);
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response).toBeNull();
    expect(result.contextItems).toEqual([]);
  });

  it("does NOT 402 a keyless-provider model (requiresKey: false — the provider is excluded from the credentials catalog, so the requirement could never be satisfied)", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        model: { provider: "ollama", id: "llama3:8b", platformTier: false, requiresKey: false, depKey: null, name: "Ollama" },
        tools: [],
        connectors: [],
      }),
    );
    mockGetCredentialSecrets.mockResolvedValue({}); // no key saved — and none can be
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response).toBeNull();
    expect(result.contextItems).toEqual([]);
  });

  it("still 402s a keyed model when requiresKey is absent (undefined !== false)", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        model: { provider: "openai", id: "gpt-4o-mini", platformTier: false, depKey: "openai_api_key", name: "OpenAIChat" },
        tools: [],
        connectors: [],
      }),
    );
    mockGetCredentialSecrets.mockResolvedValue({});
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response?.status).toBe(402);
  });

  it("TIER DORMANCY: a platform-tier model without a runner key 402s (the platform key serves nothing until Phase 3)", async () => {
    mockGetAgent.mockResolvedValue(builderAgent(miniRequirements));
    const { checkBuilderRunGate } = await loadSaaSGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response?.status).toBe(402);
    const body = await result.response!.json();
    expect(body.error).toContain("gpt-4o-mini");
    // The dormant flag never flips — the quota phase no-ops.
    expect(result.platformKeyRun).toBe(false);
    expect(mockConsumeQuota).not.toHaveBeenCalled();
  });

  it("TIER DORMANCY: a platform-tier model WITH a runner key runs BYOK", async () => {
    mockGetAgent.mockResolvedValue(builderAgent(miniRequirements));
    mockGetCredentialSecrets.mockResolvedValue({ openai: { api_key: "sk-runner" } });
    const { checkBuilderRunGate } = await loadSaaSGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response).toBeNull();
    expect(result.platformKeyRun).toBe(false);
    expect(result.contextItems).toEqual([
      { description: "openai_api_key", value: "sk-runner" },
    ]);
  });

  it("402s a model when the runner has no key for its provider", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        model: { provider: "openai", id: "gpt-5", platformTier: false, depKey: "openai_api_key", name: "OpenAIChat" },
        tools: [],
        connectors: [],
      }),
    );
    const { checkBuilderRunGate } = await loadSaaSGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response?.status).toBe(402);
    const body = await result.response!.json();
    expect(body.code).toBe("AGENT_REQUIREMENTS_MISSING");
    expect(body.error).toContain("gpt-5");
    expect(result.contextItems).toEqual([]);
    expect(mockConsumeQuota).not.toHaveBeenCalled();
  });

  it("injects the runner's model key from its field map", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        model: { provider: "openai", id: "gpt-5", platformTier: false, depKey: "openai_api_key", name: "OpenAIChat" },
        tools: [],
        connectors: [],
      }),
    );
    mockGetCredentialSecrets.mockResolvedValue({ openai: { api_key: "sk-runner" } });
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response).toBeNull();
    expect(result.contextItems).toEqual([
      { description: "openai_api_key", value: "sk-runner" },
    ]);
  });

  it("resolves a door-slug model's key through the declared dep key (openai-responses shares the openai credential)", async () => {
    // A responses-door agent's snapshot names the door slug; the key lives
    // under the VENDOR. The declared depKey routes the lookup — slug math
    // ("openai-responses_api_key") would demand a key nothing can provide.
    mockGetAgent.mockResolvedValue(
      builderAgent({
        model: {
          provider: "openai-responses",
          id: "gpt-5.6-luna",
          platformTier: false,
          depKey: "openai_api_key",
          name: "OpenAIResponses",
        },
        tools: [],
        connectors: [],
      }),
    );
    mockGetCredentialSecrets.mockResolvedValue({ openai: { api_key: "sk-runner" } });
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response).toBeNull();
    expect(result.contextItems).toEqual([
      { description: "openai_api_key", value: "sk-runner" },
    ]);
  });

  it("402s a door-slug model with the VENDOR label when the shared key is missing", async () => {
    // The banner names the vendor the key is saved under ("OpenAI"), not
    // the door slug — the member's fix is the same key either way.
    mockGetAgent.mockResolvedValue(
      builderAgent({
        model: {
          provider: "openai-responses",
          id: "gpt-5.6-luna",
          platformTier: false,
          depKey: "openai_api_key",
          name: "OpenAIResponses",
        },
        tools: [],
        connectors: [],
      }),
    );
    mockGetCredentialSecrets.mockResolvedValue({});
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response).not.toBeNull();
    expect(result.response!.status).toBe(402);
    const body = await result.response!.json();
    expect(body.error).toContain("OpenAI key");
    expect(body.error).not.toContain("Openai Responses");
  });

  it("injects a BYOK tool key from the legacy single-dep snapshot (pre-multi-credential shape)", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        model: { provider: "openai", id: "gpt-5", platformTier: false, depKey: "openai_api_key", name: "OpenAIChat" },
        tools: [
          {
            name: "tavily_search",
            label: "Web search (Tavily)",
            requiresKey: "tavily_api_key",
            provider: "tavily",
            platformFallback: false,
          },
        ],
        connectors: [],
      }),
    );
    mockGetCredentialSecrets.mockResolvedValue({
      openai: { api_key: "sk-runner" },
      // Migration 0014 backfills single-key providers to {api_key: ...}.
      tavily: { api_key: "tvly-runner" },
    });
    const { checkBuilderRunGate } = await loadSaaSGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response).toBeNull();
    expect(result.platformKeyRun).toBe(false);
    expect(mockConsumeQuota).not.toHaveBeenCalled();
    expect(result.contextItems).toEqual([
      { description: "openai_api_key", value: "sk-runner" },
      { description: "tavily_api_key", value: "tvly-runner" },
    ]);
  });

  it("delivers EVERY dep of a multi-credential toolkit's contract when all fields are saved", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        model: { provider: "openai", id: "gpt-5", platformTier: false, depKey: "openai_api_key", name: "OpenAIChat" },
        tools: [
          {
            name: "search_x",
            label: "Search X posts",
            requiresKey: "x_consumer_key",
            provider: "x",
            platformFallback: false,
            credentials: [
              { depKey: "x_consumer_key", label: "X consumer key" },
              { depKey: "x_consumer_secret", label: "X consumer secret" },
              { depKey: "x_access_token", label: "X access token" },
              { depKey: "x_access_token_secret", label: "X access token secret" },
            ],
          },
        ],
        connectors: [],
      }),
    );
    mockGetCredentialSecrets.mockResolvedValue({
      openai: { api_key: "sk-runner" },
      x: {
        consumer_key: "ck",
        consumer_secret: "cs",
        access_token: "at",
        access_token_secret: "ats",
      },
    });
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response).toBeNull();
    expect(result.contextItems).toEqual([
      { description: "openai_api_key", value: "sk-runner" },
      { description: "x_consumer_key", value: "ck" },
      { description: "x_consumer_secret", value: "cs" },
      { description: "x_access_token", value: "at" },
      { description: "x_access_token_secret", value: "ats" },
    ]);
    // The gate's reserved set is exactly what it delivered (plus the
    // mcp_connectors namespace, reserved regardless of connectors here) —
    // the registry strips client context against this set, so it must
    // include every multi-field contract dep (not just `_api_key`).
    expect([...result.reservedDepKeys].sort()).toEqual(
      [
        "mcp_connectors",
        "openai_api_key",
        "x_consumer_key",
        "x_consumer_secret",
        "x_access_token",
        "x_access_token_secret",
      ].sort(),
    );
  });

  it("402s a multi-credential toolkit when ANY field of the contract is missing (all-or-nothing)", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        model: { provider: "openai", id: "gpt-5", platformTier: false, depKey: "openai_api_key", name: "OpenAIChat" },
        tools: [
          {
            name: "search_x",
            label: "Search X posts",
            requiresKey: "x_consumer_key",
            provider: "x",
            platformFallback: false,
            credentials: [
              { depKey: "x_consumer_key", label: "X consumer key" },
              { depKey: "x_access_token", label: "X access token" },
            ],
          },
        ],
        connectors: [],
      }),
    );
    mockGetCredentialSecrets.mockResolvedValue({
      openai: { api_key: "sk-runner" },
      x: { consumer_key: "ck" }, // access_token missing
    });
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response?.status).toBe(402);
    const body = await result.response!.json();
    expect(body.error).toContain("Search X posts");
    // Multi-field contract → the plural copy.
    expect(body.error).toContain("X credentials");
    // A partial contract must not partially deliver.
    expect(result.contextItems).toEqual([]);
  });

  it("TIER DORMANCY: a platformFallback tool without a runner key 402s (the fallback is dormant until Phase 3)", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        ...miniRequirements,
        tools: [
          {
            name: "tavily_search",
            label: "Web search (Tavily)",
            requiresKey: "tavily_api_key",
            provider: "tavily",
            platformFallback: true,
          },
        ],
      }),
    );
    const { checkBuilderRunGate } = await loadSaaSGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response?.status).toBe(402);
    const body = await result.response!.json();
    expect(body.error).toContain("Tavily");
    expect(result.platformKeyRun).toBe(false);
  });

  it("402s a keyed tool with no platform fallback when the runner lacks the key", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        ...miniRequirements,
        // A stale snapshot: the tool is no longer in the builder palette
        // (or never was) — fail closed rather than silently degrade.
        tools: [{ name: "unknown_tool", requiresKey: "tavily_api_key", platformFallback: false }],
      }),
    );
    const { checkBuilderRunGate } = await loadSaaSGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response?.status).toBe(402);
    const body = await result.response!.json();
    expect(body.error).toContain("unknown_tool");
    expect(mockConsumeQuota).not.toHaveBeenCalled();
  });

  it("402s a required connector the org has not configured", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        ...miniRequirements,
        connectors: [{ id: "conn-github", name: "github" }],
      }),
    );
    mockGetConnectorsByIds.mockResolvedValue(new Map());
    const { checkBuilderRunGate } = await loadSaaSGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response?.status).toBe(402);
    const body = await result.response!.json();
    expect(body.error).toContain("github");
    expect(mockConsumeQuota).not.toHaveBeenCalled();
  });

  it("injects configured connectors as the mcp_connectors JSON dep", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        ...miniRequirements,
        connectors: [{ id: "conn-github", name: "github" }],
      }),
    );
    mockGetConnectorsByIds.mockResolvedValue(
      new Map([["conn-github", connectorFixture("github", "tok-123")]]),
    );
    mockGetCredentialSecrets.mockResolvedValue({ openai: { api_key: "sk-runner" } });
    const { checkBuilderRunGate } = await loadSaaSGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response).toBeNull();
    const items = result.contextItems;
    expect(items).toHaveLength(2);
    const item = items.find((i) => i.description === "mcp_connectors")!;
    // Keyed by the connector's stable ID and carrying NO URL: the platform
    // resolves attach URLs from its push-first-synced registry and ignores
    // wire URLs outright (a wire URL would be an SSRF primitive). Only the
    // token rides the wire, per run.
    expect(JSON.parse(item.value)).toEqual({
      "conn-github": {
        token: "tok-123",
      },
    });
    expect(result.reservedDepKeys).toContain("mcp_connectors");
    expect(mockGetConnectorsByIds).toHaveBeenCalledWith("org-1", ["conn-github"]);
  });

  it("402s when a snapshot connector id no longer exists (deleted-and-recreated)", async () => {
    // Delete-and-recreate: the connector NAME still exists in the org, but
    // with a NEW id. The snapshot declares the OLD id, the stored AgentOS
    // config declares the OLD id — a name-based lookup would silently
    // satisfy the gate and deliver a token keyed by the NEW id, which the
    // dispatcher refuses mid-run. Id-based resolution makes the mismatch a
    // pre-run 402.
    mockGetAgent.mockResolvedValue(
      builderAgent({
        ...miniRequirements,
        connectors: [{ id: "conn-old", name: "github" }],
      }),
    );
    // The org's store resolves a DIFFERENT id under the same name — an
    // id-keyed lookup for conn-old finds nothing.
    mockGetConnectorsByIds.mockResolvedValue(new Map());
    const { checkBuilderRunGate } = await loadSaaSGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response?.status).toBe(402);
    const body = await result.response!.json();
    expect(body.error).toContain("github");
    expect(body.error).toContain("select them in the agent builder");
  });

  it("402s a connector whose stored token can't be decrypted (not treated as no-auth)", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        ...miniRequirements,
        connectors: [{ id: "conn-github", name: "github" }],
      }),
    );
    mockGetConnectorsByIds.mockResolvedValue(
      new Map([
        ["conn-github", connectorFixture("github", "", { tokenUndecryptable: true })],
      ]),
    );
    mockGetCredentialSecrets.mockResolvedValue({ openai: { api_key: "sk-runner" } });
    const { checkBuilderRunGate } = await loadSaaSGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response?.status).toBe(402);
    const body = await result.response!.json();
    expect(body.error).toContain("re-enter the saved MCP server token");
    // No mcp_connectors delivery — an empty bearer token would fail the
    // run mid-stream against an authed MCP server.
    expect(result.contextItems).toHaveLength(0);
  });

  it("consumeBuilderRunQuota consumes the platform-key quota (SaaS) — the wiring stays for Phase 3", async () => {
    const { consumeBuilderRunQuota } = await loadSaaSGate();
    const user = { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" };
    const res = await consumeBuilderRunQuota(user, true);
    expect(res).toBeNull();
    expect(mockConsumeQuota).toHaveBeenCalledWith("user-1", 50);
    expect(mockGetEnforcementLimits).toHaveBeenCalledWith("org-1");
  });

  it("402s when the platform-key quota is exhausted", async () => {
    mockConsumeQuota.mockReturnValue({
      allowed: false,
      resetAt: Date.now() + 3_600_000,
      used: 50,
    });
    const { consumeBuilderRunQuota } = await loadSaaSGate();
    const result = await consumeBuilderRunQuota(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      true,
    );
    expect(result?.status).toBe(402);
    const body = await result!.json();
    expect(body.code).toBe("PLATFORM_QUOTA_EXCEEDED");
    expect(body.resetsAt).toBeGreaterThan(Date.now());
    expect(body.error).toContain("daily limit");
    // Free-plan upsell clause, never a run number or "unlimited" promise.
    expect(body.error).toContain("Upgrade to Pro");
  });

  it("consumeBuilderRunQuota is a no-op for BYOK runs and on self-host", async () => {
    const user = { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" };
    const saas = await loadSaaSGate();
    // BYOK run — exempt.
    expect(await saas.consumeBuilderRunQuota(user, false)).toBeNull();
    // Self-host — the operator pays the platform bill themselves.
    const selfHost = await loadGate();
    expect(await selfHost.consumeBuilderRunQuota(user, true)).toBeNull();
    expect(mockConsumeQuota).not.toHaveBeenCalled();
  });

  it("still blocks a missing connector on self-host (no fallback exists)", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        ...miniRequirements,
        connectors: [{ id: "conn-github", name: "github" }],
      }),
    );
    mockGetConnectorsByIds.mockResolvedValue(new Map());
    mockGetCredentialSecrets.mockResolvedValue({ openai: { api_key: "sk-selfhost" } });
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response?.status).toBe(402);
    const body = await result.response!.json();
    expect(body.error).toContain("github");
  });

  it("aggregates every blocker into one 402", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        model: { provider: "openai", id: "gpt-5", platformTier: false, depKey: "openai_api_key", name: "OpenAIChat" },
        tools: [{ name: "unknown_tool", requiresKey: "tavily_api_key", platformFallback: false }],
        connectors: [
          { id: "conn-github", name: "github" },
          { id: "conn-linear", name: "linear" },
        ],
      }),
    );
    mockGetConnectorsByIds.mockResolvedValue(new Map());
    const { checkBuilderRunGate } = await loadSaaSGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response?.status).toBe(402);
    const body = await result.response!.json();
    expect(body.error).toContain("gpt-5");
    expect(body.error).toContain("unknown_tool");
    expect(body.error).toContain("github");
    expect(body.error).toContain("linear");
    // One combined message, one code.
    expect(body.code).toBe("AGENT_REQUIREMENTS_MISSING");
  });
});

// (appended) contract-authoritative gating
describe("lib/agents/run-gate — contract present despite null requiresKey", () => {
  // A catalog row inconsistency: the legacy single-dep field is null but
  // the credential contract is populated. The contract is authoritative —
  // the gate must demand its deps (fail closed) rather than skip the tool.
  beforeEach(() => {
    mockGetAgent.mockReset();
    mockLoadSource.mockReset();
    mockGetCredentialSecrets.mockReset();
    mockGetConnectorsByIds.mockReset();
    mockResolveConnectionDeps.mockReset();
    mockConsumeQuota.mockReset();
    mockGetEnforcementLimits.mockReset();
    mockConsumeQuota.mockReturnValue({ allowed: true, resetAt: Date.now() + 1000, used: 1 });
    mockGetEnforcementLimits.mockResolvedValue({
      plan: "free",
      limits: {
        maxAgents: 3, concurrentRuns: 1, runsPerMinute: 10,
        platformDailyQuota: 50, maxMembers: 1, canCreateOrg: false, label: "Free",
      },
    });
  });

  afterEach(() => {
    delete process.env.SAAS_MODE;
    vi.resetModules();
  });

  it("402s with the contract's copy when requiresKey is null but credentials exist", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        model: { provider: "openai", id: "gpt-5", platformTier: false, depKey: "openai_api_key", name: "OpenAIChat" },
        tools: [
          {
            name: "search_x",
            label: "Search X posts",
            requiresKey: null,
            provider: "x",
            platformFallback: false,
            credentials: [{ depKey: "x_consumer_key", label: "X consumer key" }],
          },
        ],
        connectors: [],
      }),
    );
    mockGetCredentialSecrets.mockResolvedValue({ openai: { api_key: "sk-runner" } });
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response?.status).toBe(402);
    const body = (await result.response?.json()) as { error?: string };
    expect(body.error).toContain("X");
  });

  it("delivers the contract when the runner saved its fields", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        model: { provider: "openai", id: "gpt-5", platformTier: false, depKey: "openai_api_key", name: "OpenAIChat" },
        tools: [
          {
            name: "search_x",
            label: "Search X posts",
            requiresKey: null,
            provider: "x",
            platformFallback: false,
            credentials: [{ depKey: "x_consumer_key", label: "X consumer key" }],
          },
        ],
        connectors: [],
      }),
    );
    mockGetCredentialSecrets.mockResolvedValue({
      openai: { api_key: "sk-runner" },
      x: { consumer_key: "ck" },
    });
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response).toBeNull();
    expect(result.contextItems).toEqual([
      { description: "openai_api_key", value: "sk-runner" },
      { description: "x_consumer_key", value: "ck" },
    ]);
  });
});

// (appended) knowledge — the embedding provider's key demand (#236)
describe("lib/agents/run-gate — knowledge", () => {
  // The knowledge contract's embedding key: the SAME dep-key machinery the
  // model check uses, with delivery/blocker dedupe when the model shares
  // the vendor's key. BYOK-only, no quota change (embedding spend is the
  // runner's own key; the run is not a platform-key run).
  beforeEach(() => {
    mockGetAgent.mockReset();
    mockLoadSource.mockReset();
    mockGetCredentialSecrets.mockReset();
    mockGetConnectorsByIds.mockReset();
    mockResolveConnectionDeps.mockReset();
    mockConsumeQuota.mockReset();
    mockGetEnforcementLimits.mockReset();
    mockConsumeQuota.mockReturnValue({ allowed: true, resetAt: Date.now() + 1000, used: 1 });
    mockGetEnforcementLimits.mockResolvedValue({
      plan: "free",
      limits: {
        maxAgents: 3, concurrentRuns: 1, runsPerMinute: 10,
        platformDailyQuota: 50, maxMembers: 1, canCreateOrg: false, label: "Free",
      },
    });
  });

  afterEach(() => {
    delete process.env.SAAS_MODE;
    vi.resetModules();
  });

  const openaiModelWithKnowledge = {
    model: { provider: "openai", id: "gpt-5", platformTier: false, depKey: "openai_api_key", name: "OpenAIChat" },
    tools: [],
    connectors: [],
    knowledge: { provider: "openai", model: "text-embedding-3-small" },
  };
  const openrouterModelWithKnowledge = {
    model: { provider: "openrouter", id: "anthropic/claude-3", platformTier: false, depKey: "openrouter_api_key", name: "OpenRouter" },
    tools: [],
    connectors: [],
    knowledge: { provider: "openai", model: "text-embedding-3-small" },
  };

  it("delivers ONE openai_api_key when an OpenAI model AND knowledge share it (no duplicate delivery)", async () => {
    mockGetAgent.mockResolvedValue(builderAgent(openaiModelWithKnowledge));
    mockGetCredentialSecrets.mockResolvedValue({ openai: { api_key: "sk-runner" } });
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response).toBeNull();
    expect(result.contextItems).toEqual([
      { description: "openai_api_key", value: "sk-runner" },
    ]);
    // The reserved set is a set — the shared dep key appears once.
    expect([...result.reservedDepKeys].sort()).toEqual([
      "mcp_connectors",
      "openai_api_key",
    ]);
  });

  it("one blocker covers both when the model and knowledge share the key and it is missing (no duplicate line)", async () => {
    mockGetAgent.mockResolvedValue(builderAgent(openaiModelWithKnowledge));
    mockGetCredentialSecrets.mockResolvedValue({});
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response?.status).toBe(402);
    const body = await result.response!.json();
    expect(body.code).toBe("AGENT_REQUIREMENTS_MISSING");
    // The MODEL blocker's remedy ("add your own OpenAI key") is the same
    // fix the knowledge demand needs — one line covers both.
    expect(body.error).toContain("gpt-5");
    expect(body.error).toContain("OpenAI key");
    expect(body.error).not.toContain("knowledge");
    expect(result.contextItems).toEqual([]);
  });

  it("delivers BOTH keys when the model is OpenRouter and knowledge is OpenAI (per-need delivery)", async () => {
    mockGetAgent.mockResolvedValue(builderAgent(openrouterModelWithKnowledge));
    mockGetCredentialSecrets.mockResolvedValue({
      openai: { api_key: "sk-openai" },
      openrouter: { api_key: "sk-openrouter" },
    });
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response).toBeNull();
    // The model dep AND the knowledge dep both ride the run — the
    // dispatcher resolves the embedder key from this same deps dict.
    expect(result.contextItems).toEqual([
      { description: "openrouter_api_key", value: "sk-openrouter" },
      { description: "openai_api_key", value: "sk-openai" },
    ]);
    expect([...result.reservedDepKeys].sort()).toEqual([
      "mcp_connectors",
      "openai_api_key",
      "openrouter_api_key",
    ]);
  });

  it("402s with BOTH lines when the model's key and the knowledge key differ and both are missing", async () => {
    mockGetAgent.mockResolvedValue(builderAgent(openrouterModelWithKnowledge));
    mockGetCredentialSecrets.mockResolvedValue({});
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response?.status).toBe(402);
    const body = await result.response!.json();
    // Two DISTINCT remedies — the model's key and the knowledge key are
    // different credentials; neither line can cover the other.
    expect(body.error).toContain("Openrouter key");
    expect(body.error).toContain("This agent uses knowledge — add your own OpenAI key to run it.");
    expect(result.contextItems).toEqual([]);
  });

  it("402s with the knowledge line alone when the model is keyless (ollama) and the key is missing", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        model: { provider: "ollama", id: "llama3:8b", platformTier: false, requiresKey: false, depKey: null, name: "Ollama" },
        tools: [],
        connectors: [],
        knowledge: { provider: "openai", model: "text-embedding-3-small" },
      }),
    );
    mockGetCredentialSecrets.mockResolvedValue({});
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response?.status).toBe(402);
    const body = await result.response!.json();
    expect(body.error).toContain("This agent uses knowledge — add your own OpenAI key to run it.");
    expect(body.error).not.toContain("ollama");
    expect(result.reservedDepKeys).toContain("openai_api_key");
  });

  it("a model row that NAMES the same dep key but is marked keyless does NOT cover the knowledge demand", async () => {
    // requiresKey false with a depKey set is a malformed platform row (the
    // live catalog pairs keyless with depKey null) — but the schema allows
    // it, and the old coverage check (dep-key equality alone) suppressed
    // the runner's SAVED key from delivery: the run proceeded, the
    // dispatcher stripped into no-retrieval. The requiresKey guard keeps
    // the key riding the run.
    mockGetAgent.mockResolvedValue(
      builderAgent({
        model: { provider: "openai", id: "custom-x", platformTier: false, requiresKey: false, depKey: "openai_api_key", name: "OpenAIChat" },
        tools: [],
        connectors: [],
        knowledge: { provider: "openai", model: "text-embedding-3-small" },
      }),
    );
    mockGetCredentialSecrets.mockResolvedValue({ openai: { api_key: "sk-runner" } });
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response).toBeNull();
    // Delivered BY the knowledge branch (once — the model branch, marked
    // keyless, delivered nothing).
    expect(result.contextItems).toEqual([
      { description: "openai_api_key", value: "sk-runner" },
    ]);
  });

  it("absent knowledge → passthrough: the resolution is unchanged by the check", async () => {
    mockGetAgent.mockResolvedValue(builderAgent(miniRequirements));
    mockGetCredentialSecrets.mockResolvedValue({ openai: { api_key: "sk-runner" } });
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response).toBeNull();
    expect(result.contextItems).toEqual([
      { description: "openai_api_key", value: "sk-runner" },
    ]);
  });

  it("BYOK-only: a knowledge-attached run never flips platformKeyRun (no quota consumption)", async () => {
    mockGetAgent.mockResolvedValue(builderAgent(openaiModelWithKnowledge));
    mockGetCredentialSecrets.mockResolvedValue({ openai: { api_key: "sk-runner" } });
    const { checkBuilderRunGate } = await loadSaaSGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    // Embedding spend rides the runner's own key — the run is not a
    // platform-key run, so the (dormant) quota phase would not fire.
    expect(result.platformKeyRun).toBe(false);
    expect(mockConsumeQuota).not.toHaveBeenCalled();
  });
});

// (appended) structured blockers — the mission worker's contract
describe("lib/agents/run-gate — structured blockers", () => {
  // The worker maps resolution.blockers onto mission blockers; it reads the
  // array unconditionally, so every constructor must carry it. These cases
  // pin kind/code/provider/fields/resolution per blocker source. The wire
  // code and the human `error` string stay unchanged.
  beforeEach(() => {
    mockGetAgent.mockReset();
    mockLoadSource.mockReset();
    mockGetCredentialSecrets.mockReset();
    mockGetConnectorsByIds.mockReset();
    mockResolveConnectionDeps.mockReset();
    mockConsumeQuota.mockReset();
    mockGetEnforcementLimits.mockReset();
    mockConsumeQuota.mockReturnValue({ allowed: true, resetAt: Date.now() + 1000, used: 1 });
    mockGetEnforcementLimits.mockResolvedValue({
      plan: "free",
      limits: {
        maxAgents: 3, concurrentRuns: 1, runsPerMinute: 10,
        platformDailyQuota: 50, maxMembers: 1, canCreateOrg: false, label: "Free",
      },
    });
    mockGetCredentialSecrets.mockResolvedValue({});
  });

  afterEach(() => {
    delete process.env.SAAS_MODE;
    vi.resetModules();
  });

  const user = { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" };

  it("empty resolution (non-builder agent) always carries blockers: []", async () => {
    mockGetAgent.mockResolvedValue({ id: "agent-1", origin: "manual" });
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(user, "agent-1");
    expect(result.blockers).toEqual([]);
  });

  it("success resolution always carries blockers: []", async () => {
    mockGetAgent.mockResolvedValue(builderAgent(miniRequirements));
    mockGetCredentialSecrets.mockResolvedValue({ openai: { api_key: "sk-runner" } });
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(user, "agent-1");
    expect(result.response).toBeNull();
    expect(result.blockers).toEqual([]);
  });

  it("stale requirements → a config blocker, and the 402 body carries it", async () => {
    mockGetAgent.mockResolvedValue(builderAgent(undefined));
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(user, "agent-1");
    expect(result.blockers).toHaveLength(1);
    expect(result.blockers[0]).toMatchObject({
      kind: "config",
      code: "AGENT_REQUIREMENTS_STALE",
    });
    expect(result.blockers[0].message).toMatch(/out of date/);
    const body = await result.response!.json();
    expect(body.code).toBe("AGENT_REQUIREMENTS_MISSING");
    expect(body.blockers).toEqual(result.blockers);
  });

  it.each([
    ["azure-openai-responses", "azure_openai", "azure_foundry_claude"],
    ["azure-claude", "azure_foundry_claude", "azure_openai"],
  ])("requires the saved credential for %s and forwards only that key", async (provider, ownEntry, otherEntry) => {
    const user = { id: "user-1", orgId: "org-1", role: "user", name: "Runner", email: null };
    const depKey = `${ownEntry}_api_key`;
    const requirements = {
      ...miniRequirements,
      model: { provider, id: "azure-deployment", platformTier: false, depKey, name: "AzureModel" },
    };
    const otherKeys = { azure: { api_key: "legacy-shared-key" }, [otherEntry]: { api_key: "other-service-key" } };
    mockGetCredentialSecrets.mockResolvedValue(otherKeys);
    const { resolveBuilderRequirements } = await loadGate();
    const blocked = await resolveBuilderRequirements(user, requirements);

    expect(blocked.blockers).toMatchObject([{ code: "MODEL_KEY_MISSING", provider: ownEntry }]);
    expect(blocked.contextItems).toEqual([]);

    mockGetCredentialSecrets.mockResolvedValue({ ...otherKeys, [ownEntry]: { api_key: "this-service-key" } });
    const ready = await resolveBuilderRequirements(user, requirements);
    expect(ready.blockers).toEqual([]);
    expect(ready.contextItems).toEqual([{ description: depKey, value: "this-service-key" }]);
  });

  it("missing model key → a secret blocker for the VENDOR with the field to add", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        model: { provider: "openai-responses", id: "gpt-5.6-luna", platformTier: false, depKey: "openai_api_key", name: "OpenAIResponses" },
        tools: [],
        connectors: [],
      }),
    );
    mockGetCredentialSecrets.mockResolvedValue({});
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(user, "agent-1");
    expect(result.blockers).toEqual([
      expect.objectContaining({
        kind: "secret",
        code: "MODEL_KEY_MISSING",
        provider: "openai",
        fields: [{ key: "api_key", label: "API key" }],
        resolution: "add_to_agent",
      }),
    ]);
    expect(result.blockers[0].message).toContain("OpenAI key");
    const body = await result.response!.json();
    expect(body.error).toContain("gpt-5.6-luna");
    expect(body.blockers).toHaveLength(1);
  });

  it("missing knowledge key → its own secret blocker when the model uses a different key", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        model: { provider: "openrouter", id: "anthropic/claude-3", platformTier: false, depKey: "openrouter_api_key", name: "OpenRouter" },
        tools: [],
        connectors: [],
        knowledge: { provider: "openai", model: "text-embedding-3-small" },
      }),
    );
    mockGetCredentialSecrets.mockResolvedValue({});
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(user, "agent-1");
    expect(result.blockers.map((b) => b.code)).toEqual([
      "MODEL_KEY_MISSING",
      "KNOWLEDGE_KEY_MISSING",
    ]);
    expect(result.blockers[1]).toMatchObject({
      kind: "secret",
      provider: "openai",
      fields: [{ key: "api_key", label: "API key" }],
      resolution: "add_to_agent",
    });
  });

  it("a model that shares the knowledge key still produces ONE model blocker (no duplicate)", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        model: { provider: "openai", id: "gpt-5", platformTier: false, depKey: "openai_api_key", name: "OpenAIChat" },
        tools: [],
        connectors: [],
        knowledge: { provider: "openai", model: "text-embedding-3-small" },
      }),
    );
    mockGetCredentialSecrets.mockResolvedValue({});
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(user, "agent-1");
    expect(result.blockers.map((b) => b.code)).toEqual(["MODEL_KEY_MISSING"]);
  });

  it("resolves a connection-backed toolkit once and skips the generic credential loop", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        model: { provider: "openai", id: "gpt-5", platformTier: false, depKey: "openai_api_key", name: "OpenAIChat" },
        tools: [
          {
            name: "create_draft_listing",
            label: "Create draft listing",
            requiresKey: "etsy_keystring",
            provider: "etsy",
            connection: "etsy",
            platformFallback: false,
            credentials: [
              { depKey: "etsy_keystring", label: "Etsy keystring" },
              { depKey: "etsy_shared_secret", label: "Etsy shared secret" },
            ],
          },
          {
            name: "get_listing",
            label: "Get listing",
            requiresKey: "etsy_keystring",
            provider: "etsy",
            connection: "etsy",
            platformFallback: false,
            credentials: [
              { depKey: "etsy_keystring", label: "Etsy keystring" },
              { depKey: "etsy_shared_secret", label: "Etsy shared secret" },
            ],
          },
        ],
        connectors: [],
      }),
    );
    mockGetCredentialSecrets.mockResolvedValue({ openai: { api_key: "sk-runner" } });
    mockResolveConnectionDeps.mockResolvedValue({
      ok: true,
      row: { provider: "etsy", accountId: "42" },
      deps: {
        contextItems: [
          { description: "etsy_keystring", value: "ks" },
          { description: "etsy_shared_secret", value: "ss" },
          { description: "etsy_access_token", value: "tok" },
          { description: "etsy_shop_id", value: "42", secret: false },
        ],
        reservedDepKeys: [
          "etsy_keystring",
          "etsy_shared_secret",
          "etsy_access_token",
          "etsy_shop_id",
        ],
      },
    });
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(user, "agent-1");

    expect(result.response).toBeNull();
    expect(result.blockers).toEqual([]);
    // One toolkit, many functions → ONE resolve.
    expect(mockResolveConnectionDeps).toHaveBeenCalledTimes(1);
    expect(mockResolveConnectionDeps).toHaveBeenCalledWith("user-1", "etsy");
    expect(result.contextItems).toEqual([
      { description: "openai_api_key", value: "sk-runner" },
      { description: "etsy_keystring", value: "ks" },
      { description: "etsy_shared_secret", value: "ss" },
      { description: "etsy_access_token", value: "tok" },
      { description: "etsy_shop_id", value: "42", secret: false },
    ]);
    expect(result.reservedDepKeys).toEqual(
      expect.arrayContaining([
        "etsy_keystring",
        "etsy_shared_secret",
        "etsy_access_token",
        "etsy_shop_id",
      ]),
    );
    // The generic loop would have 402'd for a key the /credentials page can
    // never store; the connection path owns it instead.
    expect(mockGetCredentialSecrets).toHaveBeenCalledWith("user-1");
  });

  it("turns an unresolved connection into ONE needs-connection blocker", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        model: { provider: "openai", id: "gpt-5", platformTier: false, depKey: "openai_api_key", name: "OpenAIChat" },
        tools: [
          {
            name: "create_draft_listing",
            label: "Create draft listing",
            requiresKey: "etsy_keystring",
            provider: "etsy",
            connection: "etsy",
            platformFallback: false,
          },
          {
            name: "get_listing",
            label: "Get listing",
            requiresKey: "etsy_keystring",
            provider: "etsy",
            connection: "etsy",
            platformFallback: false,
          },
        ],
        connectors: [],
      }),
    );
    mockGetCredentialSecrets.mockResolvedValue({ openai: { api_key: "sk-runner" } });
    mockResolveConnectionDeps.mockResolvedValue({
      ok: false,
      blocker: {
        kind: "connection",
        code: "CONNECTION_OAUTH_MISSING",
        message: "Connect your Etsy shop to run it.",
        provider: "etsy",
        stage: "oauth",
        meta: {
          provider: "etsy",
          stage: "oauth",
          scopes: ["listings_r"],
          hasAppCredentials: true,
          authUrl: "/api/connections/etsy/authorize",
        },
      },
    });
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(user, "agent-1");

    expect(result.response?.status).toBe(402);
    expect(result.blockers).toEqual([
      expect.objectContaining({
        kind: "connection",
        code: "CONNECTION_OAUTH_MISSING",
        provider: "etsy",
        stage: "oauth",
      }),
    ]);
    expect(mockResolveConnectionDeps).toHaveBeenCalledTimes(1);
    // A refused run delivers nothing — the 402 short-circuits before the
    // final dedupe, exactly like every other blocker.
    expect(result.contextItems).toEqual([]);
  });

  it("missing tool credentials → a secret blocker listing exactly the missing fields", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        model: { provider: "openai", id: "gpt-5", platformTier: false, depKey: "openai_api_key", name: "OpenAIChat" },
        tools: [
          {
            name: "search_x",
            label: "Search X posts",
            requiresKey: "x_consumer_key",
            provider: "x",
            platformFallback: false,
            credentials: [
              { depKey: "x_consumer_key", label: "X consumer key" },
              { depKey: "x_access_token", label: "X access token" },
            ],
          },
        ],
        connectors: [],
      }),
    );
    mockGetCredentialSecrets.mockResolvedValue({
      openai: { api_key: "sk-runner" },
      x: { consumer_key: "ck" }, // access_token missing
    });
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(user, "agent-1");
    expect(result.blockers).toHaveLength(1);
    expect(result.blockers[0]).toMatchObject({
      kind: "secret",
      code: "TOOL_CREDENTIALS_MISSING",
      provider: "x",
      fields: [{ key: "access_token", label: "X access token" }],
      resolution: "add_to_agent",
      meta: { tool: "search_x" },
    });
  });

  it("missing connector → a tool blocker resolved by adding the connector", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        ...miniRequirements,
        connectors: [
          { id: "conn-github", name: "github" },
          { id: "conn-linear", name: "linear" },
        ],
      }),
    );
    mockGetCredentialSecrets.mockResolvedValue({ openai: { api_key: "sk-runner" } });
    mockGetConnectorsByIds.mockResolvedValue(new Map());
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(user, "agent-1");
    expect(result.blockers).toHaveLength(1);
    expect(result.blockers[0]).toMatchObject({
      kind: "tool",
      code: "MCP_CONNECTOR_MISSING",
      resolution: "add_connector",
      meta: {
        connectors: [
          { id: "conn-github", name: "github" },
          { id: "conn-linear", name: "linear" },
        ],
      },
    });
    expect(result.blockers[0].message).toContain("github, linear");
  });

  it("undecryptable connector → a tool blocker resolved by re-entering it", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        ...miniRequirements,
        connectors: [{ id: "conn-github", name: "github" }],
      }),
    );
    mockGetCredentialSecrets.mockResolvedValue({ openai: { api_key: "sk-runner" } });
    mockGetConnectorsByIds.mockResolvedValue(
      new Map([
        ["conn-github", connectorFixture("github", "", { tokenUndecryptable: true })],
      ]),
    );
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(user, "agent-1");
    expect(result.blockers).toEqual([
      expect.objectContaining({
        kind: "tool",
        code: "MCP_CONNECTOR_UNREADABLE",
        resolution: "add_connector",
      }),
    ]);
  });

  it("the aggregated 402 exposes every structured blocker in the body", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        model: { provider: "openai", id: "gpt-5", platformTier: false, depKey: "openai_api_key", name: "OpenAIChat" },
        tools: [{ name: "unknown_tool", requiresKey: "tavily_api_key", platformFallback: false }],
        connectors: [{ id: "conn-github", name: "github" }],
      }),
    );
    mockGetConnectorsByIds.mockResolvedValue(new Map());
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(user, "agent-1");
    const body = await result.response!.json();
    expect(body.code).toBe("AGENT_REQUIREMENTS_MISSING");
    expect(body.error).toBe(
      "This agent runs on gpt-5 — add your own OpenAI key to run it. " +
        "This agent uses unknown_tool — add your own Tavily key to run it. " +
        "This agent needs these workspace MCP servers: github. Ask a workspace admin to add the missing servers, then select them in the agent builder.",
    );
    expect(body.error).toBe(result.blockers.map((b) => b.message).join(" "));
    expect(body.blockers.map((b: { code: string }) => b.code)).toEqual([
      "MODEL_KEY_MISSING",
      "TOOL_CREDENTIALS_MISSING",
      "MCP_CONNECTOR_MISSING",
    ]);
  });
});

// (appended) structural by-description dedupe of delivered items (#255)
describe("lib/agents/run-gate — structural context-item dedupe", () => {
  // The pairwise model-vs-knowledge dedupe covers exactly that one pair.
  // A TOOL contract can still name a dep key another branch delivered,
  // and two tool contracts can name the same key — the final
  // by-description pass over contextItems makes single delivery
  // structural: NO two delivered items ever share a description.
  beforeEach(() => {
    mockGetAgent.mockReset();
    mockLoadSource.mockReset();
    mockGetCredentialSecrets.mockReset();
    mockGetConnectorsByIds.mockReset();
    mockResolveConnectionDeps.mockReset();
    mockConsumeQuota.mockReset();
    mockGetEnforcementLimits.mockReset();
    mockConsumeQuota.mockReturnValue({ allowed: true, resetAt: Date.now() + 1000, used: 1 });
    mockGetEnforcementLimits.mockResolvedValue({
      plan: "free",
      limits: {
        maxAgents: 3, concurrentRuns: 1, runsPerMinute: 10,
        platformDailyQuota: 50, maxMembers: 1, canCreateOrg: false, label: "Free",
      },
    });
  });

  afterEach(() => {
    delete process.env.SAAS_MODE;
    vi.resetModules();
  });

  it("delivers ONE openai_api_key when an OpenAI-keyed TOOL and OpenAI knowledge ride an OpenRouter model", async () => {
    // The issue's exact collision: the model block (OpenRouter) pushes its
    // own key, the knowledge block pushes openai_api_key, and the tool's
    // legacy contract pushes the SAME openai_api_key again. The returned
    // array's descriptions must be unique as a whole — not just "contains
    // one openai_api_key somewhere".
    mockGetAgent.mockResolvedValue(
      builderAgent({
        model: { provider: "openrouter", id: "anthropic/claude-3", platformTier: false, depKey: "openrouter_api_key", name: "OpenRouter" },
        tools: [
          {
            name: "openai_tool",
            label: "OpenAI tool",
            requiresKey: "openai_api_key",
            provider: "openai",
            platformFallback: false,
          },
        ],
        connectors: [],
        knowledge: { provider: "openai", model: "text-embedding-3-small" },
      }),
    );
    mockGetCredentialSecrets.mockResolvedValue({
      openai: { api_key: "sk-openai" },
      openrouter: { api_key: "sk-openrouter" },
    });
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response).toBeNull();
    expect(result.contextItems).toEqual([
      { description: "openrouter_api_key", value: "sk-openrouter" },
      { description: "openai_api_key", value: "sk-openai" },
    ]);
    // The structural invariant, stated on its own: the whole array's
    // descriptions are unique.
    const descriptions = result.contextItems.map((i) => i.description);
    expect(new Set(descriptions).size).toBe(descriptions.length);
  });

  it("two tool contracts naming the same dep key deliver it once (a shape the pairwise dedupe never saw)", async () => {
    mockGetAgent.mockResolvedValue(
      builderAgent({
        model: { provider: "openai", id: "gpt-5", platformTier: false, depKey: "openai_api_key", name: "OpenAIChat" },
        tools: [
          {
            name: "tool_a",
            label: "Tool A",
            requiresKey: "tavily_api_key",
            provider: "tavily",
            platformFallback: false,
          },
          {
            name: "tool_b",
            label: "Tool B",
            requiresKey: "tavily_api_key",
            provider: "tavily",
            platformFallback: false,
          },
        ],
        connectors: [],
      }),
    );
    mockGetCredentialSecrets.mockResolvedValue({
      openai: { api_key: "sk-runner" },
      tavily: { api_key: "tvly-runner" },
    });
    const { checkBuilderRunGate } = await loadGate();
    const result = await checkBuilderRunGate(
      { id: "user-1", role: "member", name: "u", email: null, orgId: "org-1" },
      "agent-1",
    );
    expect(result.response).toBeNull();
    expect(result.contextItems).toEqual([
      { description: "openai_api_key", value: "sk-runner" },
      { description: "tavily_api_key", value: "tvly-runner" },
    ]);
    const descriptions = result.contextItems.map((i) => i.description);
    expect(new Set(descriptions).size).toBe(descriptions.length);
  });
});
