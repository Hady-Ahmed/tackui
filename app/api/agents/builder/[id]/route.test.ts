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

// Mock every AgentOS round trip in the builder service; the pure helpers
// (schemas, buildComponentConfig, buildRequirements, resolveBuilderModel)
// and the error classes stay real via importOriginal. createAgentosComponent
// is here for the sealed-install fixture's real installBuilderTemplate run.
const mockGetComponent = vi.fn();
const mockGetCurrentConfig = vi.fn();
const mockUpdateMeta = vi.fn();
const mockUpdateConfig = vi.fn();
const mockCreateComponent = vi.fn();
const mockDeleteComponent = vi.fn();
const mockFetchModels = vi.fn();
const mockFetchToolFns = vi.fn();
const mockFetchKnowledgeConfig = vi.fn();
vi.mock("@/lib/agents/builder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agents/builder")>();
  return {
    ...actual,
    getAgentosComponent: (...a: unknown[]) => mockGetComponent(...a),
    getAgentosCurrentConfig: (...a: unknown[]) => mockGetCurrentConfig(...a),
    updateAgentosComponentMeta: (...a: unknown[]) => mockUpdateMeta(...a),
    updateAgentosConfig: (...a: unknown[]) => mockUpdateConfig(...a),
    createAgentosComponent: (...a: unknown[]) => mockCreateComponent(...a),
    deleteAgentosComponent: (...a: unknown[]) => mockDeleteComponent(...a),
    fetchAgentosModels: (...a: unknown[]) => mockFetchModels(...a),
    fetchBuilderTools: (...a: unknown[]) => mockFetchToolFns(...a),
    fetchKnowledgeConfig: (...a: unknown[]) => mockFetchKnowledgeConfig(...a),
  };
});

// The belt-and-braces connector-registry upserts are platform round trips;
// stubbed here (the name→id mapping is asserted directly below).
const mockEnsureConnectors = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/connectors/platform-sync", () => ({
  ensurePlatformConnectors: (...a: unknown[]) => mockEnsureConnectors(...a),
}));

// Passthrough mock of the delete cascade: every existing test keeps
// running the real store code (the mock delegates by default). Only the
// abortable-500 test (#588) swaps in a rejection for a single call.
vi.mock("@/lib/catalog/template-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/catalog/template-store")>();
  return {
    ...actual,
    unpublishListingForDeletedSourceAgent: vi.fn(
      actual.unpublishListingForDeletedSourceAgent,
    ),
  };
});

import { PATCH, DELETE } from "./route";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { AgentosError } from "@/lib/agents/builder";
import {
  createAgent,
  getAgent,
  listAgents,
  deleteAgent,
} from "@/lib/agents/agent-store";
import { upsertConnector } from "@/lib/connectors/connector-store";
import {
  publishBuilderTemplate,
  installBuilderTemplate,
  getBuilderTemplateBySourceAgentId,
  unpublishListingForDeletedSourceAgent,
} from "@/lib/catalog/template-store";
import type { AgentEntry } from "@/lib/agents/agents.config";
import { getSyntheticAdmin } from "@/lib/auth/context";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import { createKnowledgeBase } from "@/lib/agents/kb-store";


const MODELS = [
  { provider: "openai", id: "gpt-4o-mini", platform_tier: true, requires_key: true, dep_key: "openai_api_key", name: "OpenAIChat" },
];

// The sealed-install fixture's source lives in a second org (the listing
// author's) — its rows need the same wipe as testOrg's.
const AUTHOR = "author-user-442";
const AUTHOR_ORG = "author-org-442";

let testOrg: string;
let authorId: string;
let agent: AgentEntry;

function componentFixture(currentVersion = 3) {
  return {
    id: "comp-1",
    component_id: "comp-1",
    component_type: "agent",
    name: "Fixture",
    current_version: currentVersion,
    deleted_at: null,
  };
}

async function createFixture(
  overrides: Partial<Parameters<typeof createAgent>[0]> = {},
) {
  return createAgent(
    {
      name: "Fixture",
      description: "A fixture agent",
      endpoint: "http://agentos.test/agui/comp-1",
      authMode: "jwt",
      jwtSecret: "s".repeat(48),
      jwtScopes: ["app:user"],
      origin: "builder",
      authorUserId: authorId,
      remoteAgentId: "comp-1",
      requirements: {
        model: { provider: "openai", id: "gpt-4o-mini", platformTier: true, depKey: "openai_api_key", name: "OpenAIChat" },
        tools: [],
        connectors: [],
      },
      ...overrides,
    },
    testOrg,
  );
}

async function patchAgent(agentId: string, body: unknown) {
  return PATCH(
    new Request(`http://localhost/api/agents/builder/${agentId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: agentId }) },
  );
}

async function deleteAgentById(agentId: string) {
  return DELETE(new Request(`http://localhost/api/agents/builder/${agentId}`, {
    method: "DELETE",
  }), { params: Promise.resolve({ id: agentId }) });
}

/** An installed copy (#412) built by the REAL publish + install flow
 *  against the mocked platform: lands in testOrg with the session user
 *  (the synthetic admin) stamped as its author — exactly the row a
 *  bypassing API caller would address, passing the author gate by
 *  construction. The source config is knowledge-less, so the install
 *  takes the "none" KB flavor (no corpus/KB work). */
async function createInstalledFixture(): Promise<AgentEntry> {
  const source = await createAgent(
    {
      name: "Source Agent",
      description: "The author's agent",
      endpoint: "http://agentos.test/agui/comp-src-442",
      authMode: "jwt",
      origin: "builder",
      authorUserId: AUTHOR,
      remoteAgentId: "comp-src-442",
      requirements: {
        model: { provider: "openai", id: "gpt-4o-mini", platformTier: true, depKey: "openai_api_key", name: "OpenAIChat" },
        tools: [],
        connectors: [],
      },
    },
    AUTHOR_ORG,
  );
  const { listing } = await publishBuilderTemplate({
    sourceAgentId: source.id,
    authorUserId: AUTHOR,
    authorOrgId: AUTHOR_ORG,
    card: { name: "Installed Copy", tagline: "t", description: "d" },
  });
  const result = await installBuilderTemplate(listing, testOrg, authorId);
  return result.agent;
}

beforeEach(async () => {
  vi.clearAllMocks();
  await runMigrations();
  const synthetic = await getSyntheticAdmin();
  testOrg = synthetic.orgId;
  authorId = synthetic.id;
  mockGetCurrentUser.mockImplementation(async () => synthetic);
  mockGetComponent.mockResolvedValue(componentFixture());
  mockGetCurrentConfig.mockResolvedValue({ instructions: ["base prompt"] });
  mockUpdateMeta.mockResolvedValue(undefined);
  mockUpdateConfig.mockResolvedValue(undefined);
  mockCreateComponent.mockResolvedValue(componentFixture(1));
  mockDeleteComponent.mockResolvedValue(undefined);
  mockFetchModels.mockResolvedValue(MODELS);
  mockFetchToolFns.mockResolvedValue([]);
  // The capability signal is a read the diverged-state contract re-freeze
  // may make (ref present, snapshot contract lost) — only that state reads
  // it; the enabled default keeps unrelated PATCHes on the no-read path.
  mockFetchKnowledgeConfig.mockResolvedValue({ enabled: true, provider: "openai", model: "text-embedding-3-small" });
  for (const org of [testOrg, AUTHOR_ORG]) {
    for (const a of await listAgents(org, { bypassOrgScope: true })) {
      await deleteAgent(a.id, org, { bypassOrgScope: true });
    }
  }
  await query(`DELETE FROM agent_templates`);
  await query(`DELETE FROM knowledge_bases`);
  agent = await createFixture();
});

afterEach(async () => {
  // Vitest 4's mockReset() restores the `vi.fn(impl)` original and clears
  // once-impls, so the one-shot rejection in the #588 test cannot leak.
  vi.mocked(unpublishListingForDeletedSourceAgent).mockReset();
  for (const org of [testOrg, AUTHOR_ORG]) {
    for (const a of await listAgents(org, { bypassOrgScope: true })) {
      await deleteAgent(a.id, org, { bypassOrgScope: true });
    }
  }
  await query(`DELETE FROM agent_templates`);
});

describe("PATCH /api/agents/builder/[id]", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetCurrentUser.mockResolvedValue(null);
    const res = await patchAgent(agent.id, { name: "Renamed" });
    expect(res.status).toBe(401);
  });

  it("returns 429 when the agentMutate rate limit refuses", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      new Response("Rate limited", { status: 429 }) as never,
    );
    const res = await patchAgent(agent.id, { name: "Renamed" });
    expect(res.status).toBe(429);
    expect(mockGetComponent).not.toHaveBeenCalled();
  });

  it("returns 404 for an unknown agent", async () => {
    const res = await patchAgent("nope", { name: "Renamed" });
    expect(res.status).toBe(404);
  });

  it("returns 404 for a non-builder agent", async () => {
    const manual = await createFixture({
      name: "Manual",
      origin: "manual",
      remoteAgentId: undefined,
      endpoint: "http://backend.example.com",
      jwtSecret: undefined,
      authMode: "none",
    });
    const res = await patchAgent(manual.id, { name: "Renamed" });
    expect(res.status).toBe(404);
    expect(mockGetComponent).not.toHaveBeenCalled();
  });

  it("returns 403 for a non-author", async () => {
    const notMine = await createFixture({ authorUserId: "someone-else" });
    const res = await patchAgent(notMine.id, { name: "Renamed" });
    expect(res.status).toBe(403);
  });

  it("returns 400 for an empty patch (refine)", async () => {
    const res = await patchAgent(agent.id, {});
    expect(res.status).toBe(400);
  });

  it("preserves saved approvals on a partial patch and accepts an explicit reset", async () => {
    const row = await upsertConnector({ orgId: testOrg, name: "team-docs", url: "https://docs.example.test/mcp" });
    const approvals = { tools: [], connectors: [row.id] };
    mockGetCurrentConfig.mockResolvedValue({ instructions: ["base prompt"], tool_approvals: approvals });
    const withConnector = await createFixture({
      requirements: { ...agent.requirements!, connectors: [{ id: row.id, name: row.name }], approvals },
    });

    const edited = await patchAgent(withConnector.id, { instructions: "New prompt" });
    expect(edited.status).toBe(200);
    expect(mockUpdateConfig.mock.calls.at(-1)?.[1]).toMatchObject({ tool_approvals: approvals });
    expect((await getAgent(withConnector.id, testOrg))?.requirements?.approvals).toEqual(approvals);

    const reset = await patchAgent(withConnector.id, { approvals: { tools: [], connectors: [] } });
    expect(reset.status).toBe(200);
    expect(mockUpdateConfig.mock.calls.at(-1)?.[1]).not.toHaveProperty("tool_approvals");
    expect((await getAgent(withConnector.id, testOrg))?.requirements?.approvals).toBeUndefined();
  });

  it("returns 404 when the AgentOS component is deleted", async () => {
    mockGetComponent.mockResolvedValue({ ...componentFixture(), deleted_at: 123 });
    const res = await patchAgent(agent.id, { name: "Renamed" });
    expect(res.status).toBe(404);
    expect(mockUpdateMeta).not.toHaveBeenCalled();
  });

  it("updates metadata and publishes to the AgentOS with the current version", async () => {
    const res = await patchAgent(agent.id, { name: "Renamed", description: "New desc" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.name).toBe("Renamed");
    expect(body.description).toBe("New desc");
    expect(mockUpdateMeta).toHaveBeenCalledWith(
      "comp-1",
      { name: "Renamed", description: "New desc" },
      3,
    );
    expect(mockUpdateConfig).not.toHaveBeenCalled();
    const stored = await getAgent(agent.id, testOrg);
    expect(stored?.name).toBe("Renamed");
  });

  it("publishes new instructions as a config version", async () => {
    const res = await patchAgent(agent.id, { instructions: "New prompt" });
    expect(res.status).toBe(200);
    expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
    const [compId, config, version] = mockUpdateConfig.mock.calls[0] as [
      string,
      Record<string, unknown>,
      number,
    ];
    expect(compId).toBe("comp-1");
    expect(config.instructions).toEqual(["New prompt"]);
    expect(version).toBe(3);
    expect(mockUpdateMeta).not.toHaveBeenCalled();
  });

  it("409s when instructions are not patched and the current config has none", async () => {
    mockGetCurrentConfig.mockResolvedValue({ instructions: [] });
    const res = await patchAgent(agent.id, { tools: [] });
    expect(res.status).toBe(409);
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("re-derives requirements from the catalog on a model change", async () => {
    mockFetchModels.mockResolvedValue([
      { provider: "openai", id: "gpt-4o-mini", platform_tier: true, requires_key: true, dep_key: "openai_api_key", name: "OpenAIChat" },
    ]);
    const res = await patchAgent(agent.id, {
      model: { provider: "openai", id: "gpt-4o-mini" },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.requirements.model.id).toBe("gpt-4o-mini");
    expect(body.requirements.model.platformTier).toBe(true);
  });

  it("returns 400 for an unknown model", async () => {
    const res = await patchAgent(agent.id, {
      model: { provider: "openai", id: "gpt-nope" },
    });
    expect(res.status).toBe(400);
  });

  it("returns 400 for an unknown connector", async () => {
    const res = await patchAgent(agent.id, { connectors: ["ghost"] });
    expect(res.status).toBe(400);
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("publishes config connectors as IDS (registry keys), snapshot carries {id, name}", async () => {
    // Seed a real org connector; the patch references it by NAME (the
    // member-facing form), but the published config must carry its ID —
    // the platform connector registry's key namespace (names collide
    // across orgs; ids don't).
    const row = await upsertConnector({
      orgId: testOrg,
      name: "github",
      url: "https://mcp.example.com/gh",
    });
    const res = await patchAgent(agent.id, { connectors: ["github"] });
    expect(res.status).toBe(200);
    expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
    const config = mockUpdateConfig.mock.calls[0][1] as Record<string, unknown>;
    expect(config.connectors).toEqual([row.id]);
    // The local requirements snapshot carries {id, name} pairs — the id
    // is the stable reference (a delete-and-recreate changes it, which
    // the run gate must see), the name is for gate copy.
    const stored = await getAgent(agent.id, testOrg);
    expect(stored?.requirements?.connectors).toEqual([
      { id: row.id, name: "github" },
    ]);
    // Belt-and-braces: the effective connector set is re-registered
    // (idempotent) at publish time.
    expect(mockEnsureConnectors).toHaveBeenCalledWith([
      { id: row.id, url: row.url, name: "github" },
    ]);
  });

  it("reverts the local row when the AgentOS publish fails", async () => {
    mockUpdateMeta.mockRejectedValue(new AgentosError(503, "agentos down"));
    const res = await patchAgent(agent.id, { name: "Renamed" });
    expect(res.status).toBe(503);
    const stored = await getAgent(agent.id, testOrg);
    expect(stored?.name).toBe("Fixture");
  });

  it("reverts the local row AND 409s when the AgentOS publish hits a concurrent-edit guard", async () => {
    // A 409 means another edit landed first — the AgentOS write was
    // refused, so the local row must be restored to the pre-patch values
    // (the local projection must not lead the AgentOS) and the author is
    // told to reload rather than silently losing their edit.
    mockUpdateMeta.mockRejectedValue(new AgentosError(409, "version conflict"));
    const res = await patchAgent(agent.id, { name: "Renamed" });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain("just updated by someone else");
    const stored = await getAgent(agent.id, testOrg);
    expect(stored?.name).toBe("Fixture");
  });

  it("does not revert fields the patch never touched", async () => {
    // A concurrent edit could land between our read and our revert — the
    // revert must restore only what THIS request wrote.
    mockUpdateMeta.mockRejectedValue(new AgentosError(503, "agentos down"));
    const res = await patchAgent(agent.id, { name: "Renamed" });
    expect(res.status).toBe(503);
    const stored = await getAgent(agent.id, testOrg);
    expect(stored?.name).toBe("Fixture"); // reverted
    expect(stored?.description).toBe("A fixture agent"); // untouched by the revert
  });

  describe("snapshot-less builder rows (hand-edited / future-bug guard)", () => {
    let bare: AgentEntry;

    beforeEach(async () => {
      bare = await createFixture({ requirements: undefined });
    });

    it("409s a PARTIAL config patch (unpatched tools/connectors can't be re-derived — defaulting to [] would wipe them)", async () => {
      const res = await patchAgent(bare.id, { model: { provider: "openai", id: "gpt-4o-mini" } });
      expect(res.status).toBe(409);
      expect(mockUpdateMeta).not.toHaveBeenCalled();
      expect(mockUpdateConfig).not.toHaveBeenCalled();
      // Nothing written locally either.
      const stored = await getAgent(bare.id, testOrg);
      expect(stored?.name).toBe("Fixture");
    });

    it("accepts a FULL config patch (model + tools + connectors — everything re-derived from the patch)", async () => {
      const res = await patchAgent(bare.id, {
        model: { provider: "openai", id: "gpt-4o-mini" },
        tools: [],
        connectors: [],
      });
      expect(res.status).toBe(200);
      expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
      const stored = await getAgent(bare.id, testOrg);
      expect(stored?.requirements?.model.id).toBe("gpt-4o-mini");
    });

    it("clears the added snapshot on a failed full config patch (the revert must restore the row to ITS prior state — no snapshot)", async () => {
      mockUpdateConfig.mockRejectedValue(new AgentosError(503, "agentos down"));
      const res = await patchAgent(bare.id, {
        model: { provider: "openai", id: "gpt-4o-mini" },
        tools: [],
        connectors: [],
      });
      expect(res.status).toBe(503);
      const stored = await getAgent(bare.id, testOrg);
      // The default getAgentosCurrentConfig mock returns a config with no
      // model — unresolvable, so the derivation declines and the fallback
      // restores the row's prior state (no snapshot).
      expect(stored?.requirements).toBeUndefined();
      expect(stored?.name).toBe("Fixture");
    });

    it("heals a snapshot-less row from the platform's current config on a failed publish", async () => {
      // The platform's CURRENT config is the pre-patch truth — deriving
      // the snapshot from it gives the row the projection it should have
      // had all along (instead of leaving it snapshot-less with an amber
      // banner), even though this PATCH failed.
      mockGetCurrentConfig.mockResolvedValue({
        model: { id: "gpt-4o-mini", name: "OpenAIChat" },
        instructions: ["base prompt"],
        tools: [],
        connectors: [],
      });
      mockUpdateConfig.mockRejectedValue(new AgentosError(503, "agentos down"));
      const res = await patchAgent(bare.id, {
        model: { provider: "openai", id: "gpt-4o-mini" },
        tools: [],
        connectors: [],
      });
      expect(res.status).toBe(503);
      const stored = await getAgent(bare.id, testOrg);
      expect(stored?.requirements?.model.id).toBe("gpt-4o-mini");
    });
  });

  it("re-derives the snapshot from the platform's current config on a 409 (the concurrent editor won)", async () => {
    // The pre-patch snapshot says gpt-4o-mini; the concurrent editor's
    // winning config binds gpt-5-flash. Restoring the pre-patch snapshot
    // would gate the WRONG credential — the revert must describe the
    // config the platform actually serves now.
    mockGetCurrentConfig.mockResolvedValue({
      model: { id: "gpt-5-flash", name: "OpenAIChat" },
      instructions: ["their prompt"],
      tools: [],
      connectors: [],
    });
    mockFetchModels.mockResolvedValue([
      ...MODELS,
      { provider: "openai", id: "gpt-5-flash", platform_tier: true, requires_key: true, dep_key: "openai_api_key", name: "OpenAIChat" },
    ]);
    mockUpdateConfig.mockRejectedValue(new AgentosError(409, "version conflict"));
    const res = await patchAgent(agent.id, { instructions: "my prompt" });
    expect(res.status).toBe(409);
    const stored = await getAgent(agent.id, testOrg);
    expect(stored?.requirements?.model.id).toBe("gpt-5-flash");
  });


  it("maps an AgentOS guard fetch failure to its status", async () => {
    mockGetComponent.mockRejectedValue(new AgentosError(503, "agentos offline"));
    const res = await patchAgent(agent.id, { name: "Renamed" });
    expect(res.status).toBe(503);
  });

  describe("saving knowledge with the agent definition", () => {
    const embedder = { provider: "openai", model: "text-embedding-3-small" };

    it.each(["attach", "switch", "detach"] as const)("publishes %s with the other edits in one config version", async (action) => {
      const previous = await createKnowledgeBase({ name: "Current", createdBy: authorId }, testOrg);
      const next = await createKnowledgeBase({ name: "Next", createdBy: authorId }, testOrg);
      if (action !== "attach") {
        mockGetCurrentConfig.mockResolvedValue({
          instructions: ["base prompt"],
          knowledge: { name: previous.storageKey },
        });
      }
      const response = await patchAgent(agent.id, {
        description: "Updated description",
        instructions: "Updated instructions",
        knowledgeBase: { id: action === "detach" ? null : next.id, expectedId: action === "attach" ? null : previous.id },
      });

      expect(response.status).toBe(200);
      expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
      const [, config, version] = mockUpdateConfig.mock.calls[0];
      expect(version).toBe(3);
      expect(config.instructions).toEqual(["Updated instructions"]);
      expect(config.knowledge).toEqual(action === "detach" ? undefined : { name: next.storageKey });
      const saved = await getAgent(agent.id, testOrg);
      expect(saved?.description).toBe("Updated description");
      expect(saved?.requirements?.knowledge).toEqual(action === "detach" ? undefined : embedder);
    });

    it("preserves unmodified configuration when saving only a knowledge change", async () => {
      const kb = await createKnowledgeBase({ name: "Guide", createdBy: authorId }, testOrg);
      const current = { model: { id: "retired-model" }, tools: [{ name: "retired-tool" }], instructions: ["Original"] };
      mockGetCurrentConfig.mockResolvedValue(current);

      const response = await patchAgent(agent.id, { knowledgeBase: { id: kb.id, expectedId: null } });

      expect(response.status).toBe(200);
      expect(mockFetchModels).not.toHaveBeenCalled();
      expect(mockUpdateConfig).toHaveBeenCalledWith(agent.remoteAgentId, {
        ...current, knowledge: { name: kb.storageKey },
      }, 3);
    });

    it("rejects a stale attachment before saving any of the requested edits", async () => {
      const current = await createKnowledgeBase({ name: "Current", createdBy: authorId }, testOrg);
      const next = await createKnowledgeBase({ name: "Next", createdBy: authorId }, testOrg);
      mockGetCurrentConfig.mockResolvedValue({ instructions: ["Original"], knowledge: { name: current.storageKey } });

      const response = await patchAgent(agent.id, { name: "Renamed", knowledgeBase: { id: next.id, expectedId: null } });

      expect(response.status).toBe(409);
      expect((await response.json()).code).toBe("KNOWLEDGE_ATTACHMENT_CHANGED");
      expect(mockUpdateMeta).not.toHaveBeenCalled();
      expect(mockUpdateConfig).not.toHaveBeenCalled();
      expect((await getAgent(agent.id, testOrg))?.name).toBe(agent.name);
    });

    it("rejects a knowledge base outside the agent's workspace", async () => {
      const foreign = await createKnowledgeBase({ name: "Other workspace", createdBy: AUTHOR }, AUTHOR_ORG);
      const response = await patchAgent(agent.id, { name: "Renamed", knowledgeBase: { id: foreign.id, expectedId: null } });
      expect(response.status).toBe(404);
      expect(mockFetchKnowledgeConfig).not.toHaveBeenCalled();
      expect(mockUpdateConfig).not.toHaveBeenCalled();
      expect((await getAgent(agent.id, testOrg))?.name).toBe(agent.name);
    });

    it("restores the old metadata and knowledge contract when the combined publish fails", async () => {
      const previous = await createKnowledgeBase({ name: "Previous", createdBy: authorId }, testOrg);
      const kb = await createKnowledgeBase({ name: "Selected", createdBy: authorId }, testOrg);
      const original = await createFixture({
        requirements: { ...agent.requirements!, knowledge: embedder },
      });
      mockGetCurrentConfig.mockResolvedValue({
        instructions: ["Old prompt"], knowledge: { name: previous.storageKey },
      });
      mockUpdateConfig.mockRejectedValueOnce(new AgentosError(502, "Publish failed"));

      const response = await patchAgent(original.id, {
        name: "Renamed",
        instructions: "New prompt",
        knowledgeBase: { id: kb.id, expectedId: previous.id },
      });

      expect(response.status).toBe(502);
      expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
      expect(mockUpdateMeta).toHaveBeenLastCalledWith(original.remoteAgentId, { name: original.name }, 3);
      const saved = await getAgent(original.id, testOrg);
      expect(saved?.name).toBe(original.name);
      expect(saved?.requirements).toEqual(original.requirements);
    });
  });

  describe("knowledge ref preservation on config-publishing PATCHes (#235, #375)", () => {
    it("carries the ref through VERBATIM from the config — a KB-scoped storage key is never re-derived", async () => {
      // The ref lives ONLY in the stored config (run truth): the local
      // snapshot carries the contract, never the corpus name. An unrelated
      // config edit (a prompt change) must not silently detach the corpus —
      // nor re-point it at a derived name the KB row doesn't name.
      const attached = await createFixture({
        name: "With knowledge",
        requirements: {
          model: { provider: "openai", id: "gpt-4o-mini", platformTier: true, depKey: "openai_api_key", name: "OpenAIChat" },
          tools: [],
          connectors: [],
          knowledge: { provider: "openai", model: "text-embedding-3-small" },
        },
      });
      mockGetCurrentConfig.mockResolvedValue({
        model: { id: "gpt-4o-mini", name: "OpenAIChat" },
        instructions: ["base prompt"],
        tools: [],
        knowledge: { name: "kb-abc123def456" },
      });
      const res = await patchAgent(attached.id, { instructions: "New prompt" });
      expect(res.status).toBe(200);
      expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
      const config = mockUpdateConfig.mock.calls[0][1] as Record<string, unknown>;
      // The ref rides verbatim — the storage key as the config carried it,
      // NOT `kb-comp-1` (the derivation would strand the KB row's corpus).
      expect(config.knowledge).toEqual({ name: "kb-abc123def456" });
      const stored = await getAgent(attached.id, testOrg);
      expect(stored?.requirements?.knowledge).toEqual({
        provider: "openai",
        model: "text-embedding-3-small",
      });
    });

    it("publishes no knowledge key for a knowledge-less agent", async () => {
      const res = await patchAgent(agent.id, { instructions: "New prompt" });
      expect(res.status).toBe(200);
      const config = mockUpdateConfig.mock.calls[0][1] as Record<string, unknown>;
      expect("knowledge" in config).toBe(false);
      const stored = await getAgent(agent.id, testOrg);
      expect("knowledge" in (stored?.requirements ?? {})).toBe(false);
    });

    it("drops the snapshot's contract when the config no longer carries the ref (one consistent detach)", async () => {
      // The config is the authority: a ref it no longer carries means the
      // snapshot's contract goes with it — the next run gate read sees a
      // consistent ref-less agent instead of a contract with no corpus.
      const attached = await createFixture({
        name: "Was attached",
        requirements: {
          model: { provider: "openai", id: "gpt-4o-mini", platformTier: true, depKey: "openai_api_key", name: "OpenAIChat" },
          tools: [],
          connectors: [],
          knowledge: { provider: "openai", model: "text-embedding-3-small" },
        },
      });
      mockGetCurrentConfig.mockResolvedValue({
        model: { id: "gpt-4o-mini", name: "OpenAIChat" },
        instructions: ["base prompt"],
        tools: [],
      });
      const res = await patchAgent(attached.id, { instructions: "New prompt" });
      expect(res.status).toBe(200);
      const config = mockUpdateConfig.mock.calls[0][1] as Record<string, unknown>;
      expect("knowledge" in config).toBe(false);
      const stored = await getAgent(attached.id, testOrg);
      expect("knowledge" in (stored?.requirements ?? {})).toBe(false);
    });

    it("keeps the ref (run truth) even when the local snapshot lost the contract", async () => {
      // The crash-window divergence (snapshot write landed, publish
      // didn't): the config carries the ref, the snapshot has no contract.
      // The publish must keep the ref; the snapshot is merely the gate's
      // projection, re-converged by this save's re-derivation.
      const diverged = await createFixture({
        name: "Diverged",
        requirements: {
          model: { provider: "openai", id: "gpt-4o-mini", platformTier: true, depKey: "openai_api_key", name: "OpenAIChat" },
          tools: [],
          connectors: [],
        },
      });
      mockGetCurrentConfig.mockResolvedValue({
        model: { id: "gpt-4o-mini", name: "OpenAIChat" },
        instructions: ["base prompt"],
        tools: [],
        knowledge: { name: "kb-abc123def456" },
      });
      const res = await patchAgent(diverged.id, { instructions: "New prompt" });
      expect(res.status).toBe(200);
      const config = mockUpdateConfig.mock.calls[0][1] as Record<string, unknown>;
      expect(config.knowledge).toEqual({ name: "kb-abc123def456" });
      // The snapshot re-converged: the ref is present, so the contract is
      // re-derived into it.
      const stored = await getAgent(diverged.id, testOrg);
      expect(stored?.requirements?.knowledge).toEqual({
        provider: "openai",
        model: "text-embedding-3-small",
      });
    });

    it("the 409 revert re-derives WITH the knowledge contract when the winning config references it", async () => {
      const attached = await createFixture({
        name: "With knowledge",
        requirements: {
          model: { provider: "openai", id: "gpt-4o-mini", platformTier: true, depKey: "openai_api_key", name: "OpenAIChat" },
          tools: [],
          connectors: [],
          knowledge: { provider: "openai", model: "text-embedding-3-small" },
        },
      });
      // The concurrent editor's winning config still references the corpus.
      mockGetCurrentConfig.mockResolvedValue({
        model: { id: "gpt-5-flash", name: "OpenAIChat" },
        instructions: ["their prompt"],
        tools: [],
        connectors: [],
        knowledge: { name: "kb-comp-1" },
      });
      mockFetchModels.mockResolvedValue([
        ...MODELS,
        { provider: "openai", id: "gpt-5-flash", platform_tier: true, requires_key: true, dep_key: "openai_api_key", name: "OpenAIChat" },
      ]);
      mockUpdateConfig.mockRejectedValue(new AgentosError(409, "version conflict"));
      const res = await patchAgent(attached.id, { instructions: "my prompt" });
      expect(res.status).toBe(409);
      const stored = await getAgent(attached.id, testOrg);
      // The re-derived snapshot describes the winning config — model AND
      // the knowledge contract intact (a ref without the contract would
      // have refused the derivation and fallen back to the pre-patch
      // snapshot, which happens to agree here).
      expect(stored?.requirements?.model.id).toBe("gpt-5-flash");
      expect(stored?.requirements?.knowledge).toEqual({
        provider: "openai",
        model: "text-embedding-3-small",
      });
    });
  });
});

describe("DELETE /api/agents/builder/[id]", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetCurrentUser.mockResolvedValue(null);
    const res = await deleteAgentById(agent.id);
    expect(res.status).toBe(401);
  });

  it("returns 429 when the agentMutate rate limit refuses", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      new Response("Rate limited", { status: 429 }) as never,
    );
    const res = await deleteAgentById(agent.id);
    expect(res.status).toBe(429);
    expect(mockGetComponent).not.toHaveBeenCalled();
  });

  it("returns 404 for an unknown agent", async () => {
    const res = await deleteAgentById("nope");
    expect(res.status).toBe(404);
    expect(mockDeleteComponent).not.toHaveBeenCalled();
  });

  it("returns 404 for a non-builder agent", async () => {
    const manual = await createFixture({
      name: "Manual",
      origin: "manual",
      remoteAgentId: undefined,
      endpoint: "http://backend.example.com",
      jwtSecret: undefined,
      authMode: "none",
    });
    const res = await deleteAgentById(manual.id);
    expect(res.status).toBe(404);
    expect(mockDeleteComponent).not.toHaveBeenCalled();
  });

  it("returns 403 for a non-author", async () => {
    const notMine = await createFixture({ authorUserId: "someone-else" });
    const res = await deleteAgentById(notMine.id);
    expect(res.status).toBe(403);
  });

  it("soft-deletes the component and removes the local row", async () => {
    const res = await deleteAgentById(agent.id);
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
    expect(mockDeleteComponent).toHaveBeenCalledWith("comp-1");
    expect(await getAgent(agent.id, testOrg)).toBeNull();
  });

  it("still removes the local row when the AgentOS delete fails", async () => {
    mockDeleteComponent.mockRejectedValue(new AgentosError(503, "agentos down"));
    const res = await deleteAgentById(agent.id);
    expect(res.status).toBe(200);
    expect(await getAgent(agent.id, testOrg)).toBeNull();
  });

  it("auto-unpublishes the agent's live catalog listing in the same flow (#416)", async () => {
    // A live-tracking listing must not stay published behind a deleted
    // agent. The flip runs BEFORE the deletes, so no failure order can
    // leave a live listing behind a dead source.
    const { publishBuilderTemplate, getBuilderTemplateBySourceAgentId } =
      await import("@/lib/catalog/template-store");
    await publishBuilderTemplate({
      sourceAgentId: agent.id,
      authorUserId: authorId,
      authorOrgId: testOrg,
      card: { name: "Fixture Listing", tagline: "t", description: "d" },
    });
    const res = await deleteAgentById(agent.id);
    expect(res.status).toBe(200);
    expect(await getAgent(agent.id, testOrg)).toBeNull();
    // The listing row remains (attribution) but is unpublished.
    const listing = await getBuilderTemplateBySourceAgentId(agent.id);
    expect(listing?.isActive).toBe(false);
  });

  it("aborts with a retryable 500 when the auto-unpublish cascade fails — no AgentOS or local delete (#588)", async () => {
    // The cascade is abortable and runs FIRST after the author/sealed
    // gates: its failure must leave both the AgentOS component and the
    // local row untouched so the retry is safe. A regression that
    // swallowed the error (or proceeded to the deletes) could leave a
    // live listing behind a deleted source.
    await publishBuilderTemplate({
      sourceAgentId: agent.id,
      authorUserId: authorId,
      authorOrgId: testOrg,
      card: { name: "Fixture Listing", tagline: "t", description: "d" },
    });
    // One-shot DB failure through the passthrough mock; every other test
    // in this file still runs the real cascade.
    vi.mocked(unpublishListingForDeletedSourceAgent).mockRejectedValueOnce(
      new Error("db down"),
    );
    const res = await deleteAgentById(agent.id);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: "Couldn't delete the agent — please try again.",
    });
    // Nothing after the cascade ran: the component is intact and the
    // local row is still there for the retry.
    expect(mockDeleteComponent).not.toHaveBeenCalled();
    expect(await getAgent(agent.id, testOrg)).not.toBeNull();
  });

  it("auto-unpublish resolves the listing's open reports as taken_down, stamped by the deleting actor (#415)", async () => {
    // The route-level seam: the delete path hands the SESSION user (the
    // author here — the route 403s non-authors) to
    // unpublishBuilderTemplate, so the reports the flip auto-resolves
    // carry the DELETER's id in resolved_by — while the rest of the
    // delete contract stays put.
    const { publishBuilderTemplate, getBuilderTemplateBySourceAgentId } =
      await import("@/lib/catalog/template-store");
    const { createCatalogReport, getCatalogReport } =
      await import("@/lib/catalog/report-store");
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: agent.id,
      authorUserId: authorId,
      authorOrgId: testOrg,
      card: { name: "Fixture Listing", tagline: "t", description: "d" },
    });
    const report = await createCatalogReport({
      templateId: listing.id,
      reporterUserId: "reporter-1",
      input: { reason: "spam", note: "shady" },
    });
    const res = await deleteAgentById(agent.id);
    // The rest of the delete contract is unchanged (#416): 200 + ok, the
    // component soft-deleted, the local row gone, the listing flipped off.
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
    expect(mockDeleteComponent).toHaveBeenCalledWith("comp-1");
    expect(await getAgent(agent.id, testOrg)).toBeNull();
    const flipped = await getBuilderTemplateBySourceAgentId(agent.id);
    expect(flipped?.isActive).toBe(false);
    // The report landed taken_down, stamped with the deleting author.
    const row = await getCatalogReport(report.id);
    expect(row?.status).toBe("taken_down");
    expect(row?.resolvedAt).not.toBeNull();
    expect(row?.resolvedBy).toBe(authorId);
  });

  it("deletes cleanly when the agent has no listing (the auto-unpublish is a no-op)", async () => {
    const res = await deleteAgentById(agent.id);
    expect(res.status).toBe(200);
    expect(await getAgent(agent.id, testOrg)).toBeNull();
  });

  it("author delete also tombstones the installed copy into the Removed state (#481)", async () => {
    // The author is deleting their agent, so the listing can never be
    // re-published — the cascade must not leave installer copies in the
    // recoverable "Paused — it may come back" state forever. Mirrors the
    // auto-unpublish fixture above plus a real owned-copy install into a
    // second org (the beforeEach-armed platform mocks cover the install:
    // knowledge-less config → the "none" KB state).
    const {
      publishBuilderTemplate,
      installBuilderTemplate,
      getBuilderTemplateBySourceAgentId,
    } = await import("@/lib/catalog/template-store");
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: agent.id,
      authorUserId: authorId,
      authorOrgId: testOrg,
      card: { name: "Fixture Listing", tagline: "t", description: "d" },
    });
    const install = await installBuilderTemplate(listing, AUTHOR_ORG, "installer-user-481");

    const res = await deleteAgentById(agent.id);
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
    expect(await getAgent(agent.id, testOrg)).toBeNull();
    // The listing row survives (attribution) but is unpublished — the
    // unchanged #416 contract.
    const listingAfter = await getBuilderTemplateBySourceAgentId(agent.id);
    expect(listingAfter?.isActive).toBe(false);
    // NEW (#481): the installer's copy landed in the Removed state, not
    // the recoverable Paused state.
    const copy = await getAgent(install.agent.id, AUTHOR_ORG);
    expect(copy).not.toBeNull();
    expect(copy!.templateRemovedAt).toBeTruthy();
  });

  it("a twin-in-org id collision's delete leaves the foreign listing live and unstamped (#439)", async () => {
    // The cascades resolve the listing GLOBALLY by source_agent_id while
    // agent rows are keyed (id, org_id) — the same theoretical twin-org
    // collision the publish routes re-proof against (#439). Fixture shape
    // mirrors the publish-route #439 suite: ids are server-generated, so
    // the twin row (same id, second org) is raw-inserted — the composite
    // PK permits exactly this — owned by the calling user so they pass
    // the route's in-org author gate. The listing the global lookup
    // resolves is stamped to the foreign org, so the cascade must treat
    // it as no-listing: no unpublish, no #481 tombstone stamp — and the
    // local delete still proceeds.
    const synthetic = await getSyntheticAdmin();
    // The foreign org's REAL agent (same id, other org) — the listing's
    // install source read resolves through the claimed (sourceAgentId,
    // authorOrgId) pair, so this row carries the requirements snapshot.
    const source = await createAgent(
      {
        name: "Collision Source",
        description: "The foreign org's agent",
        endpoint: "http://agentos.test/agui/comp-439-src",
        authMode: "jwt",
        origin: "builder",
        authorUserId: AUTHOR,
        remoteAgentId: "comp-439-src",
        requirements: {
          model: { provider: "openai", id: "gpt-4o-mini", platformTier: true, depKey: "openai_api_key", name: "OpenAIChat" },
          tools: [],
          connectors: [],
        },
      },
      AUTHOR_ORG,
    );
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: source.id,
      authorUserId: AUTHOR,
      authorOrgId: AUTHOR_ORG,
      card: { name: "Foreign Listing", tagline: "t", description: "d" },
    });
    // The twin in the CALLER's org, authored by them — the collision
    // state (the author-only gate passes on the twin alone).
    await query(
      `INSERT INTO agents (id, name, description, endpoint, org_id, origin, author_user_id, remote_agent_id, auth_mode)
       VALUES ($1, 'Collision Twin', '', '', $2, 'builder', $3, 'comp-439-twin', 'none')`,
      [source.id, testOrg, synthetic.id],
    );
    // A real owned-copy install so the skipped STAMP is pinned too (the
    // #497 consequence): without the re-proof the twin's delete would
    // tombstone this copy. The beforeEach-armed platform mocks cover the
    // install (knowledge-less config → the "none" KB state).
    const install = await installBuilderTemplate(listing, testOrg, "installer-user-439");

    const res = await deleteAgentById(source.id);
    // The local delete proceeded — the skip must not block it.
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
    expect(mockDeleteComponent).toHaveBeenCalledWith("comp-439-twin");
    expect(await getAgent(source.id, testOrg)).toBeNull();
    // The foreign listing was NOT unpublishsed, and its installed copy
    // (sitting in the deleting org) was NOT stamped into Removed.
    const untouched = await getBuilderTemplateBySourceAgentId(source.id);
    expect(untouched?.isActive).toBe(true);
    expect(untouched?.authorOrgId).toBe(AUTHOR_ORG);
    const copy = await getAgent(install.agent.id, testOrg);
    expect(copy).not.toBeNull();
    expect(copy!.templateRemovedAt).toBeUndefined();
  });
});

describe("PATCH — component-meta re-revert after a failed config publish", () => {
  it("re-PATCHes component meta back when config fails after a successful meta write", async () => {
    // Meta applied remotely, config publish failed: the local row reverts,
    // but the component would keep the NEW name — and a later edit would
    // clobber it from the stale local name. The compensating meta re-revert
    // must restore the pre-patch name with the post-meta-write CAS version.
    mockUpdateConfig.mockRejectedValue(new AgentosError(503, "agentos down"));
    const res = await patchAgent(agent.id, { name: "Renamed", instructions: "new prompt" });
    expect(res.status).toBe(503);
    const stored = await getAgent(agent.id, testOrg);
    expect(stored?.name).toBe("Fixture"); // local row reverted
    expect(mockUpdateMeta).toHaveBeenCalledTimes(2);
    expect(mockUpdateMeta).toHaveBeenLastCalledWith("comp-1", { name: "Fixture" }, 3);
  });

  it("does not re-revert meta when the meta write itself failed", async () => {
    mockUpdateMeta.mockRejectedValue(new AgentosError(503, "agentos down"));
    await patchAgent(agent.id, { name: "Renamed" });
    expect(mockUpdateMeta).toHaveBeenCalledTimes(1);
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });
});

describe("PATCH — component-version stamp wiring (#446, #459)", () => {
  it("a config-publish PATCH stamps component_version with the POST-publish re-read value", async () => {
    // The route reads the component exactly TWICE on this flow: call 1 is
    // the pre-publish guard read (its version 3 is the CAS guard
    // updateAgentosConfig publishes under), call 2 is the post-publish
    // re-read the stamp learns from — the publish response carries no
    // version, so the platform's advanced current_version is the only
    // correct stamp source. Same discrimination kb-attachment.test.ts
    // pins with its 3-then-4 mock: a stamp carrying the guard's 3 fails
    // here.
    mockGetComponent
      .mockResolvedValueOnce(componentFixture(3)) // call 1 — the guard read
      .mockResolvedValue(componentFixture(4)); // call 2 — the post-publish re-read
    const res = await patchAgent(agent.id, { instructions: "New prompt" });
    expect(res.status).toBe(200);
    // The traced read count: guard (1) + the stamp's post-publish
    // re-read (2). A third read would mean the flow changed.
    expect(mockGetComponent).toHaveBeenCalledTimes(2);
    // The config publish went out under the GUARD's version — call 1's 3.
    expect(mockUpdateConfig).toHaveBeenCalledWith(
      "comp-1",
      expect.any(Object),
      3,
    );
    // Ordering pin: the re-read (component read 2) happens only AFTER the
    // publish — a refactor that re-read pre-publish would still serve 4
    // and pass every value pin above, so the order itself is asserted.
    expect(mockGetComponent.mock.invocationCallOrder[1]).toBeGreaterThan(
      mockUpdateConfig.mock.invocationCallOrder[0],
    );
    // The stamp carries call 2's POST-publish re-read value (4), NOT the
    // guard's 3 — the row's component_version must equal what the
    // platform serves AFTER the publish landed.
    const stored = await getAgent(agent.id, testOrg);
    expect(stored?.componentVersion).toBe(4);
  });

  it("a meta-only PATCH stamps nothing — component_version stays NULL", async () => {
    // The meta-only guarantee at the route level (#446): a rename
    // publishes no config version, so the stamp must never move. The
    // fixture row ships component_version NULL; after the PATCH it must
    // still be NULL — pinned on the raw column too, so the entry's
    // presence-only mapping (undefined ⇔ NULL) can't mask a wrong write.
    const res = await patchAgent(agent.id, { name: "Renamed" });
    expect(res.status).toBe(200);
    // The meta path's component-META update does fire (the route's actual
    // behavior, under the guard's version) — but no config publish ran.
    expect(mockUpdateMeta).toHaveBeenCalledWith("comp-1", { name: "Renamed" }, 3);
    expect(mockUpdateConfig).not.toHaveBeenCalled();
    const stored = await getAgent(agent.id, testOrg);
    expect(stored?.componentVersion).toBeUndefined();
    const raw = await query<{ component_version: number | null }>(
      `SELECT component_version FROM agents WHERE id = $1`,
      [agent.id],
    );
    expect(raw.rows[0]?.component_version).toBeNull();
  });
});

describe("sealed installed copies (#442) — the API-level seal", () => {
  // The bypass attempt, per the security-critical test convention: the
  // attacker is the authenticated INSTALLER on their OWN row — installs
  // stamp author_user_id = the installer, so the author gate passes them
  // by construction. Only the sourceTemplateId seal stands in the way.
  let installed: AgentEntry;

  beforeEach(async () => {
    installed = await createInstalledFixture();
    // The FIXTURE's own platform calls (the install's source reads and
    // component create) must not count against these assertions — each
    // test measures the ROUTE's calls only.
    mockGetComponent.mockClear();
    mockUpdateMeta.mockClear();
    mockUpdateConfig.mockClear();
    mockDeleteComponent.mockClear();
  });

  it("PATCH by the installer (the copy's own author) is refused — no AgentOS write, the recipe is byte-untouched", async () => {
    const res = await patchAgent(installed.id, {
      instructions: "Installer-rewritten prompt",
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("AGENT_BUILDER_MANAGED");
    // The refusal precedes the component read and every write: no config
    // publish, no meta write — the sealed recipe on the copy's component
    // is byte-untouched.
    expect(mockGetComponent).not.toHaveBeenCalled();
    expect(mockUpdateConfig).not.toHaveBeenCalled();
    expect(mockUpdateMeta).not.toHaveBeenCalled();
    // Nothing landed locally either — the row is exactly the install left.
    const stored = await getAgent(installed.id, testOrg);
    expect(stored?.name).toBe("Installed Copy");
    expect(stored?.sourceTemplateId).toBeTruthy();
  });

  it("PATCH refusal precedes body parsing — an invalid-JSON body on an installed row still gets the seal, not a parse error", async () => {
    const res = await patchAgent(installed.id, "not json{");
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("AGENT_BUILDER_MANAGED");
    expect(mockGetComponent).not.toHaveBeenCalled();
    expect(mockUpdateConfig).not.toHaveBeenCalled();
    expect(mockUpdateMeta).not.toHaveBeenCalled();
  });

  it("DELETE on the builder route is refused — the copy and its component are untouched", async () => {
    const res = await deleteAgentById(installed.id);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("AGENT_BUILDER_MANAGED");
    // The refusal precedes the auto-unpublish cascade and the component
    // delete — nothing ran, the copy survives. Removal goes through the
    // standard route (the agents page's Remove flow) instead.
    expect(mockDeleteComponent).not.toHaveBeenCalled();
    expect(await getAgent(installed.id, testOrg)).not.toBeNull();
  });
});
