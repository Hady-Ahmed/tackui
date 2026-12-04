import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";

// AGENTOS env must be set before lib/config/agentos is imported.
vi.hoisted(() => {
  process.env.AGENTOS_BASE_URL = "http://agentos.test";
  process.env.AGENTOS_JWT_SECRET = "b".repeat(64);
});

// The service half is mocked; the local stores (agent-store, kb-store) and
// the publish machinery run REAL against pg-mem. The keyed lock is a
// controllable wrapper over the real one: every test gets true FIFO
// semantics, and the lock-unavailable test flips it at the seam.
const mockKeyedLock = vi.hoisted(() => ({
  impl: undefined as undefined | ((key: string, fn: () => Promise<unknown>) => Promise<unknown>),
  actual: undefined as undefined | ((key: string, fn: () => Promise<unknown>) => Promise<unknown>),
}));
vi.mock("@/lib/db/keyed-lock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db/keyed-lock")>();
  mockKeyedLock.actual = actual.withKeyedLock as unknown as (key: string, fn: () => Promise<unknown>) => Promise<unknown>;
  return {
    ...actual,
    withKeyedLock: ((key: string, fn: () => Promise<unknown>) =>
      mockKeyedLock.impl
        ? mockKeyedLock.impl(key, fn)
        : mockKeyedLock.actual!(key, fn)) as typeof actual.withKeyedLock,
  };
});

const mockGetComponent = vi.fn();
const mockGetCurrentConfig = vi.fn();
const mockUpdateConfig = vi.fn();
const mockFetchModels = vi.fn();
const mockFetchTools = vi.fn();
const mockDeleteCorpus = vi.fn();
vi.mock("@/lib/agents/builder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agents/builder")>();
  return {
    ...actual,
    getAgentosComponent: (...a: unknown[]) => mockGetComponent(...a),
    getAgentosCurrentConfig: (...a: unknown[]) => mockGetCurrentConfig(...a),
    updateAgentosConfig: (...a: unknown[]) => mockUpdateConfig(...a),
    fetchAgentosModels: (...a: unknown[]) => mockFetchModels(...a),
    fetchBuilderTools: (...a: unknown[]) => mockFetchTools(...a),
    deleteKnowledgeCorpus: (...a: unknown[]) => mockDeleteCorpus(...a),
  };
});

import {
  cascadeDeleteKnowledgeBase,
  kbAttachmentLockKey,
  listKbUsedBy,
  publishKnowledgeRefDiff,
} from "./kb-attachment";
import { AgentosError, knowledgeRefOf } from "@/lib/agents/builder";
import { KeyedLockUnavailableError } from "@/lib/db/keyed-lock";
import {
  createAgent,
  deleteAgent,
  getAgent,
  listAgents,
} from "@/lib/agents/agent-store";
import {
  createKnowledgeBase,
  getKnowledgeBase,
} from "@/lib/agents/kb-store";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import { useRealPostgres } from "@/lib/db/test-postgres";
import type { AgentEntry } from "@/lib/agents/agents.config";

const MODELS = [
  { provider: "openai", id: "gpt-4o-mini", platform_tier: true, requires_key: true, dep_key: "openai_api_key", name: "OpenAIChat" },
];
const CONTRACT = { provider: "openai", model: "text-embedding-3-small" };

const TEST_ORG = "kb-att-org";
const OTHER_ORG = "kb-att-other-org";
const OWNER = "kb-att-user-1";

const baseRequirements = {
  model: {
    provider: "openai",
    id: "gpt-4o",
    platformTier: true,
    requiresKey: true,
    depKey: "openai_api_key",
    name: "OpenAIChat",
  },
  tools: [],
  connectors: [],
};

function builderAgentInput(
  overrides: Partial<Parameters<typeof createAgent>[0]> = {},
): Parameters<typeof createAgent>[0] {
  return {
    name: "Used-By Agent",
    description: "Seeded for the used-by scan",
    endpoint: "http://platform.internal/agent",
    authMode: "none",
    origin: "builder",
    authorUserId: OWNER,
    remoteAgentId: "comp-aaa",
    requirements: {
      ...baseRequirements,
      knowledge: { ...CONTRACT },
    },
    ...overrides,
  };
}

function componentFixture(currentVersion = 3) {
  return {
    id: "comp-aaa",
    component_id: "comp-aaa",
    component_type: "agent",
    name: "Fixture",
    current_version: currentVersion,
    deleted_at: null,
  };
}

/** The default config read: a plain knowledge-less builder config. */
function configFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "comp-aaa",
    name: "Fixture",
    model: { id: "gpt-4o-mini", name: "OpenAIChat" },
    instructions: ["base prompt"],
    tools: [],
    ...overrides,
  };
}

let agent: AgentEntry;

async function clearTables() {
  for (const a of await listAgents(TEST_ORG, { bypassOrgScope: true })) {
    await deleteAgent(a.id, TEST_ORG, { bypassOrgScope: true });
  }
  for (const a of await listAgents(OTHER_ORG, { bypassOrgScope: true })) {
    await deleteAgent(a.id, OTHER_ORG, { bypassOrgScope: true });
  }
  await query(`DELETE FROM knowledge_bases`);
}

beforeEach(async () => {
  vi.clearAllMocks();
  mockKeyedLock.impl = undefined;
  await runMigrations();
  await clearTables();
  mockGetComponent.mockResolvedValue(componentFixture());
  mockGetCurrentConfig.mockResolvedValue(configFixture());
  mockUpdateConfig.mockResolvedValue(undefined);
  mockFetchModels.mockResolvedValue(MODELS);
  mockFetchTools.mockResolvedValue([]);
  mockDeleteCorpus.mockResolvedValue(undefined);
  agent = await createAgent(builderAgentInput(), TEST_ORG);
});

afterEach(async () => {
  await clearTables();
});

describe("knowledgeRefOf", () => {
  it("parses a well-formed ref and refuses every malformed shape", () => {
    expect(knowledgeRefOf({ knowledge: { name: "kb-x" } })).toEqual({ name: "kb-x" });
    expect(knowledgeRefOf({})).toBeNull();
    expect(knowledgeRefOf({ knowledge: undefined })).toBeNull();
    expect(knowledgeRefOf({ knowledge: null })).toBeNull();
    expect(knowledgeRefOf({ knowledge: ["kb-x"] })).toBeNull();
    expect(knowledgeRefOf({ knowledge: "kb-x" })).toBeNull();
    expect(knowledgeRefOf({ knowledge: {} })).toBeNull();
    expect(knowledgeRefOf({ knowledge: { name: "" } })).toBeNull();
    expect(knowledgeRefOf({ knowledge: { name: 42 } })).toBeNull();
  });
});

describe("kbAttachmentLockKey", () => {
  it("keys on the org and the corpus name — the identity attach and cascade share", () => {
    expect(kbAttachmentLockKey("org-1", "kb-x")).toBe("knowledge_base:org-1:kb-x");
  });
});

describe("publishKnowledgeRefDiff", () => {
  it("attach publishes the ref VERBATIM (a KB-scoped name, never derived) and freezes the contract", async () => {
    const outcome = await publishKnowledgeRefDiff(agent, "comp-aaa", TEST_ORG, {
      ref: { name: "kb-abc123def456" },
      contract: { ...CONTRACT },
    });
    expect(outcome.ok).toBe(true);
    expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
    const [, config, version] = mockUpdateConfig.mock.calls[0] as [string, Record<string, unknown>, number];
    expect(config.knowledge).toEqual({ name: "kb-abc123def456" });
    expect(version).toBe(3);
    const stored = await getAgent(agent.id, TEST_ORG);
    expect(stored?.requirements?.knowledge).toEqual({ ...CONTRACT });
    if (!outcome.ok) return;
    expect(outcome.updated?.id).toBe(agent.id);
  });

  it("a landed attach stamps the row's component_version with the POST-publish version (#446)", async () => {
    // The guard read sees the pre-publish version (3, the CAS guard);
    // the post-publish re-read sees the platform's advanced version (4)
    // — the stamp must carry the POST-publish value, not the guard's.
    mockGetComponent
      .mockResolvedValueOnce(componentFixture(3))
      .mockResolvedValue(componentFixture(4));
    const outcome = await publishKnowledgeRefDiff(agent, "comp-aaa", TEST_ORG, {
      ref: { name: "kb-abc123def456" },
      contract: { ...CONTRACT },
    });
    expect(outcome.ok).toBe(true);
    const stored = await getAgent(agent.id, TEST_ORG);
    expect(stored?.componentVersion).toBe(4);
  });

  it("a landed detach stamps too — a KB switch is a real config version", async () => {
    mockGetCurrentConfig.mockResolvedValue(
      configFixture({ knowledge: { name: "kb-old" } }),
    );
    mockGetComponent
      .mockResolvedValueOnce(componentFixture(3))
      .mockResolvedValue(componentFixture(5));
    const outcome = await publishKnowledgeRefDiff(agent, "comp-aaa", TEST_ORG, {
      ref: null,
    });
    expect(outcome.ok).toBe(true);
    expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
    const stored = await getAgent(agent.id, TEST_ORG);
    expect(stored?.componentVersion).toBe(5);
  });

  it("a no-op publish (re-attach of the same KB) stamps nothing", async () => {
    mockGetCurrentConfig.mockResolvedValue(
      configFixture({ knowledge: { name: "kb-same" } }),
    );
    const outcome = await publishKnowledgeRefDiff(agent, "comp-aaa", TEST_ORG, {
      ref: { name: "kb-same" },
      contract: { ...CONTRACT },
    });
    expect(outcome).toEqual({ ok: true, updated: null });
    expect(mockGetComponent).not.toHaveBeenCalled();
    const stored = await getAgent(agent.id, TEST_ORG);
    expect(stored?.componentVersion).toBeUndefined();
  });

  it("a failed publish stamps nothing — the stamp only follows a landed version", async () => {
    mockUpdateConfig.mockRejectedValue(new AgentosError(503, "agentos down"));
    const outcome = await publishKnowledgeRefDiff(agent, "comp-aaa", TEST_ORG, {
      ref: { name: "kb-x" },
      contract: { ...CONTRACT },
    });
    expect(outcome.ok).toBe(false);
    const stored = await getAgent(agent.id, TEST_ORG);
    expect(stored?.componentVersion).toBeUndefined();
  });

  it("writes the local snapshot FIRST — the platform publish sees it already landed", async () => {
    // The local-first ordering is the machinery's invariant (the projection
    // never leads the AgentOS): the config publish's mock reads the stored
    // row, which must already carry the contract.
    mockUpdateConfig.mockImplementation(async () => {
      const stored = await getAgent(agent.id, TEST_ORG);
      expect(stored?.requirements?.knowledge).toEqual({ ...CONTRACT });
    });
    await publishKnowledgeRefDiff(agent, "comp-aaa", TEST_ORG, {
      ref: { name: "kb-abc123def456" },
      contract: { ...CONTRACT },
    });
    expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
  });

  it("a switch is ONE publish carrying only the new ref", async () => {
    // Attached to kb-old (config ref + contract); switching to kb-new runs
    // exactly one publish whose diff is the ref swap.
    mockGetCurrentConfig.mockResolvedValue(
      configFixture({ knowledge: { name: "kb-old" } }),
    );
    const outcome = await publishKnowledgeRefDiff(agent, "comp-aaa", TEST_ORG, {
      ref: { name: "kb-new" },
      contract: { ...CONTRACT },
    });
    expect(outcome.ok).toBe(true);
    expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
    const [, config] = mockUpdateConfig.mock.calls[0] as [string, Record<string, unknown>];
    expect(config.knowledge).toEqual({ name: "kb-new" });
  });

  it("detach publishes the config WITHOUT the ref and drops the snapshot's contract", async () => {
    mockGetCurrentConfig.mockResolvedValue(
      configFixture({ knowledge: { name: "kb-old" } }),
    );
    const outcome = await publishKnowledgeRefDiff(agent, "comp-aaa", TEST_ORG, {
      ref: null,
    });
    expect(outcome.ok).toBe(true);
    expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
    const [, config] = mockUpdateConfig.mock.calls[0] as [string, Record<string, unknown>];
    expect("knowledge" in config).toBe(false);
    const stored = await getAgent(agent.id, TEST_ORG);
    expect("knowledge" in (stored?.requirements ?? {})).toBe(false);
    // The re-derived snapshot describes the config (gpt-4o-mini), not the
    // stale local projection (gpt-4o).
    expect(stored?.requirements?.model.id).toBe("gpt-4o-mini");
  });

  it("re-attaching the same KB is a no-op — no publish, no snapshot write", async () => {
    mockGetCurrentConfig.mockResolvedValue(
      configFixture({ knowledge: { name: "kb-same" } }),
    );
    const outcome = await publishKnowledgeRefDiff(agent, "comp-aaa", TEST_ORG, {
      ref: { name: "kb-same" },
      contract: { ...CONTRACT },
    });
    expect(outcome).toEqual({ ok: true, updated: null });
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("detaching a ref-less config is a no-op", async () => {
    const outcome = await publishKnowledgeRefDiff(agent, "comp-aaa", TEST_ORG, {
      ref: null,
    });
    expect(outcome).toEqual({ ok: true, updated: null });
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("falls back to the single-key diff on the snapshot when re-derivation declines", async () => {
    // An empty models catalog declines the full derivation; the existing
    // snapshot ± knowledge must still land (the config diff IS only the
    // knowledge key).
    mockFetchModels.mockResolvedValue([]);
    await publishKnowledgeRefDiff(agent, "comp-aaa", TEST_ORG, {
      ref: { name: "kb-x" },
      contract: { ...CONTRACT },
    });
    const stored = await getAgent(agent.id, TEST_ORG);
    expect(stored?.requirements?.knowledge).toEqual({ ...CONTRACT });
    expect(stored?.requirements?.model.id).toBe("gpt-4o");
  });

  it("reverts the local snapshot and surfaces 409 when the publish loses the version race", async () => {
    // A knowledge-less seed: after a failed attach, the revert must have
    // restored the ref-less snapshot (not the new contract).
    const plain = await createAgent(
      builderAgentInput({
        name: "Plain",
        remoteAgentId: "comp-plain",
        requirements: { ...baseRequirements },
      }),
      TEST_ORG,
    );
    mockUpdateConfig.mockRejectedValue(new AgentosError(409, "version conflict"));
    const outcome = await publishKnowledgeRefDiff(plain, "comp-plain", TEST_ORG, {
      ref: { name: "kb-x" },
      contract: { ...CONTRACT },
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe(409);
    expect((await outcome.error.json()).error).toContain("just updated by someone else");
    const stored = await getAgent(plain.id, TEST_ORG);
    expect("knowledge" in (stored?.requirements ?? {})).toBe(false);
  });

  it("reverts the local snapshot when the publish fails for other reasons", async () => {
    const plain = await createAgent(
      builderAgentInput({
        name: "Plain",
        remoteAgentId: "comp-plain",
        requirements: { ...baseRequirements },
      }),
      TEST_ORG,
    );
    mockUpdateConfig.mockRejectedValue(new AgentosError(503, "agentos down"));
    const outcome = await publishKnowledgeRefDiff(plain, "comp-plain", TEST_ORG, {
      ref: { name: "kb-x" },
      contract: { ...CONTRACT },
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe(503);
    const stored = await getAgent(plain.id, TEST_ORG);
    expect("knowledge" in (stored?.requirements ?? {})).toBe(false);
  });

  it("answers 409 when the current config is unreadable — nothing to diff against", async () => {
    mockGetCurrentConfig.mockResolvedValue(undefined);
    const outcome = await publishKnowledgeRefDiff(agent, "comp-aaa", TEST_ORG, {
      ref: { name: "kb-x" },
      contract: { ...CONTRACT },
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe(409);
    expect((await outcome.error.json()).error).toContain("Couldn't read this agent's current configuration");
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("refuses a ref without the contract at the call boundary (a caller bug, not a 4xx)", async () => {
    await expect(
      publishKnowledgeRefDiff(agent, "comp-aaa", TEST_ORG, {
        ref: { name: "kb-x" },
      }),
    ).rejects.toThrow("requires the embedding contract");
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });
});

describe("listKbUsedBy (ref truth)", () => {
  it("matches the CONFIG ref's name — a KB-scoped storage key, not a derivation", async () => {
    // Two knowledge-enabled builder agents: one whose config names the KB's
    // storage key, one whose config names another corpus. The snapshot
    // alone decides nothing — the ref is run truth.
    const used = await createAgent(
      builderAgentInput({ name: "Refs KB", remoteAgentId: "comp-refs" }),
      TEST_ORG,
    );
    await createAgent(
      builderAgentInput({ name: "Refs Other", remoteAgentId: "comp-other" }),
      TEST_ORG,
    );
    mockGetCurrentConfig.mockImplementation(async (componentId: string) => {
      if (componentId === "comp-refs") return configFixture({ knowledge: { name: "kb-target" } });
      if (componentId === "comp-other") return configFixture({ knowledge: { name: "kb-other" } });
      return configFixture();
    });
    const rows = await listKbUsedBy("kb-target", TEST_ORG, "detail");
    expect(rows).toEqual([{ id: used.id, name: "Refs KB", remoteAgentId: "comp-refs" }]);
  });

  it("matches the legacy derived name when the KB's storage key IS one (backfilled rows)", async () => {
    // The migration backfilled legacy corpora under their by-construction
    // names; those agents' refs still carry kb-<component_id>. The ref is
    // read verbatim, so a matching key resolves the same way.
    mockGetCurrentConfig.mockResolvedValue(
      configFixture({ knowledge: { name: "kb-comp-aaa" } }),
    );
    const rows = await listKbUsedBy("kb-comp-aaa", TEST_ORG, "detail");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(agent.id);
  });

  it("excludes knowledge-enabled agents whose config carries no ref (the crash-window divergence)", async () => {
    // attach writes contract + ref together; a crash between the local
    // snapshot write and the publish can leave contract-without-ref. The
    // config read resolves it: no ref → not used.
    mockGetCurrentConfig.mockResolvedValue(configFixture());
    expect(await listKbUsedBy("kb-comp-aaa", TEST_ORG, "detail")).toEqual([]);
  });

  it("is org-scoped", async () => {
    await createAgent(builderAgentInput({ name: "Foreign" }), OTHER_ORG);
    mockGetCurrentConfig.mockResolvedValue(
      configFixture({ knowledge: { name: "kb-comp-aaa" } }),
    );
    expect(await listKbUsedBy("kb-comp-aaa", OTHER_ORG, "detail")).toHaveLength(1);
    expect(await listKbUsedBy("kb-comp-aaa", TEST_ORG, "detail")).toHaveLength(1);
  });

  it("propagates a failed config read — fail-closed (the count must not understate)", async () => {
    mockGetCurrentConfig.mockRejectedValue(
      new AgentosError(503, "The agent builder is unavailable right now — please try again shortly."),
    );
    await expect(listKbUsedBy("kb-comp-aaa", TEST_ORG, "detail")).rejects.toBeInstanceOf(AgentosError);
  });

  it("returns an empty list when no builder agent declares knowledge", async () => {
    await createAgent(
      builderAgentInput({ requirements: { ...baseRequirements } }),
      TEST_ORG,
    );
    await createAgent(
      builderAgentInput({ name: "Manual", origin: "manual" }),
      TEST_ORG,
    );
    mockGetCurrentConfig.mockResolvedValue(
      configFixture({ knowledge: { name: "kb-comp-aaa" } }),
    );
    expect(await listKbUsedBy("kb-comp-aaa", TEST_ORG, "detail")).toHaveLength(1);
  });

  it("the detail scope stays narrowed — a contract-less builder agent with a live config ref is NOT in the used-by list (#382's accepted cost)", async () => {
    // The detach crash window: contract-less local + ref-in-config. The
    // agent already runs degraded with no retrieval, so the detail count
    // may exclude it — the snapshot narrowing decides without a read.
    await createAgent(
      builderAgentInput({
        name: "Crash Window",
        remoteAgentId: "comp-stranded",
        requirements: { ...baseRequirements },
      }),
      TEST_ORG,
    );
    mockGetCurrentConfig.mockImplementation(async (componentId: string) =>
      componentId === "comp-stranded"
        ? configFixture({ id: componentId, knowledge: { name: "kb-target" } })
        : configFixture(),
    );
    expect(await listKbUsedBy("kb-target", TEST_ORG, "detail")).toEqual([]);
  });

  it("the cascade scope drops the narrowing — the same crash-window agent IS a candidate (#382)", async () => {
    await createAgent(
      builderAgentInput({
        name: "Crash Window",
        remoteAgentId: "comp-stranded",
        requirements: { ...baseRequirements },
      }),
      TEST_ORG,
    );
    mockGetCurrentConfig.mockImplementation(async (componentId: string) =>
      componentId === "comp-stranded"
        ? configFixture({ id: componentId, knowledge: { name: "kb-target" } })
        : configFixture(),
    );
    const rows = await listKbUsedBy("kb-target", TEST_ORG, "cascade");
    expect(rows).toEqual([
      { id: expect.any(String), name: "Crash Window", remoteAgentId: "comp-stranded" },
    ]);
  });
});

describe("listKbUsedBy (real Postgres)", () => {
  it("finds config-referencing builder agents on real Postgres", async (ctx) => {
    const restore = await useRealPostgres();
    if (!restore) {
      ctx.skip(); // Docker-less local environment only; CI must never skip
      return;
    }
    try {
      await query(`DELETE FROM agents`);
      await query(`DELETE FROM knowledge_bases`);
      const attached = await createAgent(builderAgentInput(), TEST_ORG);
      await createAgent(
        builderAgentInput({ name: "Manual Agent", origin: "manual" }),
        TEST_ORG,
      );
      // The crash-window state: contract-less local + ref-in-config. The
      // detail scan's SQL excludes it; the cascade scan's SQL must not
      // (#382) — the divergence is in the SQL, so pin it on real Postgres.
      const stranded = await createAgent(
        builderAgentInput({
          name: "Crash Window",
          remoteAgentId: "comp-stranded",
          requirements: { ...baseRequirements },
        }),
        TEST_ORG,
      );
      mockGetCurrentConfig.mockImplementation(async (componentId: string) =>
        componentId === "comp-stranded"
          ? configFixture({ id: componentId, knowledge: { name: "kb-comp-aaa" } })
          : configFixture({ knowledge: { name: "kb-comp-aaa" } }),
      );

      const detail = await listKbUsedBy("kb-comp-aaa", TEST_ORG, "detail");
      expect(detail.map((row) => row.id)).toEqual([attached.id]);
      const cascade = await listKbUsedBy("kb-comp-aaa", TEST_ORG, "cascade");
      expect(cascade.map((row) => row.id)).toEqual([attached.id, stranded.id]);
      expect(await listKbUsedBy("kb-other", TEST_ORG, "detail")).toEqual([]);
      expect(await listKbUsedBy("kb-other", TEST_ORG, "cascade")).toEqual([]);
    } finally {
      await clearTables();
      restore();
    }
  });
});

describe("cascadeDeleteKnowledgeBase", () => {
  /** The config reads keyed per component: a seeded agent's config names
   *  its KB's storage key; everything else reads plain. */
  const refsByComponent = new Map<string, string>();

  function watchConfigs() {
    mockGetCurrentConfig.mockImplementation(async (componentId: string) => {
      const name = refsByComponent.get(componentId);
      return name
        ? configFixture({ id: componentId, knowledge: { name } })
        : configFixture();
    });
  }

  async function seedAttached(name: string, remoteAgentId: string, kbStorageKey: string) {
    refsByComponent.set(remoteAgentId, kbStorageKey);
    watchConfigs();
    return createAgent(
      builderAgentInput({ name, remoteAgentId }),
      TEST_ORG,
    );
  }

  beforeEach(() => {
    refsByComponent.clear();
    watchConfigs();
  });

  it("detaches every referencing agent, deletes the corpus, then the row — all-or-nothing", async () => {
    const kb = await createKnowledgeBase({ name: "Cascade", createdBy: OWNER }, TEST_ORG);
    const first = await seedAttached("First", "comp-first", kb.storageKey);
    const second = await seedAttached("Second", "comp-second", kb.storageKey);

    const error = await cascadeDeleteKnowledgeBase(kb);
    expect(error).toBeNull();

    // The row is gone.
    expect(await getKnowledgeBase(kb.id, TEST_ORG)).toBeNull();
    // The corpus delete ran exactly once, addressed by the storage key.
    expect(mockDeleteCorpus).toHaveBeenCalledTimes(1);
    expect(mockDeleteCorpus).toHaveBeenCalledWith(kb.storageKey);
    // Every referencing agent was detached: config published ref-less,
    // snapshot contract dropped.
    for (const row of [first, second]) {
      const stored = await getAgent(row.id, TEST_ORG);
      expect("knowledge" in (stored?.requirements ?? {})).toBe(false);
      const publish = mockUpdateConfig.mock.calls.find(
        ([compId]) => compId === row.remoteAgentId,
      ) as unknown as [string, Record<string, unknown>] | undefined;
      expect(publish).toBeDefined();
      expect("knowledge" in (publish![1] ?? {})).toBe(false);
    }
  });

  it("detaches the detach-crash-window agent — contract-less local + ref-in-config is never stranded (#382)", async () => {
    // Detach is local-first: the contract-less snapshot landed, the
    // ref-less publish did not (a crash between the writes, or a publish
    // failure whose compensating revert also failed). The snapshot alone
    // says "not attached"; the config ref says otherwise. The cascade's
    // un-narrowed scan must read the config and detach the agent — the
    // old narrowed scan never entered it, so the KB row and corpus were
    // deleted under the live ref.
    const kb = await createKnowledgeBase({ name: "CrashWindow", createdBy: OWNER }, TEST_ORG);
    const stranded = await createAgent(
      builderAgentInput({
        name: "Stranded",
        remoteAgentId: "comp-stranded",
        requirements: { ...baseRequirements },
      }),
      TEST_ORG,
    );
    refsByComponent.set("comp-stranded", kb.storageKey);
    watchConfigs();

    const error = await cascadeDeleteKnowledgeBase(kb);
    expect(error).toBeNull();

    expect(await getKnowledgeBase(kb.id, TEST_ORG)).toBeNull();
    expect(mockDeleteCorpus).toHaveBeenCalledWith(kb.storageKey);
    // The stranded agent WAS detached: its config was published ref-less.
    const publish = mockUpdateConfig.mock.calls.find(
      ([compId]) => compId === "comp-stranded",
    ) as unknown as [string, Record<string, unknown>] | undefined;
    expect(publish).toBeDefined();
    expect("knowledge" in (publish![1] ?? {})).toBe(false);
    // The snapshot never had a contract; the detach's local write leaves
    // it contract-less still.
    const stored = await getAgent(stranded.id, TEST_ORG);
    expect("knowledge" in (stored?.requirements ?? {})).toBe(false);
  });

  it("a failed config read during the cascade scan aborts the delete — fail-closed (#382)", async () => {
    // The un-narrowed scan widens the read set; it must not weaken the
    // failure posture: an unreadable answer still refuses the deletion
    // (a skipped agent's ref could name the corpus being deleted).
    const kb = await createKnowledgeBase({ name: "ScanFail", createdBy: OWNER }, TEST_ORG);
    await seedAttached("Reader", "comp-reader", kb.storageKey);
    mockGetCurrentConfig.mockRejectedValue(
      new AgentosError(503, "The agent builder is unavailable right now — please try again shortly."),
    );

    await expect(cascadeDeleteKnowledgeBase(kb)).rejects.toBeInstanceOf(AgentosError);
    expect(await getKnowledgeBase(kb.id, TEST_ORG)).not.toBeNull();
    expect(mockDeleteCorpus).not.toHaveBeenCalled();
  });

  it("aborts the WHOLE deletion when one publish fails — the row and corpus survive", async () => {
    const kb = await createKnowledgeBase({ name: "Abort", createdBy: OWNER }, TEST_ORG);
    const first = await seedAttached("First", "comp-first", kb.storageKey);
    await seedAttached("Second", "comp-second", kb.storageKey);
    // The second publish fails after the first landed.
    mockUpdateConfig.mockImplementation(async (componentId: string) => {
      if (componentId === "comp-second") {
        throw new AgentosError(503, "agentos down");
      }
    });

    const error = await cascadeDeleteKnowledgeBase(kb);
    expect(error).not.toBeNull();
    if (error === null) return;
    expect(error.status).toBe(503);

    // The deletion is aborted: the row and the corpus survive. The first
    // agent's publish DID land (it stays detached — safe and converging:
    // the retry's scan no longer finds it).
    expect(await getKnowledgeBase(kb.id, TEST_ORG)).not.toBeNull();
    expect(mockDeleteCorpus).not.toHaveBeenCalled();
    const firstStored = await getAgent(first.id, TEST_ORG);
    expect("knowledge" in (firstStored?.requirements ?? {})).toBe(false);
  });

  it("maps a concurrent agent-edit 409 to delete-flavored copy and aborts", async () => {
    const kb = await createKnowledgeBase({ name: "Race409", createdBy: OWNER }, TEST_ORG);
    await seedAttached("Reader", "comp-race", kb.storageKey);
    mockUpdateConfig.mockRejectedValue(new AgentosError(409, "version conflict"));

    const error = await cascadeDeleteKnowledgeBase(kb);
    expect(error).not.toBeNull();
    if (error === null) return;
    expect(error.status).toBe(409);
    expect((await error.json()).error).toContain("retry the deletion");
    expect(await getKnowledgeBase(kb.id, TEST_ORG)).not.toBeNull();
    expect(mockDeleteCorpus).not.toHaveBeenCalled();
  });

  it("aborts when the corpus delete fails — the row survives for the retry", async () => {
    const kb = await createKnowledgeBase({ name: "CorpusFail", createdBy: OWNER }, TEST_ORG);
    await seedAttached("Reader", "comp-cf", kb.storageKey);
    mockDeleteCorpus.mockRejectedValue(
      new AgentosError(503, "The agent builder is unavailable right now — please try again shortly."),
    );

    const error = await cascadeDeleteKnowledgeBase(kb);
    expect(error).not.toBeNull();
    if (error === null) return;
    expect(error.status).toBe(503);
    expect(await getKnowledgeBase(kb.id, TEST_ORG)).not.toBeNull();
  });

  it("surfaces a bounded-wait lock failure as a 503 'please try again'", async () => {
    const kb = await createKnowledgeBase({ name: "LockBusy", createdBy: OWNER }, TEST_ORG);
    mockKeyedLock.impl = () =>
      Promise.reject(new KeyedLockUnavailableError("wait-timeout", "timed out"));
    const error = await cascadeDeleteKnowledgeBase(kb);
    expect(error).not.toBeNull();
    if (error === null) return;
    expect(error.status).toBe(503);
    expect((await error.json()).error).toContain("please try again");
    expect(await getKnowledgeBase(kb.id, TEST_ORG)).not.toBeNull();
  });

  it("the whole cascade runs inside the KB's attachment lock", async () => {
    const kb = await createKnowledgeBase({ name: "Locked", createdBy: OWNER }, TEST_ORG);
    await seedAttached("Reader", "comp-locked", kb.storageKey);
    const seen: string[] = [];
    mockKeyedLock.impl = (key, fn) =>
      mockKeyedLock.actual!(key, async () => {
        seen.push(key);
        return fn();
      });
    await cascadeDeleteKnowledgeBase(kb);
    expect(seen).toEqual([kbAttachmentLockKey(TEST_ORG, kb.storageKey)]);
  });
});
