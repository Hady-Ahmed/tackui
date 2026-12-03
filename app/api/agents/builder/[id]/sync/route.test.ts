import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";

// AGENTOS env must be set before lib/config/agentos is imported.
vi.hoisted(() => {
  process.env.AGENTOS_BASE_URL = "http://agentos.test";
  process.env.AGENTOS_JWT_SECRET = "b".repeat(64);
});

// Partial auth mock: getCurrentUser controllable (401 test), getSyntheticAdmin real.
const mockGetCurrentUser = vi.fn();
vi.mock("@/lib/auth/context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/context")>();
  return { ...actual, getCurrentUser: (...a: unknown[]) => mockGetCurrentUser(...a) };
});

// Rate limiter always allows.
vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));

// Mock every AgentOS round trip the sync composes (plus the ones the real
// installBuilderTemplate fixture needs); the pure helpers
// (resolveBuilderModel, knowledgeRefOf, AgentosError) and the store's own
// publish primitives stay real via importOriginal.
const mockGetComponent = vi.fn();
const mockGetCurrentConfig = vi.fn();
const mockUpdateConfig = vi.fn();
const mockCreateComponent = vi.fn();
const mockDeleteComponent = vi.fn();
const mockFetchModels = vi.fn();
const mockFetchToolFns = vi.fn();
const mockFetchKnowledgeConfig = vi.fn();
const mockCopyCorpus = vi.fn();
const mockDeleteCorpus = vi.fn();
vi.mock("@/lib/agents/builder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agents/builder")>();
  return {
    ...actual,
    getAgentosComponent: (...a: unknown[]) => mockGetComponent(...a),
    getAgentosCurrentConfig: (...a: unknown[]) => mockGetCurrentConfig(...a),
    updateAgentosConfig: (...a: unknown[]) => mockUpdateConfig(...a),
    createAgentosComponent: (...a: unknown[]) => mockCreateComponent(...a),
    deleteAgentosComponent: (...a: unknown[]) => mockDeleteComponent(...a),
    fetchAgentosModels: (...a: unknown[]) => mockFetchModels(...a),
    fetchBuilderTools: (...a: unknown[]) => mockFetchToolFns(...a),
    fetchKnowledgeConfig: (...a: unknown[]) => mockFetchKnowledgeConfig(...a),
    copyKnowledgeCorpus: (...a: unknown[]) => mockCopyCorpus(...a),
    deleteKnowledgeCorpus: (...a: unknown[]) => mockDeleteCorpus(...a),
  };
});

import { POST } from "./route";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { AgentosError } from "@/lib/agents/builder";
import {
  createAgent,
  deleteAgent,
  getAgent,
  listAgents,
} from "@/lib/agents/agent-store";
import {
  publishBuilderTemplate,
  installBuilderTemplate,
  unpublishBuilderTemplate,
} from "@/lib/catalog/template-store";
import type { AgentRequirements } from "@/lib/agents/agents.config";
import {
  createKnowledgeBase,
  listKnowledgeBases,
} from "@/lib/agents/kb-store";
import { upsertConnector } from "@/lib/connectors/connector-store";
import { getSyntheticAdmin } from "@/lib/auth/context";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";

const MODELS = [
  { provider: "openai", id: "gpt-4o-mini", platform_tier: true, requires_key: true, dep_key: "openai_api_key", name: "OpenAIChat" },
];

// Label omitted deliberately: buildRequirements maps an empty/absent
// catalog label to undefined, so the 409-revert's re-derivation
// reproduces the install-shaped snapshot byte-for-byte.
const TOOLS = [
  {
    name: "tavily_search",
    requires_key: "tavily_api_key",
    toolkit: "tavily",
    platform_fallback: false,
    credentials: [{ dep_key: "tavily_api_key", label: "Tavily API Key" }],
  },
];

const CONTRACT = { provider: "openai", model: "text-embedding-3-small" };

const sourceRequirements: AgentRequirements = {
  model: {
    provider: "openai",
    id: "gpt-4o-mini",
    platformTier: true,
    requiresKey: true,
    depKey: "openai_api_key",
    name: "OpenAIChat",
  },
  tools: [
    {
      name: "tavily_search",
      requiresKey: "tavily_api_key",
      provider: "tavily",
      platformFallback: false,
      credentials: [{ depKey: "tavily_api_key", label: "Tavily API Key" }],
    },
  ],
  connectors: [{ id: "conn-1", name: "Team-MCP" }],
  knowledge: CONTRACT,
};

/** The author's stored config — the transplant base. `knowledgeRef` names
 *  the author's corpus storage key when attached. */
const sourceConfig = (knowledgeRef?: string): Record<string, unknown> => ({
  id: "comp-src-1",
  name: "Source Agent",
  model: { id: "gpt-4o-mini", name: "OpenAIChat" },
  instructions: ["Be helpful."],
  add_history_to_context: true,
  num_history_runs: 10,
  tools: [{ name: "tavily_search", parameters: { type: "object" } }],
  connectors: ["conn-1"],
  ...(knowledgeRef ? { knowledge: { name: knowledgeRef } } : {}),
});

/** The installer's own stored config — exactly what the install published:
 *  the source's config re-stamped with the copy's component identity and
 *  its own knowledge ref (the ref that must survive the sync). */
const installerConfig = (
  remoteId: string,
  knowledgeRef?: string,
): Record<string, unknown> => ({
  ...sourceConfig(knowledgeRef),
  id: remoteId,
  name: "Weather Pro",
});

function componentFixture(
  componentId: string,
  currentVersion: number,
  overrides: Record<string, unknown> = {},
) {
  return {
    id: componentId,
    component_id: componentId,
    component_type: "agent",
    name: "Fixture",
    current_version: currentVersion,
    deleted_at: null,
    ...overrides,
  };
}

let testOrg: string;
let installerId: string;
const AUTHOR = "author-user-1";
const AUTHOR_ORG = "author-org-1";

let installedAgentId: string;
let installedRemoteId: string | undefined;
let sourceAgentId: string;
let sourceKbKey: string | undefined;
let installerKbKey: string | undefined;

async function createSourceFixture(updatedAt: Date): Promise<string> {
  const source = await createAgent(
    {
      name: "Source Agent",
      description: "The author's agent",
      endpoint: "http://agentos.test/agui/comp-src-1",
      authMode: "jwt",
      origin: "builder",
      authorUserId: AUTHOR,
      remoteAgentId: "comp-src-1",
      requirements: sourceRequirements,
    },
    AUTHOR_ORG,
  );
  // Deterministic version moment: the install stamps the row from this
  // value and the up-to-date comparison reads it back.
  await query(`UPDATE agents SET updated_at = $1 WHERE id = $2`, [
    updatedAt,
    source.id,
  ]);
  return source.id;
}

/** The author's shareable source KB — its storage key is the ref the
 *  source config carries, so the install resolves the "copied" state and
 *  the fixture is consistent (config ref ⇔ snapshot contract). */
async function seedSourceKb(): Promise<string> {
  const kb = await createKnowledgeBase(
    { name: "Company Policies", createdBy: AUTHOR, shareableOnPublish: true },
    AUTHOR_ORG,
  );
  return kb.storageKey;
}

async function seedInstall() {
  const listing = (
    await publishBuilderTemplate({
      sourceAgentId: sourceAgentId,
      authorUserId: AUTHOR,
      authorOrgId: AUTHOR_ORG,
      card: {
        name: "Weather Pro",
        tagline: "Live forecasts",
        description: "Forecasts by city",
      },
    })
  ).listing;
  const result = await installBuilderTemplate(listing, testOrg, installerId);
  installedAgentId = result.agent.id;
  installedRemoteId = result.agent.remoteAgentId;
  // The installer's fresh KB's storage key — what their own config
  // references after the install.
  const kbs = await listKnowledgeBases(testOrg);
  installerKbKey = kbs.find((k) => k.createdBy === installerId)?.storageKey;
}

async function syncAgent(agentId: string) {
  return POST(
    new Request(`http://localhost/api/agents/builder/${agentId}`, {
      method: "POST",
    }),
    { params: Promise.resolve({ id: agentId }) },
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  await runMigrations();
  const synthetic = await getSyntheticAdmin();
  testOrg = synthetic.orgId;
  installerId = synthetic.id;
  mockGetCurrentUser.mockImplementation(async () => synthetic);
  mockGetComponent.mockImplementation(async (componentId: string) =>
    componentId === "comp-src-1"
      ? componentFixture("comp-src-1", 7)
      : componentFixture(componentId, 3),
  );
  mockGetCurrentConfig.mockImplementation(async (componentId: string) =>
    componentId === "comp-src-1"
      ? sourceConfig(sourceKbKey)
      : installerConfig(installedRemoteId ?? "comp-inst-1", installerKbKey),
  );
  mockUpdateConfig.mockResolvedValue(undefined);
  mockCreateComponent.mockResolvedValue(componentFixture("comp-new", 1));
  mockDeleteComponent.mockResolvedValue(undefined);
  mockFetchModels.mockResolvedValue(MODELS);
  mockFetchToolFns.mockResolvedValue(TOOLS);
  mockFetchKnowledgeConfig.mockResolvedValue({
    enabled: true,
    ...CONTRACT,
  });
  mockCopyCorpus.mockResolvedValue({ target: "kb-copy-target", copied: 4 });
  mockDeleteCorpus.mockResolvedValue(undefined);
  // Clean slate for both orgs.
  for (const org of [testOrg, AUTHOR_ORG]) {
    for (const a of await listAgents(org, { bypassOrgScope: true })) {
      await deleteAgent(a.id, org, { bypassOrgScope: true });
    }
  }
  await query(`DELETE FROM agent_templates`);
  await query(`DELETE FROM thread_metadata`);
  await query(`DELETE FROM agent_runs`);
  await query(`DELETE FROM knowledge_bases`);
  sourceAgentId = await createSourceFixture(new Date("2026-12-01T00:00:00Z"));
  sourceKbKey = await seedSourceKb();
  await upsertConnector({
    orgId: testOrg,
    id: "conn-1",
    name: "Team-MCP",
    url: "http://conn.example.com/mcp",
  });
  await seedInstall();
});

afterEach(async () => {
  for (const org of [testOrg, AUTHOR_ORG]) {
    for (const a of await listAgents(org, { bypassOrgScope: true })) {
      await deleteAgent(a.id, org, { bypassOrgScope: true });
    }
  }
  await query(`DELETE FROM agent_templates`);
  await query(`DELETE FROM thread_metadata`);
  await query(`DELETE FROM agent_runs`);
  await query(`DELETE FROM knowledge_bases`);
});

describe("POST /api/agents/builder/[id]/sync", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetCurrentUser.mockResolvedValue(null);
    const res = await syncAgent(installedAgentId);
    expect(res.status).toBe(401);
  });

  it("returns 429 when the agentMutate rate limit refuses", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      new Response("Rate limited", { status: 429 }) as never,
    );
    const res = await syncAgent(installedAgentId);
    expect(res.status).toBe(429);
    // Only the fixture's install-time call — the refused request made none.
    expect(mockGetComponent).toHaveBeenCalledTimes(1);
  });

  it("returns 404 for an unknown agent", async () => {
    const res = await syncAgent("nope");
    expect(res.status).toBe(404);
  });

  it("returns 404 for a non-install row (the caller's own builder agent)", async () => {
    const own = await createAgent(
      {
        name: "Own Builder",
        description: "The caller's builder agent",
        endpoint: "http://agentos.test/agui/comp-own-1",
        authMode: "jwt",
        origin: "builder",
        authorUserId: installerId,
        remoteAgentId: "comp-own-1",
        requirements: sourceRequirements,
      },
      testOrg,
    );
    const before = mockGetComponent.mock.calls.length;
    const res = await syncAgent(own.id);
    expect(res.status).toBe(404);
    expect(mockGetComponent).toHaveBeenCalledTimes(before);
  });

  it("returns 404 for a manual agent", async () => {
    const manual = await createAgent(
      {
        name: "Manual",
        description: "A manual agent",
        endpoint: "http://backend.example.com",
        authMode: "none",
      },
      testOrg,
    );
    const res = await syncAgent(manual.id);
    expect(res.status).toBe(404);
  });

  it("returns 403 for a non-author org member (someone else's owned copy)", async () => {
    // A second install of a second listing into the caller's org, owned
    // by ANOTHER installer — the row is org-visible but not theirs.
    const secondSource = await createAgent(
      {
        name: "Second Source",
        description: "Another author's agent",
        endpoint: "http://agentos.test/agui/comp-src-2",
        authMode: "jwt",
        origin: "builder",
        authorUserId: AUTHOR,
        remoteAgentId: "comp-src-2",
        requirements: sourceRequirements,
      },
      AUTHOR_ORG,
    );
    const secondListing = (
      await publishBuilderTemplate({
        sourceAgentId: secondSource.id,
        authorUserId: AUTHOR,
        authorOrgId: AUTHOR_ORG,
        card: {
          name: "Weather Pro Two",
          tagline: "Live forecasts two",
          description: "Forecasts by city",
        },
      })
    ).listing;
    const foreign = await installBuilderTemplate(
      secondListing,
      testOrg,
      "other-member",
    );
    expect(foreign.agent.authorUserId).toBe("other-member");

    const res = await syncAgent(foreign.agent.id);
    expect(res.status).toBe(403);
  });

  it("answers 409 'no update available' when the author deleted their agent", async () => {
    await deleteAgent(sourceAgentId, AUTHOR_ORG);
    const res = await syncAgent(installedAgentId);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe("No update is available for this agent.");
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("answers 409 'no update available' when the source component is soft-deleted", async () => {
    mockGetComponent.mockImplementation(async (componentId: string) =>
      componentId === "comp-src-1"
        ? componentFixture("comp-src-1", 7, { deleted_at: 1 })
        : componentFixture(componentId, 3),
    );
    const res = await syncAgent(installedAgentId);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe("No update is available for this agent.");
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("answers 409 'paused' when the listing is not live", async () => {
    await unpublishBuilderTemplate(sourceAgentId);
    const res = await syncAgent(installedAgentId);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe(
      "No update is available — the listing is currently paused.",
    );
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("answers 409 with the author-side copy when the author's model left the catalog", async () => {
    // Stale stamp — the up-to-date no-op is checked first, so this test
    // needs the source to actually have a newer version to pull.
    await query(`UPDATE agents SET updated_at = $1 WHERE id = $2`, [
      new Date("2026-12-02T00:00:00Z"),
      sourceAgentId,
    ]);
    mockFetchModels.mockResolvedValue([
      { provider: "other", id: "model-x", platform_tier: true, requires_key: true, dep_key: "other_api_key", name: "Other" },
    ]);
    const res = await syncAgent(installedAgentId);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe(
      "The author's latest version uses a model that's no longer available — ask the author to update the listing.",
    );
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("answers 200 no-op when up to date even if the author's model left the catalog — nothing to pull, no resolution needed", async () => {
    mockFetchModels.mockResolvedValue([
      { provider: "other", id: "model-x", platform_tier: true, requires_key: true, dep_key: "other_api_key", name: "Other" },
    ]);
    const res = await syncAgent(installedAgentId);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.updated).toBe(false);
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("answers 200 no-op when the source is up to date — no version bump, stamp untouched", async () => {
    const res = await syncAgent(installedAgentId);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.updated).toBe(false);
    expect(mockUpdateConfig).not.toHaveBeenCalled();
    const row = await getAgent(installedAgentId, testOrg);
    expect(row?.installedTemplateUpdatedAt).toBe("2026-12-01T00:00:00.000Z");
  });

  it("publishes the author's config as the next version on the installer's component EXCEPT the knowledge block, bumps the stamp, and preserves threads", async () => {
    // The author edits their agent after the install — the version moment
    // the sync must pull.
    await query(`UPDATE agents SET updated_at = $1 WHERE id = $2`, [
      new Date("2026-12-02T00:00:00Z"),
      sourceAgentId,
    ]);
    // A thread row survives because the agent id never changes.
    await query(
      `INSERT INTO thread_metadata (thread_id, agent_id, user_id, org_id)
       VALUES ($1, $2, $3, $4)`,
      ["thread-sync-1", installedAgentId, installerId, testOrg],
    );

    const res = await syncAgent(installedAgentId);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.updated).toBe(true);

    // Exactly one config publish, guarded on the INSTALLER's component.
    expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
    const [componentId, config, guard] = mockUpdateConfig.mock.calls[0] as [
      string,
      Record<string, unknown>,
      number,
    ];
    const installer = await getAgent(installedAgentId, testOrg);
    expect(componentId).toBe(installedRemoteId);
    expect(guard).toBe(3);

    // Transplants verbatim from the author's config…
    expect(config.model).toEqual({ id: "gpt-4o-mini", name: "OpenAIChat" });
    expect(config.instructions).toEqual(["Be helpful."]);
    expect(config.tools).toEqual([
      { name: "tavily_search", parameters: { type: "object" } },
    ]);
    expect(config.connectors).toEqual(["conn-1"]);
    expect(config.add_history_to_context).toBe(true);
    // …re-stamped with the installer's component identity…
    expect(config.id).toBe(installedRemoteId);
    expect(config.name).toBe("Weather Pro");
    // …and the knowledge ref is the INSTALLER's own — the author's ref
    // (their corpus) never transplants.
    expect(config.knowledge).toEqual({ name: installerKbKey });

    // The row: same id (threads intact), the requirements snapshot is the
    // author's EXCEPT the knowledge block, which stays the installer's
    // byte-identical (the install froze the same contract).
    expect(installer?.id).toBe(installedAgentId);
    expect(installer?.requirements?.model).toEqual(sourceRequirements.model);
    expect(installer?.requirements?.tools).toEqual(sourceRequirements.tools);
    expect(installer?.requirements?.connectors).toEqual(
      sourceRequirements.connectors,
    );
    expect(installer?.requirements?.knowledge).toEqual(
      sourceRequirements.knowledge,
    );

    // The stamp is the SOURCE's updated_at (the version moment pulled).
    expect(installer?.installedTemplateUpdatedAt).toBe(
      "2026-12-02T00:00:00.000Z",
    );

    // The thread row is untouched (the agent id never changed).
    const threads = await query<{ count: number }>(
      `SELECT count(*)::int AS count FROM thread_metadata WHERE agent_id = $1`,
      [installedAgentId],
    );
    expect(threads.rows[0]?.count).toBe(1);
  });

  it("maps a version-guard 409 to 'just updated — reload and try again' and reverts the local half", async () => {
    await query(`UPDATE agents SET updated_at = $1 WHERE id = $2`, [
      new Date("2026-12-02T00:00:00Z"),
      sourceAgentId,
    ]);
    mockUpdateConfig.mockRejectedValueOnce(
      new AgentosError(409, "version conflict"),
    );

    const res = await syncAgent(installedAgentId);

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toMatch(/reload and try again/);
    // The revert: the platform's current config (the concurrent editor's)
    // is what the snapshot is re-derived from — which for this fixture is
    // the install-shaped config, i.e. the pre-sync state — and the stamp
    // is restored to the pre-sync value (a config edit never touches it).
    const row = await getAgent(installedAgentId, testOrg);
    expect(row?.requirements).toEqual(sourceRequirements);
    expect(row?.installedTemplateUpdatedAt).toBe("2026-12-01T00:00:00.000Z");
  });

  it("reverts to the pre-sync snapshot and stamp when the publish fails on a transport error", async () => {
    await query(`UPDATE agents SET updated_at = $1 WHERE id = $2`, [
      new Date("2026-12-02T00:00:00Z"),
      sourceAgentId,
    ]);
    mockUpdateConfig.mockRejectedValueOnce(new AgentosError(503, "down"));

    const res = await syncAgent(installedAgentId);

    expect(res.status).toBe(503);
    const row = await getAgent(installedAgentId, testOrg);
    expect(row?.installedTemplateUpdatedAt).toBe("2026-12-01T00:00:00.000Z");
    expect(row?.requirements).toEqual(sourceRequirements);
  });
});
