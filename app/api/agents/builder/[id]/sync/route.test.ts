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
  deleteTemplate,
} from "@/lib/catalog/template-store";
import type { AgentRequirements } from "@/lib/agents/agents.config";
import {
  createKnowledgeBase,
  listKnowledgeBases,
} from "@/lib/agents/kb-store";
import { upsertConnector } from "@/lib/connectors/connector-store";
import { discoverMcpTools } from "@/lib/connectors/mcp-discovery";
import { getSyntheticAdmin } from "@/lib/auth/context";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";

vi.mock("@/lib/connectors/mcp-discovery", () => ({ discoverMcpTools: vi.fn() }));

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

// Deliberately DIFFERENT from the author's CONTRACT: the byte-identity pin
// must discriminate "the installer's contract was preserved" (correct) from
// "the author's contract transplanted" (the bug the pin exists to catch) —
// same-contract fixtures can't tell the two apart.
const INSTALLER_CONTRACT = { provider: "cohere", model: "embed-english-v3.0" };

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
  connectors: [],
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
  ...(knowledgeRef ? { knowledge: { name: knowledgeRef } } : {}),
});

/** The author's snapshot minus its knowledge block — the detached-installer
 *  row's stored shape, and the shape a knowledge-less sync must land. */
const sourceRequirementsWithoutKnowledge: AgentRequirements = {
  model: sourceRequirements.model,
  tools: sourceRequirements.tools,
  connectors: sourceRequirements.connectors,
};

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
let installedListingId: string;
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
  // The source's component-version stamp (#446) mirrors the platform
  // fixture (comp-src-1 at version 7) — what the builder create route
  // establishes. The install records exactly this value; the gate opens
  // only when a test publishes a NEWER version (8).
  await query(`UPDATE agents SET component_version = 7 WHERE id = $1`, [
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
  const sourceKb = (await listKnowledgeBases(AUTHOR_ORG)).find((kb) => kb.storageKey === sourceKbKey);
  const listing = (
    await publishBuilderTemplate({
      sourceAgentId: sourceAgentId,
      authorUserId: AUTHOR,
      authorOrgId: AUTHOR_ORG,
      card: {
        name: "Weather Pro",
        tagline: "Live forecasts",
        description: "Forecasts by city",
        sharedKnowledgeBaseId: sourceKb?.id,
      },
    })
  ).listing;
  installedListingId = listing.id;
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

/** The #436 shape: the checked dialog POSTs a JSON body carrying the
 *  merge flag; `undefined` sends the body-less #434 shape. */
function syncAgentMerging(agentId: string, body?: unknown) {
  return POST(
    new Request(`http://localhost/api/agents/builder/${agentId}`, {
      method: "POST",
      ...(body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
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
  it("repairs a saved MCP binding without pulling another recipe or changing the installed version", async () => {
    const replacement = await upsertConnector({
      orgId: testOrg, name: "new-local-search", url: "https://workspace.test/mcp",
    });
    const tools = [{ name: "find", signature: "a".repeat(64) }];
    vi.mocked(discoverMcpTools).mockResolvedValue(tools);
    const catalogMcp = { id: "author-server", name: "Author search", tools };
    const existing = await getAgent(installedAgentId, testOrg);
    await query("UPDATE agents SET requirements = $1 WHERE id = $2", [
      JSON.stringify({ ...existing!.requirements, connectors: [{ id: "old-local", name: "Old search", catalogMcp }] }),
      installedAgentId,
    ]);
    mockGetCurrentConfig.mockResolvedValue({
      ...installerConfig(installedRemoteId!, installerKbKey),
      connectors: ["old-local"],
      instructions: ["Keep my installed version."],
    });
    const preview = await syncAgentMerging(installedAgentId, { repairMcp: true });
    expect(preview.status).toBe(409);
    expect(await preview.json()).toMatchObject({
      code: "MCP_SETUP_REQUIRED",
      mcpSetup: { requirements: [{ id: catalogMcp.id, tools: ["find"] }] },
    });
    expect(mockUpdateConfig).not.toHaveBeenCalled();

    const response = await syncAgentMerging(installedAgentId, {
      repairMcp: true,
      mcpServers: [{ requiredId: catalogMcp.id, serverId: replacement.id }],
    });
    expect(response.status).toBe(200);
    expect(mockUpdateConfig).toHaveBeenCalledWith(installedRemoteId, expect.objectContaining({
      instructions: ["Keep my installed version."], connectors: [replacement.id], knowledge: { name: installerKbKey },
    }), 3);
    const after = await getAgent(installedAgentId, testOrg);
    expect(after?.requirements?.connectors).toEqual([{ id: replacement.id, name: replacement.name, catalogMcp }]);
    expect(after?.installedSourceVersion).toBe(existing?.installedSourceVersion);
  });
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

  it("answers 409 'no update available' when the listing is gone", async () => {
    // The author deleted their template entirely — the install row dangles
    // (plain source_template_id column, no FK by design) and there is
    // nothing to sync from.
    await deleteTemplate(installedListingId);
    const res = await syncAgent(installedAgentId);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe("No update is available for this agent.");
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("answers 409 'no update available' when the author deleted their agent", async () => {
    await deleteAgent(sourceAgentId, AUTHOR_ORG);
    const res = await syncAgent(installedAgentId);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe("No update is available for this agent.");
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("answers 409 'no update available' when the listing's author claim is not the source agent's author (#439)", async () => {
    // The impossible state, manufactured honestly: every server-generated
    // flow stamps the listing's author from the source agent's author, so
    // a divergence can only exist if the listing's claim drifted from its
    // source row — the exact unchecked claim #439 flagged. ONE raw UPDATE
    // on the listing row; the ORG side stays valid (author_org_id still
    // resolves the source through the claimed pair), so the refusal below
    // can only be the AUTHOR invariant — not the org-scoped read failing,
    // not the source-gone arm, not the soft-deleted arm.
    await query(
      `UPDATE agent_templates SET author_user_id = 'some-other-user' WHERE id = $1`,
      [installedListingId],
    );
    // The org side stays by-construction (the route comment's claim,
    // asserted as documentation): the route's exact org-scoped read still
    // resolves the source row — same org, builder origin, live remote id,
    // ORIGINAL author. Only the listing's AUTHOR claim is now foreign.
    const source = await getAgent(sourceAgentId, AUTHOR_ORG);
    expect(source).not.toBeNull();
    expect(source?.origin).toBe("builder");
    expect(source?.remoteAgentId).toBe("comp-src-1");
    expect(source?.authorUserId).toBe(AUTHOR);

    // The mismatch 409 fires BEFORE the source component read — nothing
    // at all reaches the AgentOS, not even a read (stronger than "no
    // pull"): every AgentOS read mock is pinned to its pre-request count,
    // so even an exotic reordering that fetches models/tools/knowledge
    // config ahead of the author gate fails here. The before-counts
    // exclude the fixture's own install-time calls.
    const beforeComponents = mockGetComponent.mock.calls.length;
    const beforeConfigReads = mockGetCurrentConfig.mock.calls.length;
    const beforeCopies = mockCopyCorpus.mock.calls.length;
    const beforeModels = mockFetchModels.mock.calls.length;
    const beforeToolFns = mockFetchToolFns.mock.calls.length;
    const beforeKbConfigs = mockFetchKnowledgeConfig.mock.calls.length;
    const res = await syncAgent(installedAgentId);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe("No update is available for this agent.");
    expect(mockGetComponent).toHaveBeenCalledTimes(beforeComponents);
    expect(mockGetCurrentConfig).toHaveBeenCalledTimes(beforeConfigReads);
    expect(mockFetchModels).toHaveBeenCalledTimes(beforeModels);
    expect(mockFetchToolFns).toHaveBeenCalledTimes(beforeToolFns);
    expect(mockFetchKnowledgeConfig).toHaveBeenCalledTimes(beforeKbConfigs);
    // No write-side either: no config publish, no corpus merge.
    expect(mockUpdateConfig).not.toHaveBeenCalled();
    expect(mockCopyCorpus).toHaveBeenCalledTimes(beforeCopies);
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

  it("answers 409 'saved configuration is incomplete' when the source lost its requirements snapshot", async () => {
    // The publish gate's invariant: a snapshot-less source would sync an
    // ungated copy — the route refuses with author-side copy.
    await query(`UPDATE agents SET requirements = NULL WHERE id = $1`, [
      sourceAgentId,
    ]);
    await query(`UPDATE agents SET component_version = $1 WHERE id = $2`, [
      8,
      sourceAgentId,
    ]);
    const res = await syncAgent(installedAgentId);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe(
      "The author's agent can't be synced — its saved configuration is incomplete.",
    );
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("answers 409 'no update available' when the author's stored config is empty", async () => {
    mockGetCurrentConfig.mockImplementation(async (componentId: string) =>
      componentId === "comp-src-1"
        ? undefined
        : installerConfig(installedRemoteId ?? "comp-inst-1", installerKbKey),
    );
    await query(`UPDATE agents SET component_version = $1 WHERE id = $2`, [
      8,
      sourceAgentId,
    ]);
    const res = await syncAgent(installedAgentId);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe("No update is available for this agent.");
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("returns 404 'Agent not found' when the installer's own component is soft-deleted", async () => {
    mockGetComponent.mockImplementation(async (componentId: string) =>
      componentId === "comp-src-1"
        ? componentFixture("comp-src-1", 7)
        : componentFixture(componentId, 3, { deleted_at: 1 }),
    );
    await query(`UPDATE agents SET component_version = $1 WHERE id = $2`, [
      8,
      sourceAgentId,
    ]);
    const res = await syncAgent(installedAgentId);
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toBe("Agent not found");
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("returns 404 'Agent not found' when the row vanishes mid-sync (the store answers false)", async () => {
    // The org deletes their copy after the route's initial read: the
    // store's UPDATE matches nothing and answers false, which the route
    // maps to 404 without publishing any config.
    mockFetchModels.mockImplementation(async () => {
      await deleteAgent(installedAgentId, testOrg);
      return MODELS;
    });
    await query(`UPDATE agents SET component_version = $1 WHERE id = $2`, [
      8,
      sourceAgentId,
    ]);
    const res = await syncAgent(installedAgentId);
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toBe("Agent not found");
    expect(mockUpdateConfig).not.toHaveBeenCalled();
    expect(await getAgent(installedAgentId, testOrg)).toBeNull();
  });

  it("answers 500 and writes nothing when the knowledge contract fails the snapshot boundary", async () => {
    // The crash-window divergence: the installer's config references a
    // corpus but their snapshot carries no contract, so the route
    // re-freezes the contract from the capability signal — and a signal
    // that names no embedder (enabled + blank, what the service's own
    // read refuses) must fail the snapshot boundary loudly: 500, no
    // local write, no config publish.
    await query(`UPDATE agents SET requirements = $1 WHERE id = $2`, [
      JSON.stringify(sourceRequirementsWithoutKnowledge),
      installedAgentId,
    ]);
    await query(`UPDATE agents SET component_version = $1 WHERE id = $2`, [
      8,
      sourceAgentId,
    ]);
    mockFetchKnowledgeConfig.mockResolvedValueOnce({
      enabled: true,
      provider: "",
      model: "",
    });

    const res = await syncAgent(installedAgentId);

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("Couldn't sync this agent — please try again.");
    expect(mockUpdateConfig).not.toHaveBeenCalled();
    const fresh = await getAgent(installedAgentId, testOrg);
    expect(fresh?.requirements).toEqual(sourceRequirementsWithoutKnowledge);
    expect(fresh?.installedTemplateUpdatedAt).toBe("2026-12-01T00:00:00.000Z");
  });

  it("answers 409 with the author-side copy when the author's model left the catalog", async () => {
    // Stale stamp — the up-to-date no-op is checked first, so this test
    // needs the source to actually have a newer version to pull.
    await query(`UPDATE agents SET component_version = $1 WHERE id = $2`, [
      8,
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

  it("answers 200 no-op when the source is up to date — no version bump, stamps untouched", async () => {
    const res = await syncAgent(installedAgentId);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.updated).toBe(false);
    expect(mockUpdateConfig).not.toHaveBeenCalled();
    const row = await getAgent(installedAgentId, testOrg);
    expect(row?.installedTemplateUpdatedAt).toBe("2026-12-01T00:00:00.000Z");
    expect(row?.installedSourceVersion).toBe(7);
  });

  it("answers 200 no-op for a META-ONLY author edit — updated_at moves, no version publishes, the gate does not believe a pull is possible (#446)", async () => {
    // The #446 bug's gate side: under the old updated_at comparison this
    // sync proceeded and published a content-identical version. The
    // version comparison leaves both stamps untouched, so the no-op
    // answers — verbatim-equal to the badge staying silent.
    await query(`UPDATE agents SET updated_at = $1 WHERE id = $2`, [
      new Date("2026-12-02T00:00:00Z"),
      sourceAgentId,
    ]);
    const res = await syncAgent(installedAgentId);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.updated).toBe(false);
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("answers 200 no-op when the source has published nothing version-tracked — a stamp-less source has no honest comparison (#446)", async () => {
    // The migration backfill's source-side shape: component_version NULL
    // — the badge stays silent and the gate answers the no-op with it
    // (one definition, two consumers).
    await query(`UPDATE agents SET component_version = NULL WHERE id = $1`, [
      sourceAgentId,
    ]);
    const res = await syncAgent(installedAgentId);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.updated).toBe(false);
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("refuses 502 when the gate is open but the platform reports no version — recording a floor here would pin the stamp below reality forever", async () => {
    // The gate opens on the LOCAL stamps (recorded 7 < source's stamped
    // 8)… but the platform's component read comes back with no version —
    // a contract violation. Recording the neutral floor would make the
    // badge unclearable (0 < 8 forever), so the sync refuses BEFORE any
    // write and the retry re-reads.
    await query(`UPDATE agents SET component_version = $1 WHERE id = $2`, [
      8,
      sourceAgentId,
    ]);
    mockGetComponent.mockImplementation(async (componentId: string) =>
      componentId === "comp-src-1"
        ? componentFixture("comp-src-1", 7, { current_version: null })
        : componentFixture(componentId, 3),
    );
    const before = await getAgent(installedAgentId, testOrg);
    const res = await syncAgent(installedAgentId);
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error).toMatch(/couldn't verify the source's version/i);
    // Nothing was written, locally or on the platform: the row is exactly
    // the read left it (recorded 7, snapshot + timestamp stamp intact),
    // and no config publish fired.
    const after = await getAgent(installedAgentId, testOrg);
    expect(after?.installedSourceVersion).toBe(before?.installedSourceVersion);
    expect(after?.installedTemplateUpdatedAt).toBe(
      before?.installedTemplateUpdatedAt,
    );
    expect(after?.requirements).toEqual(before?.requirements);
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("answers 200 no-op on a stamp-less source even when the platform also reports no version — the gate closes before the refusal is reachable", async () => {
    // The ordering companion: a stamp-less source (no honest comparison)
    // no-ops on the LOCAL comparison alone; the platform's versionless
    // read is never reached.
    await query(`UPDATE agents SET component_version = NULL WHERE id = $1`, [
      sourceAgentId,
    ]);
    mockGetComponent.mockImplementation(async (componentId: string) =>
      componentId === "comp-src-1"
        ? componentFixture("comp-src-1", 7, { current_version: null })
        : componentFixture(componentId, 3),
    );
    const res = await syncAgent(installedAgentId);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.updated).toBe(false);
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("publishes the author's config as the next version on the installer's component EXCEPT the knowledge block, bumps the stamps, and preserves threads", async () => {
    // The author edits their agent after the install — the version moment
    // the sync must pull. The stamp opens the gate; the platform's
    // component read (mocked at 9 now) is what the sync records.
    await query(`UPDATE agents SET component_version = $1 WHERE id = $2`, [
      8,
      sourceAgentId,
    ]);
    let installerComponentReads = 0;
    mockGetComponent.mockImplementation(async (componentId: string) => {
      if (componentId === "comp-src-1") {
        return componentFixture("comp-src-1", 9);
      }
      // The installer's component: the guard read sees 3, the POST-publish
      // re-read (the stamp) sees 4 — the stamp must pin the re-read value,
      // not echo the guard's (kb-attachment's 3-then-4 discrimination).
      if (componentId === installedRemoteId) {
        installerComponentReads += 1;
        return componentFixture(
          componentId,
          installerComponentReads === 1 ? 3 : 4,
        );
      }
      return componentFixture(componentId, 3);
    });
    // The installer's row re-frozen with a knowledge contract DISTINCT
    // from the author's: a pin on a shared contract could not tell a
    // preserved installer block from a transplanted author block.
    await query(`UPDATE agents SET requirements = $1 WHERE id = $2`, [
      JSON.stringify({ ...sourceRequirements, knowledge: INSTALLER_CONTRACT }),
      installedAgentId,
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
    expect(config.connectors).toBeUndefined();
    expect(config.add_history_to_context).toBe(true);
    // …re-stamped with the installer's component identity…
    expect(config.id).toBe(installedRemoteId);
    expect(config.name).toBe("Weather Pro");
    // …and the knowledge ref is the INSTALLER's own — the author's ref
    // (their corpus) never transplants.
    expect(config.knowledge).toEqual({ name: installerKbKey });

    // The row: same id (threads intact), the requirements snapshot is the
    // author's EXCEPT the knowledge block, which stays the INSTALLER's
    // byte-identical — the distinct contract discriminates: a sync that
    // transplanted the author's block would fail this pin.
    expect(installer?.id).toBe(installedAgentId);
    expect(installer?.requirements?.model).toEqual(sourceRequirements.model);
    expect(installer?.requirements?.tools).toEqual(sourceRequirements.tools);
    expect(installer?.requirements?.connectors).toEqual(
      sourceRequirements.connectors,
    );
    expect(installer?.requirements?.knowledge).toEqual(INSTALLER_CONTRACT);
    expect(installer?.requirements?.knowledge).not.toEqual(
      sourceRequirements.knowledge,
    );

    // The timestamp stamp is the SOURCE's updated_at — untouched by this
    // version-only simulation (T0), written verbatim by the sync.
    expect(installer?.installedTemplateUpdatedAt).toBe(
      "2026-12-01T00:00:00.000Z",
    );
    // The recorded source version (#446) is the source component's
    // current version at sync time — the value the badge comparison
    // clears against (decision test 5: the sync advances it).
    expect(installer?.installedSourceVersion).toBe(9);
    // The sync's own publish stamped the INSTALLER's component version
    // with the POST-publish re-read (4) — not the guard's pre-publish
    // value (3): the stamp stays in lockstep with the platform.
    expect(installer?.componentVersion).toBe(4);

    // The thread row is untouched (the agent id never changed).
    const threads = await query<{ count: number }>(
      `SELECT count(*)::int AS count FROM thread_metadata WHERE agent_id = $1`,
      [installedAgentId],
    );
    expect(threads.rows[0]?.count).toBe(1);
  });

  it("strips the knowledge block when the installer detached their corpus — nothing resurrected", async () => {
    // The installer removed their KB after install: their stored config
    // no longer references a corpus, but their SNAPSHOT still carries
    // their former contract (the detach-direction crash window — the
    // mirror of the re-freeze case). The sync must answer with a
    // knowledge-LESS snapshot (not the author's block, not their own
    // stale contract — nothing resurrected) and a config with no ref;
    // the capability signal is never consulted (the config is the
    // authority on detach).
    mockGetCurrentConfig.mockImplementation(async (componentId: string) =>
      componentId === "comp-src-1"
        ? sourceConfig(sourceKbKey)
        : installerConfig(installedRemoteId ?? "comp-inst-1", undefined),
    );
    await query(`UPDATE agents SET requirements = $1 WHERE id = $2`, [
      JSON.stringify({
        ...sourceRequirementsWithoutKnowledge,
        knowledge: INSTALLER_CONTRACT,
      }),
      installedAgentId,
    ]);
    await query(`UPDATE agents SET component_version = $1 WHERE id = $2`, [
      8,
      sourceAgentId,
    ]);

    const knowledgeCallsBefore = mockFetchKnowledgeConfig.mock.calls.length;

    const res = await syncAgent(installedAgentId);

    // Never consulted on detach — the ref's absence is the authority,
    // not a reason to re-freeze a contract.
    expect(mockFetchKnowledgeConfig.mock.calls.length).toBe(
      knowledgeCallsBefore,
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.updated).toBe(true);
    expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
    const [, config] = mockUpdateConfig.mock.calls[0] as [
      string,
      Record<string, unknown>,
      number,
    ];
    // The published config carries no knowledge ref at all — the author's
    // ref would point the copy at the AUTHOR's corpus.
    expect(config.knowledge).toBeUndefined();
    // The snapshot: the stale contract the row still carried is dropped
    // WITH the ref — no contract resurrected from the author's snapshot
    // or the capability signal.
    const fresh = await getAgent(installedAgentId, testOrg);
    expect(fresh?.requirements?.knowledge).toBeUndefined();
    expect(fresh?.requirements).toEqual(sourceRequirementsWithoutKnowledge);
    expect(fresh?.installedTemplateUpdatedAt).toBe(
      "2026-12-01T00:00:00.000Z",
    );
    // The recorded version landed with the sync (the source component's
    // mocked current version).
    expect(fresh?.installedSourceVersion).toBe(7);
  });

  it("maps a version-guard 409 to 'just updated — reload and try again' and reverts the local half", async () => {
    await query(`UPDATE agents SET component_version = $1 WHERE id = $2`, [
      8,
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
    // the install-shaped config, i.e. the pre-sync state — and both
    // stamps are restored to the pre-sync values (a config edit never
    // touches them; the failed publish moved neither).
    const row = await getAgent(installedAgentId, testOrg);
    expect(row?.requirements).toEqual(sourceRequirements);
    expect(row?.installedTemplateUpdatedAt).toBe("2026-12-01T00:00:00.000Z");
    expect(row?.installedSourceVersion).toBe(7);
    // The installer's own stamp was never bumped — the publish failed.
    expect(row?.componentVersion).toBe(1);
  });

  it("reverts to the pre-sync snapshot and stamp when the publish fails on a transport error", async () => {
    await query(`UPDATE agents SET component_version = $1 WHERE id = $2`, [
      8,
      sourceAgentId,
    ]);
    mockUpdateConfig.mockRejectedValueOnce(new AgentosError(503, "down"));

    const res = await syncAgent(installedAgentId);

    expect(res.status).toBe(503);
    const row = await getAgent(installedAgentId, testOrg);
    expect(row?.installedTemplateUpdatedAt).toBe("2026-12-01T00:00:00.000Z");
    expect(row?.requirements).toEqual(sourceRequirements);
    // The recorded version restores to the pre-sync value verbatim —
    // the route's compensating revert passes it through.
    expect(row?.installedSourceVersion).toBe(7);
  });

  describe("the author-documents merge (#436)", () => {
    /** The gate precondition the badge stands for: the source published a
     *  new config version after the install (recorded 7 → stamped 8), so
     *  the sync is gated in at all. */
    async function bumpSource() {
      await query(`UPDATE agents SET component_version = $1 WHERE id = $2`, [
        8,
        sourceAgentId,
      ]);
    }

    beforeEach(() => {
      // The FIXTURE's own service calls (the install's corpus copy,
      // component create) must not count against these assertions —
      // each test measures the SYNC's calls only.
      mockCopyCorpus.mockClear();
      mockDeleteCorpus.mockClear();
      mockUpdateConfig.mockClear();
    });

    it("flag true → the merge is invoked on the success path with the dedupe mode, and the sync lands", async () => {
      await bumpSource();
      const res = await syncAgentMerging(installedAgentId, {
        mergeDocuments: true,
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.updated).toBe(true);
      // The SAME client the install uses — composed, not duplicated —
      // with the dedupe mode set: source = the author's corpus, target =
      // the INSTALLER's own storage key.
      expect(mockCopyCorpus).toHaveBeenCalledTimes(1);
      expect(mockCopyCorpus).toHaveBeenCalledWith(sourceKbKey, installerKbKey, {
        dedupe: true,
      });
      // The sync's own writes still land.
      expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
      const row = await getAgent(installedAgentId, testOrg);
      // The recorded version cleared the badge comparison (source's
      // mocked 7 → recorded 7); the timestamp stamp follows the source's
      // untouched updated_at (the version-only simulation never moved it).
      expect(row?.installedTemplateUpdatedAt).toBe("2026-12-01T00:00:00.000Z");
      expect(row?.installedSourceVersion).toBe(7);
    });

    it("keeps the source documents private after the listing grant is revoked", async () => {
      await bumpSource();
      await query("UPDATE agent_templates SET shared_knowledge_base_id = NULL WHERE id = $1", [installedListingId]);
      const response = await syncAgentMerging(installedAgentId, { mergeDocuments: true });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "KNOWLEDGE_SHARING_DISABLED" });
      expect(mockCopyCorpus).not.toHaveBeenCalled();
      expect(mockUpdateConfig).not.toHaveBeenCalled();
      expect((await syncAgentMerging(installedAgentId)).status).toBe(200);
    });

    it("flag absent → no merge call (the #434 shape unchanged)", async () => {
      await bumpSource();
      const res = await syncAgentMerging(installedAgentId);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.updated).toBe(true);
      expect(mockCopyCorpus).not.toHaveBeenCalled();
    });

    it("keeps a locked install's documents fixed while allowing configuration updates", async () => {
      await bumpSource();
      await query("UPDATE agents SET knowledge_locked = TRUE WHERE id = $1 AND org_id = $2", [installedAgentId, testOrg]);
      const response = await syncAgentMerging(installedAgentId, { mergeDocuments: true });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: "KNOWLEDGE_LOCKED" });
      expect(mockCopyCorpus).not.toHaveBeenCalled();
      expect(mockUpdateConfig).not.toHaveBeenCalled();
      expect((await syncAgentMerging(installedAgentId)).status).toBe(200);
      expect(mockCopyCorpus).not.toHaveBeenCalled();
    });

    it("keeps newly locked listing documents out of an older unlocked install", async () => {
      await bumpSource();
      await query("UPDATE agent_templates SET knowledge_locked = TRUE WHERE id = $1", [installedListingId]);
      const response = await syncAgentMerging(installedAgentId, { mergeDocuments: true });
      expect(response.status).toBe(409);
      expect(mockCopyCorpus).not.toHaveBeenCalled();
      expect(mockUpdateConfig).not.toHaveBeenCalled();
    });

    it("the up-to-date no-op does not merge — even with the flag set", async () => {
      const res = await syncAgentMerging(installedAgentId, {
        mergeDocuments: true,
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.updated).toBe(false);
      expect(mockCopyCorpus).not.toHaveBeenCalled();
      expect(mockUpdateConfig).not.toHaveBeenCalled();
    });

    it("embedder mismatch → 409 with the issue's copy, before any vector row is copied or any write lands", async () => {
      await bumpSource();
      // The installer's contract differs from the author's — the
      // "author switched embedders" shape (the fixture's INSTALLER_CONTRACT
      // is deliberately distinct).
      await query(`UPDATE agents SET requirements = $1 WHERE id = $2`, [
        JSON.stringify({ ...sourceRequirements, knowledge: INSTALLER_CONTRACT }),
        installedAgentId,
      ]);
      const res = await syncAgentMerging(installedAgentId, {
        mergeDocuments: true,
      });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error).toBe(
        "The author switched embedding models — your copy keeps its own.",
      );
      // Never reached the service, and nothing was written.
      expect(mockCopyCorpus).not.toHaveBeenCalled();
      expect(mockUpdateConfig).not.toHaveBeenCalled();
      const row = await getAgent(installedAgentId, testOrg);
      expect(row?.installedTemplateUpdatedAt).toBe("2026-12-01T00:00:00.000Z");
    });

    it("an unresolvable INSTALLER contract (no stored contract, capability signal disabled) → 409 fail-closed — the merge never runs unverified (#450)", async () => {
      // The crash-window divergence with the signal DOWN: the installer's
      // config references a corpus but their snapshot carries no contract,
      // and the capability signal can't stand in (disabled). Under the old
      // gate this merged with NO comparison — the exact mixed-embedder
      // risk. Fail-closed: its own 409 refusal, nothing copied or written.
      await bumpSource();
      await query(`UPDATE agents SET requirements = $1 WHERE id = $2`, [
        JSON.stringify(sourceRequirementsWithoutKnowledge),
        installedAgentId,
      ]);
      mockFetchKnowledgeConfig.mockResolvedValue({
        enabled: false,
        provider: "",
        model: "",
      });
      const res = await syncAgentMerging(installedAgentId, {
        mergeDocuments: true,
      });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error).toBe(
        "The author's documents couldn't be added — it couldn't be verified that both knowledge bases use the same embedding model. Nothing was changed.",
      );
      expect(mockCopyCorpus).not.toHaveBeenCalled();
      expect(mockUpdateConfig).not.toHaveBeenCalled();
      const row = await getAgent(installedAgentId, testOrg);
      expect(row?.requirements).toEqual(sourceRequirementsWithoutKnowledge);
      expect(row?.installedTemplateUpdatedAt).toBe("2026-12-01T00:00:00.000Z");
    });

    it("an ABSENT author snapshot contract → the same fail-closed 409 (#450)", async () => {
      // The author's config still references their corpus (run truth) but
      // their snapshot lost its knowledge block — what embedded their
      // vectors is unknowable, so the merge refuses even though the
      // installer's own contract resolves fine.
      await bumpSource();
      await query(`UPDATE agents SET requirements = $1 WHERE id = $2`, [
        JSON.stringify(sourceRequirementsWithoutKnowledge),
        sourceAgentId,
      ]);
      const res = await syncAgentMerging(installedAgentId, {
        mergeDocuments: true,
      });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error).toBe(
        "The author's documents couldn't be added — it couldn't be verified that both knowledge bases use the same embedding model. Nothing was changed.",
      );
      expect(mockCopyCorpus).not.toHaveBeenCalled();
      expect(mockUpdateConfig).not.toHaveBeenCalled();
      const row = await getAgent(installedAgentId, testOrg);
      expect(row?.requirements).toEqual(sourceRequirements);
      expect(row?.installedTemplateUpdatedAt).toBe("2026-12-01T00:00:00.000Z");
    });

    it("a paused listing refuses 409 before the merge runs — even with the flag set (#450 ordering pin)", async () => {
      await unpublishBuilderTemplate(sourceAgentId);
      const res = await syncAgentMerging(installedAgentId, {
        mergeDocuments: true,
      });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error).toBe(
        "No update is available — the listing is currently paused.",
      );
      expect(mockCopyCorpus).not.toHaveBeenCalled();
      expect(mockUpdateConfig).not.toHaveBeenCalled();
    });

    it("a missing listing refuses 409 before the merge runs — even with the flag set (#450 ordering pin)", async () => {
      await deleteTemplate(installedListingId);
      const res = await syncAgentMerging(installedAgentId, {
        mergeDocuments: true,
      });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error).toBe("No update is available for this agent.");
      expect(mockCopyCorpus).not.toHaveBeenCalled();
      expect(mockUpdateConfig).not.toHaveBeenCalled();
    });

    it("a soft-deleted source component refuses 409 before the merge runs — even with the flag set (#450 ordering pin)", async () => {
      mockGetComponent.mockImplementation(async (componentId: string) =>
        componentId === "comp-src-1"
          ? componentFixture("comp-src-1", 7, { deleted_at: 1 })
          : componentFixture(componentId, 3),
      );
      const res = await syncAgentMerging(installedAgentId, {
        mergeDocuments: true,
      });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error).toBe("No update is available for this agent.");
      expect(mockCopyCorpus).not.toHaveBeenCalled();
      expect(mockUpdateConfig).not.toHaveBeenCalled();
    });

    it("a model-gone source refuses 409 before the merge runs — even with the flag set (#450 ordering pin)", async () => {
      await bumpSource();
      mockFetchModels.mockResolvedValue([
        { provider: "other", id: "model-x", platform_tier: true, requires_key: true, dep_key: "other_api_key", name: "Other" },
      ]);
      const res = await syncAgentMerging(installedAgentId, {
        mergeDocuments: true,
      });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error).toBe(
        "The author's latest version uses a model that's no longer available — ask the author to update the listing.",
      );
      expect(mockCopyCorpus).not.toHaveBeenCalled();
      expect(mockUpdateConfig).not.toHaveBeenCalled();
    });

    it("a corpus deleted since the dialog opened → the sync lands without the merge (the refs are run truth)", async () => {
      // The dialog's checkbox visibility rode the snapshots; the
      // installer's ref is gone from their config (they detached). The
      // sync — the primary action — still lands; the merge skips.
      mockGetCurrentConfig.mockImplementation(async (componentId: string) =>
        componentId === "comp-src-1"
          ? sourceConfig(sourceKbKey)
          : installerConfig(installedRemoteId ?? "comp-inst-1", undefined),
      );
      await bumpSource();
      const res = await syncAgentMerging(installedAgentId, {
        mergeDocuments: true,
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.updated).toBe(true);
      expect(mockCopyCorpus).not.toHaveBeenCalled();
    });

    it("the author's corpus ref gone from their config → no merge, sync lands", async () => {
      mockGetCurrentConfig.mockImplementation(async (componentId: string) =>
        componentId === "comp-src-1"
          ? sourceConfig(undefined)
          : installerConfig(installedRemoteId ?? "comp-inst-1", installerKbKey),
      );
      await bumpSource();
      const res = await syncAgentMerging(installedAgentId, {
        mergeDocuments: true,
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.updated).toBe(true);
      expect(mockCopyCorpus).not.toHaveBeenCalled();
    });

    it("a failing merge answers 503 with nothing landed — no half-merge behind a bumped stamp", async () => {
      await bumpSource();
      mockCopyCorpus.mockRejectedValueOnce(new AgentosError(503, "down"));
      const res = await syncAgentMerging(installedAgentId, {
        mergeDocuments: true,
      });
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.error).toBe(
        "The author's documents couldn't be added — nothing was changed; please try again.",
      );
      // Nothing landed: no local write, no config publish.
      expect(mockUpdateConfig).not.toHaveBeenCalled();
      const row = await getAgent(installedAgentId, testOrg);
      expect(row?.installedTemplateUpdatedAt).toBe("2026-12-01T00:00:00.000Z");
      expect(row?.requirements).toEqual(sourceRequirements);
    });

    it("a lockstep-stale service's merge 409 maps to the same retryable 503 — the row byte-unchanged (#450)", async () => {
      // The split-deploy failure shape: an old service IGNORES the dedupe
      // field and runs the PLAIN copy, whose existing-target 409 lands
      // here. ANY non-404 merge rejection maps to the retryable 503 —
      // pinned with the 409 itself (the existing test covers a 5xx
      // rejection), with the row byte-identical to the read that started
      // the request (the merge block runs before any write).
      await bumpSource();
      mockCopyCorpus.mockRejectedValueOnce(
        new AgentosError(409, "target exists"),
      );
      const before = await getAgent(installedAgentId, testOrg);
      const res = await syncAgentMerging(installedAgentId, {
        mergeDocuments: true,
      });
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.error).toBe(
        "The author's documents couldn't be added — nothing was changed; please try again.",
      );
      expect(mockUpdateConfig).not.toHaveBeenCalled();
      const after = await getAgent(installedAgentId, testOrg);
      expect(after).toEqual(before);
      expect(after?.installedTemplateUpdatedAt).toBe("2026-12-01T00:00:00.000Z");
      expect(after?.installedSourceVersion).toBe(7);
    });

    it("a zero-corpus source (404) is the merge's no-op — the sync still lands", async () => {
      await bumpSource();
      mockCopyCorpus.mockRejectedValueOnce(new AgentosError(404, "not found"));
      const res = await syncAgentMerging(installedAgentId, {
        mergeDocuments: true,
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.updated).toBe(true);
      expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
    });

    it("a body that cannot be parsed as the merge request is a clean 400", async () => {
      const garbage = await POST(
        new Request(`http://localhost/api/agents/builder/${installedAgentId}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{{{ not json",
        }),
        { params: Promise.resolve({ id: installedAgentId }) },
      );
      expect(garbage.status).toBe(400);
      expect((await garbage.json()).error).toBe(
        "The merge request couldn't be read — please try again.",
      );
      const wrongShape = await syncAgentMerging(installedAgentId, {
        mergeDocuments: "yes",
      });
      expect(wrongShape.status).toBe(400);
      // Nothing ran.
      expect(mockCopyCorpus).not.toHaveBeenCalled();
      expect(mockUpdateConfig).not.toHaveBeenCalled();
    });
  });
});
