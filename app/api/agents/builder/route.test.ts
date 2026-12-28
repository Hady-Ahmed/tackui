import { describe, it, expect, beforeEach, vi } from "vitest";

// AGENTOS env must be set before lib/config/agentos is imported (module
// constants are captured at boot). vi.hoisted runs before static imports.
vi.hoisted(() => {
  process.env.AGENTOS_BASE_URL = "http://agentos.test";
  process.env.AGENTOS_JWT_SECRET = "b".repeat(64);
});

// Disabled-state toggle for the 503 test (the route's builderEndpoint
// guard is what turns a half-configured deployment into a hard 503).
const agentosState = vi.hoisted(() => ({ enabled: true }));
vi.mock("@/lib/config/agentos", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/config/agentos")>();
  return {
    ...actual,
    builderEndpoint: (remoteAgentId: string) =>
      agentosState.enabled ? actual.builderEndpoint(remoteAgentId) : null,
  };
});

// Mock the rate limiter + plan cap — "always allow". Both are tested in
// their own suites.
vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));
vi.mock("@/lib/plans/enforcement", () => ({
  checkAgentCountLimit: vi.fn().mockResolvedValue(null),
}));

// Mock only the AgentOS HTTP calls; keep the real schemas, config/requirement
// builders, resolver, and error classes so the route's trust posture
// (re-derive everything server-side) is what's actually under test.
const mockFetchModels = vi.fn();
const mockFetchTools = vi.fn();
const mockFetchKnowledgeConfig = vi.fn();
const mockCreateComponent = vi.fn();
const mockDeleteComponent = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/agents/builder", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/agents/builder")>();
  return {
    ...actual,
    fetchAgentosModels: (...a: unknown[]) => mockFetchModels(...a),
    fetchBuilderTools: (...a: unknown[]) => mockFetchTools(...a),
    fetchKnowledgeConfig: (...a: unknown[]) => mockFetchKnowledgeConfig(...a),
    createAgentosComponent: (...a: unknown[]) => mockCreateComponent(...a),
    deleteAgentosComponent: (...a: unknown[]) => mockDeleteComponent(...a),
  };
});

// The belt-and-braces connector-registry upserts are platform round trips
// (asserted in the connectors route tests); stubbed here so a create with
// connectors never touches the network.
const mockEnsurePlatformConnectors = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/connectors/platform-sync", () => ({
  ensurePlatformConnectors: (...a: unknown[]) => mockEnsurePlatformConnectors(...a),
}));

// Partial auth mock: getCurrentUser is controllable (401 test), while
// getSyntheticAdmin stays real (solo-mode test user).
const mockGetCurrentUser = vi.fn();
vi.mock("@/lib/auth/context", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/auth/context")>();
  return {
    ...actual,
    getCurrentUser: (...a: unknown[]) => mockGetCurrentUser(...a),
  };
});

import { POST } from "./route";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { AgentosError } from "@/lib/agents/builder";
import { upsertConnector } from "@/lib/connectors/connector-store";
import {
  listAgents,
  deleteAgent,
  getAgent,
} from "@/lib/agents/agent-store";
import { getSyntheticAdmin } from "@/lib/auth/context";
import { runMigrations } from "@/lib/db/migrate";
import { checkAgentCountLimit } from "@/lib/plans/enforcement";
import { NextResponse } from "next/server";
import { createKnowledgeBase, deleteKnowledgeBase, listKnowledgeBases } from "@/lib/agents/kb-store";

const MODELS = [
  { provider: "openai", id: "gpt-4o-mini", platform_tier: true, requires_key: true, dep_key: "openai_api_key", name: "OpenAIChat" },
  { provider: "openai", id: "gpt-5", platform_tier: false, requires_key: true, dep_key: "openai_api_key", name: "OpenAIChat" },
];
const TOOLS = [
  {
    name: "web_search",
    label: "Web search (DuckDuckGo)",
    description: "Search the web",
    requires_key: null,
    fallback_env: null,
    platform_fallback: false,
    toolkit: "duckduckgo",
    credentials: [],
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
    },
  },
  {
    name: "tavily_search",
    label: "Web search (Tavily)",
    description: "Search the web with Tavily",
    requires_key: "tavily_api_key",
    fallback_env: "TAVILY_API_KEY",
    platform_fallback: true,
    toolkit: "tavily",
    credentials: [{ dep_key: "tavily_api_key", label: "Tavily api key" }],
  },
];

const validBody = {
  name: "Helper",
  description: "A helper agent",
  instructions: "Be helpful.",
  model: { provider: "openai", id: "gpt-4o-mini" },
  tools: [{ name: "web_search" }],
  connectors: [],
};

let testOrg: string;
let authorId: string;

async function cleanup() {
  for (const a of await listAgents(testOrg, { bypassOrgScope: true })) {
    await deleteAgent(a.id, testOrg, { bypassOrgScope: true });
  }
  for (const kb of await listKnowledgeBases(testOrg)) await deleteKnowledgeBase(kb.id, testOrg);
}

beforeEach(async () => {
  vi.clearAllMocks();
  await runMigrations();
  const synthetic = await getSyntheticAdmin();
  testOrg = synthetic.orgId;
  authorId = synthetic.id;
  mockGetCurrentUser.mockImplementation(async () => synthetic);
  await cleanup();
  agentosState.enabled = true;
  mockFetchModels.mockResolvedValue(MODELS);
  mockFetchTools.mockResolvedValue(TOOLS);
  mockFetchKnowledgeConfig.mockResolvedValue({ enabled: true, provider: "openai", model: "text-embedding-3-small" });
  mockCreateComponent.mockResolvedValue({
    component_id: "comp-1",
    component_type: "agent",
    current_version: 1,
    deleted_at: null,
  });
  vi.mocked(checkAgentCountLimit).mockResolvedValue(null);
});

function post(body: unknown) {
  return new Request("http://localhost/api/agents/builder", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/agents/builder", () => {
  it("creates the agent with the selected base in the initial config", async () => {
    const kb = await createKnowledgeBase({ name: "Guide", createdBy: authorId }, testOrg);
    const response = await POST(post({ ...validBody, knowledgeBaseId: kb.id }));
    expect(response.status).toBe(201);
    expect(mockCreateComponent).toHaveBeenCalledTimes(1);
    expect(mockCreateComponent.mock.calls[0][0].config.knowledge).toEqual({ name: kb.storageKey });
    const saved = await response.json();
    expect((await getAgent(saved.id, testOrg))?.requirements?.knowledge).toEqual({
      provider: "openai", model: "text-embedding-3-small",
    });
  });

  it("creates no agent if its chosen base is missing", async () => {
    const response = await POST(post({ ...validBody, knowledgeBaseId: "missing-base" }));
    expect(response.status).toBe(404);
    expect(mockCreateComponent).not.toHaveBeenCalled();
    expect(await listAgents(testOrg)).toEqual([]);
  });

  it("returns 401 when unauthenticated", async () => {
    mockGetCurrentUser.mockResolvedValueOnce(null);
    const res = await POST(post(validBody));
    expect(res.status).toBe(401);
    expect(mockFetchModels).not.toHaveBeenCalled();
    expect(mockCreateComponent).not.toHaveBeenCalled();
  });

  it("returns 429 when the agentMutate rate limit refuses", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      new Response("Rate limited", { status: 429 }) as never,
    );
    const res = await POST(post(validBody));
    expect(res.status).toBe(429);
    expect(mockFetchModels).not.toHaveBeenCalled();
    expect(mockCreateComponent).not.toHaveBeenCalled();
  });

  it("returns 400 for invalid JSON", async () => {
    const res = await POST(
      new Request("http://localhost/api/agents/builder", {
        method: "POST",
        body: "{not json",
      }),
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Invalid JSON body");
  });

  it("returns 400 with details on schema failure", async () => {
    const res = await POST(post({ ...validBody, name: "" }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("Validation failed");
    expect(body.details).toBeTruthy();
  });

  it("returns 400 for a model outside the platform catalog", async () => {
    const res = await POST(
      post({ ...validBody, model: { provider: "openai", id: "gpt-nope" } }),
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("gpt-nope");
  });

  it("returns 400 for a tool outside the builder palette", async () => {
    const res = await POST(
      post({ ...validBody, tools: [{ name: "shell_exec" }] }),
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("shell_exec");
  });

  it("returns 400 for an unknown connector", async () => {
    const res = await POST(post({ ...validBody, connectors: ["not-a-connector"] }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("not-a-connector");
  });

  it("rejects approval settings for an unselected tool", async () => {
    const res = await POST(post({
      ...validBody,
      approvals: { tools: ["composio:notion"], connectors: [] },
    }));
    expect(res.status).toBe(400);
  });

  it("returns 402 when the org agent cap is reached", async () => {
    vi.mocked(checkAgentCountLimit).mockResolvedValue(
      NextResponse.json({ error: "Agent cap reached" }, { status: 402 }),
    );
    const res = await POST(post(validBody));
    expect(res.status).toBe(402);
    expect(mockCreateComponent).not.toHaveBeenCalled();
  });

  it("maps AgentOS catalog failures to their status", async () => {
    mockFetchModels.mockRejectedValue(new AgentosError(503, "AgentOS offline"));
    const res = await POST(post(validBody));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("AgentOS offline");
    expect(mockCreateComponent).not.toHaveBeenCalled();
  });

  it("maps unexpected AgentOS failures to 502", async () => {
    mockFetchTools.mockRejectedValue(new Error("network down"));
    const res = await POST(post(validBody));
    expect(res.status).toBe(502);
    expect(mockCreateComponent).not.toHaveBeenCalled();
  });

  it("creates the local row + AgentOS component and returns 201", async () => {
    const res = await POST(post(validBody));
    expect(res.status).toBe(201);
    const body = await res.json();

    // Public shape: secrets stripped, provenance preserved, platform
    // infrastructure (endpoint) hidden for builder agents.
    expect(body.id).toBeTruthy();
    expect(body.name).toBe("Helper");
    expect(body.origin).toBe("builder");
    expect(body.authorUserId).toBe(authorId);
    expect(body.authMode).toBe("jwt");
    expect(body.hasJwtSecret).toBe(false);
    expect(body.endpoint).toBeUndefined();
    expect(body.remoteAgentId).toBeUndefined();
    expect(body.requirements).toEqual({
      // requiresKey round-trips from the catalog's requires_key — this
      // assertion is load-bearing: a zod schema that strips the field
      // (the undeclared-key default) would satisfy this toEqual and hide
      // the strip from every downstream reader.
      model: {
        provider: "openai",
        id: "gpt-4o-mini",
        platformTier: true,
        requiresKey: true,
        // The declared dep key + registry binding name round-trip from the
        // catalog — load-bearing the same way requiresKey is.
        depKey: "openai_api_key",
        name: "OpenAIChat",
      },
      tools: [
        {
          name: "web_search",
          label: "Web search (DuckDuckGo)",
          requiresKey: null,
          // The toolkit slug is the provider identity — present even for
          // keyless tools (multi-credential toolkits need it later).
          provider: "duckduckgo",
          platformFallback: false,
          credentials: [],
        },
      ],
      connectors: [],
    });

    // The AgentOS component carries the server-derived config (spike
    // contract shape) with the local id as component_id.
    expect(mockCreateComponent).toHaveBeenCalledWith(
      expect.objectContaining({
        componentId: expect.any(String),
        name: "Helper",
        description: "A helper agent",
        config: expect.objectContaining({
          id: expect.any(String),
          // The binding name rides along — agno's registry matches (id,
          // name), which disambiguates same-id API doors.
          model: { id: "gpt-4o-mini", name: "OpenAIChat" },
          instructions: ["Be helpful."],
          tools: [
            {
              name: "web_search",
              parameters: TOOLS[0].parameters,
            },
          ],
        }),
      }),
    );

    // The row is persisted and resolvable in the org.
    const stored = await getAgent(body.id, testOrg);
    expect(stored).not.toBeNull();
    expect(stored!.origin).toBe("builder");
    expect(stored!.authorUserId).toBe(authorId);
    expect(stored!.remoteAgentId).toBeTruthy();
  });

  it("compensates the local delete when the AgentOS create fails", async () => {
    mockCreateComponent.mockRejectedValue(new AgentosError(503, "AgentOS offline"));
    const res = await POST(post(validBody));
    expect(res.status).toBe(503);
    const remaining = await listAgents(testOrg, { bypassOrgScope: true });
    expect(remaining).toHaveLength(0);
    // Best-effort platform-side compensation too: if the POST actually
    // succeeded server-side but the response timed out, the component
    // would otherwise exist platform-side with no local trace. A normal
    // failure (nothing created) still attempts the delete — 404s are
    // swallowed. The id is server-generated (12-hex), captured loosely.
    expect(mockDeleteComponent).toHaveBeenCalledTimes(1);
    expect(mockDeleteComponent).toHaveBeenCalledWith(expect.stringMatching(/^[0-9a-f]{12}$/));
  });

  it("returns 503 when the builder endpoint is not configured", async () => {
    agentosState.enabled = false;
    const res = await POST(post(validBody));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toContain("not enabled");
    const remaining = await listAgents(testOrg, { bypassOrgScope: true });
    expect(remaining).toHaveLength(0);
  });

  // LAST: this file has no per-test mock clearing (see the not-called
  // assertions above), so any test that lets mockCreateComponent fire must
  // come after them. This one calls it by design.
  it("publishes and stores approvals using the selected tool names and stable connector IDs", async () => {
    const row = await upsertConnector({
      orgId: testOrg,
      name: "github",
      url: "https://mcp.example.com/gh",
    });
    const res = await POST(post({
      ...validBody,
      connectors: ["github"],
      approvals: { tools: ["web_search"], connectors: ["github"], mcpTools: { github: { create_issue: "off" } } },
    }));
    expect(res.status).toBe(201);
    // The published config references the connector's ID — the platform
    // registry's key namespace — never the org-facing name.
    const config = mockCreateComponent.mock.calls.at(-1)![0].config as Record<string, unknown>;
    expect(config.connectors).toEqual([row.id]);
    const approvals = { tools: ["web_search"], connectors: [row.id], mcpTools: { [row.id]: { create_issue: "off" } } };
    expect(config.tool_approvals).toEqual(approvals);
    expect(mockEnsurePlatformConnectors).toHaveBeenLastCalledWith([
      { id: row.id, url: row.url, name: "github" },
    ]);
    // The local requirements snapshot carries {id, name} pairs — the id is
    // the stable reference (stored config + dispatcher wire contract), the
    // name is for gate copy.
    const body = await res.json();
    const stored = await getAgent(body.id, testOrg);
    expect(stored?.requirements?.approvals).toEqual(approvals);
    expect(stored?.requirements?.connectors).toEqual([
      { id: row.id, name: "github" },
    ]);
  });

  // LAST as well: this POST fires mockCreateComponent by design, and the
  // file has no per-test mock clearing — it must stay after every
  // not-called assertion above, for the same reason the connector test
  // does.
  it("stamps the row's component_version with the create response's current_version (#446, #459)", async () => {
    // The stamp's source is the createAgentosComponent RESPONSE's
    // current_version — the created component's initial version. A
    // distinctive value (7, not the beforeEach default 1) proves the
    // stamp rode the response rather than any hard-coded or defaulted
    // number.
    mockCreateComponent.mockResolvedValue({
      component_id: "comp-1",
      component_type: "agent",
      current_version: 7,
      deleted_at: null,
    });
    const res = await POST(post(validBody));
    expect(res.status).toBe(201);
    const body = await res.json();
    const stored = await getAgent(body.id, testOrg);
    expect(stored?.componentVersion).toBe(7);
  });
});
