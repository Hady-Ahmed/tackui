import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";

// AGENTOS env must be set before lib/config/agentos is imported.
vi.hoisted(() => {
  process.env.AGENTOS_BASE_URL = "http://agentos.test";
  process.env.AGENTOS_JWT_SECRET = "b".repeat(64);
});

// The keyed lock is a controllable wrapper over the real one: every test
// gets true FIFO semantics; the race and lock-unavailable tests flip it at
// the seam.
type KeyedLockFn = (key: string, fn: () => Promise<unknown>) => Promise<unknown>;
const mockKeyedLock = vi.hoisted(() => ({
  impl: undefined as undefined | ((key: string, fn: () => Promise<unknown>) => Promise<unknown>),
  actual: undefined as undefined | KeyedLockFn,
  keys: [] as string[],
}));
vi.mock("@/lib/db/keyed-lock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db/keyed-lock")>();
  mockKeyedLock.actual = actual.withKeyedLock as unknown as KeyedLockFn;
  return {
    ...actual,
    withKeyedLock: ((key: string, fn: () => Promise<unknown>) => {
      mockKeyedLock.keys.push(key);
      return mockKeyedLock.impl
        ? mockKeyedLock.impl(key, fn)
        : mockKeyedLock.actual!(key, fn);
    }) as typeof actual.withKeyedLock,
  };
});

// Partial auth mock: getCurrentUser controllable (401 test), getSyntheticAdmin real.
const mockGetCurrentUser = vi.fn();
vi.mock("@/lib/auth/context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/context")>();
  return { ...actual, getCurrentUser: (...a: unknown[]) => mockGetCurrentUser(...a) };
});

// Rate limiter always allows (the bucket-name test flips this).
vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));

// Mock every AgentOS round trip the publish machinery makes; the pure
// helpers and the error shaping stay real via importOriginal.
const mockFetchKnowledgeConfig = vi.fn();
const mockGetComponent = vi.fn();
const mockGetCurrentConfig = vi.fn();
const mockUpdateConfig = vi.fn();
const mockFetchModels = vi.fn();
const mockFetchToolFns = vi.fn();
vi.mock("@/lib/agents/builder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agents/builder")>();
  return {
    ...actual,
    fetchKnowledgeConfig: (...a: unknown[]) => mockFetchKnowledgeConfig(...a),
    getAgentosComponent: (...a: unknown[]) => mockGetComponent(...a),
    getAgentosCurrentConfig: (...a: unknown[]) => mockGetCurrentConfig(...a),
    updateAgentosConfig: (...a: unknown[]) => mockUpdateConfig(...a),
    fetchAgentosModels: (...a: unknown[]) => mockFetchModels(...a),
    fetchBuilderTools: (...a: unknown[]) => mockFetchToolFns(...a),
  };
});

import { PUT, DELETE, GET } from "./route";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { AgentosError } from "@/lib/agents/builder";
import { kbAttachmentLockKey } from "@/lib/agents/kb-attachment";
import { KeyedLockUnavailableError } from "@/lib/db/keyed-lock";
import {
  createAgent,
  getAgent,
  listAgents,
  deleteAgent,
} from "@/lib/agents/agent-store";
import {
  createKnowledgeBase,
  deleteKnowledgeBase,
  listKnowledgeBases,
} from "@/lib/agents/kb-store";
import type { AgentEntry } from "@/lib/agents/agents.config";
import { getSyntheticAdmin } from "@/lib/auth/context";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";

const MODELS = [
  { provider: "openai", id: "gpt-4o-mini", platform_tier: true, requires_key: true, dep_key: "openai_api_key", name: "OpenAIChat" },
];
const KNOWLEDGE_ENABLED = { enabled: true, provider: "openai", model: "text-embedding-3-small" };
const CONTRACT = { provider: "openai", model: "text-embedding-3-small" };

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

function putAttach(agentId: string, body: unknown) {
  return PUT(new Request(`http://localhost/api/agents/${agentId}/knowledge/attachment`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }), { params: Promise.resolve({ id: agentId }) });
}

function deleteAttach(agentId: string) {
  return DELETE(new Request(`http://localhost/api/agents/${agentId}/knowledge/attachment`, {
    method: "DELETE",
  }), { params: Promise.resolve({ id: agentId }) });
}

function getAttach(agentId: string) {
  return GET(new Request(`http://localhost/api/agents/${agentId}/knowledge/attachment`), {
    params: Promise.resolve({ id: agentId }),
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  mockKeyedLock.impl = undefined;
  mockKeyedLock.keys = [];
  await runMigrations();
  const synthetic = await getSyntheticAdmin();
  testOrg = synthetic.orgId;
  authorId = synthetic.id;
  mockGetCurrentUser.mockImplementation(async () => synthetic);
  mockFetchKnowledgeConfig.mockResolvedValue(KNOWLEDGE_ENABLED);
  mockGetComponent.mockResolvedValue(componentFixture());
  mockGetCurrentConfig.mockResolvedValue({
    id: "comp-1",
    name: "Fixture",
    model: { id: "gpt-4o-mini", name: "OpenAIChat" },
    instructions: ["base prompt"],
    tools: [],
  });
  mockUpdateConfig.mockResolvedValue(undefined);
  mockFetchModels.mockResolvedValue(MODELS);
  mockFetchToolFns.mockResolvedValue([]);
  for (const a of await listAgents(testOrg, { bypassOrgScope: true })) {
    await deleteAgent(a.id, testOrg, { bypassOrgScope: true });
  }
  await query(`DELETE FROM knowledge_bases`);
  // The GET's kbOwnerName derivation (#414) queries the Better Auth
  // "user" runtime table (reserved word — double-quoted); the ensure
  // pattern is the publish route tests' member-table one. Tests that
  // exercise the derivation insert their own rows and wipe them.
  const userExists = await query<{ exists: number }>(
    `SELECT count(*)::int as exists FROM information_schema.tables WHERE table_name = 'user'`,
  );
  if ((userExists.rows[0]?.exists ?? 0) === 0) {
    await query(`CREATE TABLE "user" (id TEXT PRIMARY KEY, name TEXT)`);
  }
  await query(`DELETE FROM "user" WHERE id LIKE 'kb-owner-%'`);
  agent = await createFixture();
});

afterEach(async () => {
  for (const a of await listAgents(testOrg, { bypassOrgScope: true })) {
    await deleteAgent(a.id, testOrg, { bypassOrgScope: true });
  }
  await query(`DELETE FROM knowledge_bases`);
});

describe("PUT /api/agents/[id]/knowledge/attachment", () => {
  it("keeps a locked install's attachment read-only even for the installer", async () => {
    const kb = await createKnowledgeBase({ name: "Replacement", createdBy: authorId }, testOrg);
    await query("UPDATE agents SET knowledge_locked = TRUE WHERE id = $1 AND org_id = $2", [agent.id, testOrg]);
    const attach = await putAttach(agent.id, { kbId: kb.id });
    const detach = await deleteAttach(agent.id);
    expect(attach.status).toBe(403);
    expect(detach.status).toBe(403);
    expect(await attach.json()).toMatchObject({ code: "KNOWLEDGE_LOCKED" });
    expect(await detach.json()).toMatchObject({ code: "KNOWLEDGE_LOCKED" });
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("returns 401 when unauthenticated", async () => {
    mockGetCurrentUser.mockResolvedValue(null);
    const res = await putAttach(agent.id, { kbId: "nope" });
    expect(res.status).toBe(401);
  });

  it("rides the agentMutate bucket (an agent edit, not corpus work)", async () => {
    await putAttach(agent.id, { kbId: "nope" });
    expect(checkUserLimit).toHaveBeenCalledWith(authorId, "agentMutate");
  });

  it("returns 404 for an unknown agent and 404 for a non-builder agent", async () => {
    expect((await putAttach("nope", { kbId: "nope" })).status).toBe(404);
    const manual = await createFixture({
      name: "Manual",
      origin: "manual",
      remoteAgentId: undefined,
      endpoint: "http://backend.example.com",
      jwtSecret: undefined,
      authMode: "none",
    });
    expect((await putAttach(manual.id, { kbId: "nope" })).status).toBe(404);
    expect(mockGetComponent).not.toHaveBeenCalled();
  });

  it("returns 403 for a non-author and for a platform admin who is not the author", async () => {
    const notMine = await createFixture({ authorUserId: "someone-else" });
    expect((await putAttach(notMine.id, { kbId: "nope" })).status).toBe(403);
    mockGetCurrentUser.mockImplementation(async () => ({
      id: "admin-1",
      role: "admin",
      orgId: testOrg,
    }));
    expect((await putAttach(notMine.id, { kbId: "nope" })).status).toBe(403);
  });

  it("validates the body: missing kbId, empty kbId, malformed JSON", async () => {
    expect((await putAttach(agent.id, {})).status).toBe(400);
    expect((await putAttach(agent.id, { kbId: "" })).status).toBe(400);
    const res = await PUT(new Request(`http://localhost/api/agents/${agent.id}/knowledge/attachment`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: "not json",
    }), { params: Promise.resolve({ id: agent.id }) });
    expect(res.status).toBe(400);
  });

  it("returns 404 for an unknown KB — before any capability read", async () => {
    const res = await putAttach(agent.id, { kbId: "no-such-kb" });
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("Knowledge base not found");
    expect(mockFetchKnowledgeConfig).not.toHaveBeenCalled();
  });

  it("refuses a knowledge-disabled deployment with 400", async () => {
    const kb = await createKnowledgeBase({ name: "Docs", createdBy: authorId }, testOrg);
    mockFetchKnowledgeConfig.mockResolvedValue({ enabled: false });
    const res = await putAttach(agent.id, { kbId: kb.id });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("Knowledge isn't enabled");
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("maps a capability-signal read failure through agentosErrorResponse — nothing published", async () => {
    const kb = await createKnowledgeBase({ name: "Docs", createdBy: authorId }, testOrg);
    mockFetchKnowledgeConfig.mockRejectedValue(
      new AgentosError(503, "The agent builder is unavailable right now — please try again shortly."),
    );
    const res = await putAttach(agent.id, { kbId: kb.id });
    expect(res.status).toBe(503);
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("attaches: publishes the KB's storage_key verbatim, freezes the contract, answers the updated agent", async () => {
    const kb = await createKnowledgeBase({ name: "Docs", createdBy: authorId }, testOrg);
    const res = await putAttach(agent.id, { kbId: kb.id });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.requirements.knowledge).toEqual(CONTRACT);
    expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
    const [, config] = mockUpdateConfig.mock.calls[0] as [string, Record<string, unknown>];
    expect(config.knowledge).toEqual({ name: kb.storageKey });
    const stored = await getAgent(agent.id, testOrg);
    expect(stored?.requirements?.knowledge).toEqual(CONTRACT);
  });

  it("switches in ONE publish carrying only the new ref", async () => {
    const oldKb = await createKnowledgeBase({ name: "Old", createdBy: authorId }, testOrg);
    const newKb = await createKnowledgeBase({ name: "New", createdBy: authorId }, testOrg);
    mockGetCurrentConfig.mockResolvedValue({
      id: "comp-1",
      name: "Fixture",
      model: { id: "gpt-4o-mini", name: "OpenAIChat" },
      instructions: ["base prompt"],
      tools: [],
      knowledge: { name: oldKb.storageKey },
    });
    const res = await putAttach(agent.id, { kbId: newKb.id, expectedKbId: oldKb.id });
    expect(res.status).toBe(200);
    expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
    const [, config] = mockUpdateConfig.mock.calls[0] as [string, Record<string, unknown>];
    expect(config.knowledge).toEqual({ name: newKb.storageKey });
  });

  it("rejects an attach if a different base was added since the user reviewed it", async () => {
    const current = await createKnowledgeBase({ name: "Current", createdBy: authorId }, testOrg);
    const target = await createKnowledgeBase({ name: "Target", createdBy: authorId }, testOrg);
    mockGetCurrentConfig.mockResolvedValue({ knowledge: { name: current.storageKey } });

    const res = await putAttach(agent.id, { kbId: target.id, expectedKbId: null });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("knowledge base changed");
    expect(mockUpdateConfig).not.toHaveBeenCalled();
    expect((await getAgent(agent.id, testOrg))?.requirements?.knowledge).toBeUndefined();
  });

  it("re-attaching the SAME kb is a no-op: 200, no publish", async () => {
    const kb = await createKnowledgeBase({ name: "Docs", createdBy: authorId }, testOrg);
    // The agent already carries the contract (a normal re-attach), so the
    // config ref matching the target is a plain no-op: nothing published,
    // nothing written.
    const local = await createFixture({
      requirements: {
        model: { provider: "openai", id: "gpt-4o-mini", platformTier: true, depKey: "openai_api_key", name: "OpenAIChat" },
        tools: [],
        connectors: [],
        knowledge: CONTRACT,
      },
    });
    mockGetCurrentConfig.mockResolvedValue({
      id: "comp-1",
      name: "Fixture",
      model: { id: "gpt-4o-mini", name: "OpenAIChat" },
      instructions: ["base prompt"],
      tools: [],
      knowledge: { name: kb.storageKey },
    });
    const res = await putAttach(local.id, { kbId: kb.id });
    expect(res.status).toBe(200);
    expect(mockUpdateConfig).not.toHaveBeenCalled();
    expect(mockGetComponent).not.toHaveBeenCalled();
    const stored = await getAgent(local.id, testOrg);
    expect(stored?.requirements?.knowledge).toEqual(CONTRACT);
  });

  it("re-attaching the SAME kb heals a crash-window ref-without-contract: contract written, nothing published", async () => {
    const kb = await createKnowledgeBase({ name: "Docs", createdBy: authorId }, testOrg);
    // The global fixture's snapshot has NO knowledge field while the
    // config already carries the ref — the detach crash window / PATCH
    // degenerate state. The re-attach converges the local projection.
    mockGetCurrentConfig.mockResolvedValue({
      id: "comp-1",
      name: "Fixture",
      model: { id: "gpt-4o-mini", name: "OpenAIChat" },
      instructions: ["base prompt"],
      tools: [],
      knowledge: { name: kb.storageKey },
    });
    const res = await putAttach(agent.id, { kbId: kb.id });
    expect(res.status).toBe(200);
    expect(mockUpdateConfig).not.toHaveBeenCalled();
    expect(mockGetComponent).not.toHaveBeenCalled();
    const stored = await getAgent(agent.id, testOrg);
    expect(stored?.requirements?.knowledge).toEqual(CONTRACT);
  });

  it("re-attaching with NO local snapshot leaves the untouched no-op path", async () => {
    const kb = await createKnowledgeBase({ name: "Docs", createdBy: authorId }, testOrg);
    await query(`UPDATE agents SET requirements = NULL WHERE id = $1`, [agent.id]);
    mockGetCurrentConfig.mockResolvedValue({
      id: "comp-1",
      name: "Fixture",
      model: { id: "gpt-4o-mini", name: "OpenAIChat" },
      instructions: ["base prompt"],
      tools: [],
      knowledge: { name: kb.storageKey },
    });
    const res = await putAttach(agent.id, { kbId: kb.id });
    expect(res.status).toBe(200);
    expect(mockUpdateConfig).not.toHaveBeenCalled();
    const stored = await getAgent(agent.id, testOrg);
    expect(stored?.requirements ?? null).toBeNull();
  });

  it("maps an escaping AgentosError from the publish reads to its mapped status — nothing published", async () => {
    const kb = await createKnowledgeBase({ name: "Docs", createdBy: authorId }, testOrg);
    mockGetCurrentConfig.mockRejectedValue(
      new AgentosError(503, "The agent builder is unavailable right now — please try again shortly."),
    );
    const res = await putAttach(agent.id, { kbId: kb.id });
    expect(res.status).toBe(503);
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("maps an escaping non-AgentosError to the bounded 502 catch-all", async () => {
    const kb = await createKnowledgeBase({ name: "Docs", createdBy: authorId }, testOrg);
    mockGetCurrentConfig.mockRejectedValue(new Error("boom"));
    const res = await putAttach(agent.id, { kbId: kb.id });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("The agent builder is unavailable right now — please try again shortly.");
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("maps an escaping AgentosError from the detach reads to its mapped status", async () => {
    mockGetCurrentConfig.mockRejectedValue(
      new AgentosError(503, "The agent builder is unavailable right now — please try again shortly."),
    );
    const res = await deleteAttach(agent.id);
    expect(res.status).toBe(503);
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("takes the KB's attachment lock across the re-verify + publish", async () => {
    const kb = await createKnowledgeBase({ name: "Docs", createdBy: authorId }, testOrg);
    const res = await putAttach(agent.id, { kbId: kb.id });
    expect(res.status).toBe(200);
    expect(mockKeyedLock.keys).toEqual([kbAttachmentLockKey(testOrg, kb.storageKey)]);
  });

  it("404s when the KB was cascade-deleted while the request waited on the lock", async () => {
    const kb = await createKnowledgeBase({ name: "Docs", createdBy: authorId }, testOrg);
    // The race: the row read succeeded before the lock; the cascade
    // deleted the row while this request waited — the in-lock re-verify
    // must catch it BEFORE any publish.
    mockKeyedLock.impl = async (_key, fn) => {
      await deleteKnowledgeBase(kb.id, testOrg);
      return fn();
    };
    const res = await putAttach(agent.id, { kbId: kb.id });
    expect(res.status).toBe(404);
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("surfaces a bounded-wait lock failure as a 503 'please try again'", async () => {
    const kb = await createKnowledgeBase({ name: "Docs", createdBy: authorId }, testOrg);
    mockKeyedLock.impl = () =>
      Promise.reject(new KeyedLockUnavailableError("wait-timeout", "timed out"));
    const res = await putAttach(agent.id, { kbId: kb.id });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toContain("please try again");
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("maps a publish 409 (concurrent edit) through with the concurrent-edit copy", async () => {
    const kb = await createKnowledgeBase({ name: "Docs", createdBy: authorId }, testOrg);
    mockUpdateConfig.mockRejectedValue(new AgentosError(409, "version conflict"));
    const res = await putAttach(agent.id, { kbId: kb.id });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("just updated by someone else");
    // The compensating revert restored the ref-less snapshot.
    const stored = await getAgent(agent.id, testOrg);
    expect("knowledge" in (stored?.requirements ?? {})).toBe(false);
  });
});

/** Point the config read at an attached ref — the default fixture's
 *  config is ref-less, so attachment tests opt in through this. Shared
 *  by the GET's shape tests and the canCurate suite below. */
function configWithRef(storageKey: string) {
  mockGetCurrentConfig.mockResolvedValue({
    id: "comp-1",
    name: "Fixture",
    model: { id: "gpt-4o-mini", name: "OpenAIChat" },
    instructions: ["base prompt"],
    tools: [],
    knowledge: { name: storageKey },
  });
}

describe("GET /api/agents/[id]/knowledge/attachment", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetCurrentUser.mockResolvedValue(null);
    expect((await getAttach(agent.id)).status).toBe(401);
  });

  it("rides the agentRead bucket (a read, like the section's other loads)", async () => {
    await getAttach(agent.id);
    expect(checkUserLimit).toHaveBeenCalledWith(authorId, "agentRead");
  });

  it("returns 404 for an unknown agent and 404 for a non-builder agent", async () => {
    expect((await getAttach("nope")).status).toBe(404);
    const manual = await createFixture({
      name: "Manual",
      origin: "manual",
      remoteAgentId: undefined,
      endpoint: "http://backend.example.com",
      jwtSecret: undefined,
      authMode: "none",
    });
    expect((await getAttach(manual.id)).status).toBe(404);
  });

  it("returns 403 for a non-author and for a platform admin who is not the author", async () => {
    const notMine = await createFixture({ authorUserId: "someone-else" });
    expect((await getAttach(notMine.id)).status).toBe(403);
    mockGetCurrentUser.mockImplementation(async () => ({
      id: "admin-1",
      role: "admin",
      orgId: testOrg,
    }));
    expect((await getAttach(notMine.id)).status).toBe(403);
  });

  it("answers {kb: null, canCurate: false, kbOwnerName: null} for an unattached agent — 200, not a 404", async () => {
    const res = await getAttach(agent.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ kb: null, canCurate: false, kbOwnerName: null });
  });

  it("resolves the attached KB row from the config ref's storage_key — verbatim, never derived", async () => {
    const kb = await createKnowledgeBase({ name: "Docs", createdBy: authorId }, testOrg);
    configWithRef(kb.storageKey);
    const res = await getAttach(agent.id);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { kb: { id: string; name: string; storageKey: string } };
    expect(body.kb).toMatchObject({ id: kb.id, name: "Docs", storageKey: kb.storageKey });
  });

  it("answers {kb: null, canCurate: false, kbOwnerName: null} for a config ref whose storage_key has no KB row (dangling ref)", async () => {
    // The crash-window state: a ref exists in the config but the registry
    // row is gone. Reads as unattached — the picker's attach converges
    // the ref — but only after a SUCCESSFUL config read said so.
    configWithRef("kb-vanished");
    const res = await getAttach(agent.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ kb: null, canCurate: false, kbOwnerName: null });
  });

  it("fails closed on a config-read failure — AgentosError mapped, NEVER {kb: null}", async () => {
    // The 404-for-unreachable mismatch is exactly how the UI would end up
    // offering attach while a ref exists: a failed read must surface an
    // error state instead.
    mockGetCurrentConfig.mockRejectedValue(
      new AgentosError(503, "The agent builder is unavailable right now — please try again shortly."),
    );
    const res = await getAttach(agent.id);
    expect(res.status).toBe(503);
  });

  it("maps a hard (non-AgentosError) config-read failure to the bounded 502 catch-all", async () => {
    mockGetCurrentConfig.mockRejectedValue(new Error("boom"));
    const res = await getAttach(agent.id);
    expect(res.status).toBe(502);
  });
});

describe("GET attachment — the viewer's canCurate bit (#384)", () => {
  // The curation bit consults the org membership (canManageAgents), so
  // these tests need the Better Auth member table the route tests for
  // KB content seed the same way.
  beforeEach(async () => {
    const exists = await query<{ exists: number }>(
      `SELECT count(*)::int as exists FROM information_schema.tables WHERE table_name = 'member'`,
    );
    if ((exists.rows[0]?.exists ?? 0) === 0) {
      await query(
        `CREATE TABLE member (id TEXT PRIMARY KEY, "organizationId" TEXT, "userId" TEXT, role TEXT, "createdAt" TIMESTAMPTZ)`,
      );
    }
    await query(`DELETE FROM member`);
  });

  /** The agent's author, downgraded to a plain org member (no platform
   *  role) — authorship still passes the GET's author gate; the bit is
   *  what these tests observe. */
  function authorAsMember() {
    mockGetCurrentUser.mockImplementation(async () => ({
      id: authorId,
      role: "user",
      orgId: testOrg,
      name: "Author",
      email: null,
    }));
  }

  it("is true when the author owns the attached KB", async () => {
    const kb = await createKnowledgeBase({ name: "Docs", createdBy: authorId }, testOrg);
    configWithRef(kb.storageKey);
    const res = await getAttach(agent.id);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { canCurate: boolean };
    expect(body.canCurate).toBe(true);
  });

  describe("GET attachment — the KB owner's display name (#414)", () => {
    // The owner-name derivation queries the Better Auth "user" runtime
    // table (reserved word — double-quoted); same ensure-pattern as the
    // member table above.
    beforeEach(async () => {
      const exists = await query<{ exists: number }>(
        `SELECT count(*)::int as exists FROM information_schema.tables WHERE table_name = 'user'`,
      );
      if ((exists.rows[0]?.exists ?? 0) === 0) {
        await query(`CREATE TABLE "user" (id TEXT PRIMARY KEY, name TEXT)`);
      }
      await query(`DELETE FROM "user" WHERE id LIKE 'kb-owner-%'`);
    });

    afterEach(async () => {
      await query(`DELETE FROM "user" WHERE id LIKE 'kb-owner-%'`);
    });

    it("derives the owner's display name from the user row", async () => {
      await query(
        `INSERT INTO "user" (id, name) VALUES ('kb-owner-1', 'Ada Lovelace')`,
      );
      const kb = await createKnowledgeBase(
        { name: "Docs", createdBy: "kb-owner-1" },
        testOrg,
      );
      configWithRef(kb.storageKey);
      const res = await getAttach(agent.id);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { kbOwnerName: string | null };
      expect(body.kbOwnerName).toBe("Ada Lovelace");
    });

    it("answers null when the owner id has no resolvable user row", async () => {
      const kb = await createKnowledgeBase(
        { name: "Docs", createdBy: "kb-owner-gone" },
        testOrg,
      );
      configWithRef(kb.storageKey);
      const res = await getAttach(agent.id);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { kbOwnerName: string | null };
      expect(body.kbOwnerName).toBeNull();
      // The KB row itself still resolves — the caller renders its
      // null-safe fallback.
      const raw = (await (await getAttach(agent.id)).json()) as { kb: { id: string } | null };
      expect(raw.kb?.id).toBe(kb.id);
    });

    it("answers null for a legacy no-owner KB (createdBy absent)", async () => {
      const kb = await createKnowledgeBase(
        { name: "Docs", createdBy: "kb-owner-temp" },
        testOrg,
      );
      // The create path requires an owner; migration 0018's legacy rows
      // predate it. Null the column directly to pin that state.
      await query(`UPDATE knowledge_bases SET created_by = NULL WHERE id = $1`, [kb.id]);
      configWithRef(kb.storageKey);
      const res = await getAttach(agent.id);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { kbOwnerName: string | null };
      expect(body.kbOwnerName).toBeNull();
    });
  });

  it("is false for an author who neither owns the KB nor manages agents — the colleague's-KB case", async () => {
    const kb = await createKnowledgeBase({ name: "Docs", createdBy: "someone-else" }, testOrg);
    configWithRef(kb.storageKey);
    authorAsMember();
    const res = await getAttach(agent.id);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { canCurate: boolean };
    expect(body.canCurate).toBe(false);
  });

  it("is true for a platform-admin author who does not own the KB", async () => {
    const kb = await createKnowledgeBase({ name: "Docs", createdBy: "someone-else" }, testOrg);
    configWithRef(kb.storageKey);
    // The default viewer is the synthetic admin (role "admin").
    const res = await getAttach(agent.id);
    const body = (await res.json()) as { canCurate: boolean };
    expect(body.canCurate).toBe(true);
  });

  it("is true for an org-admin author who does not own the KB", async () => {
    await query(
      `INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, 'admin', now())`,
      [`m-${authorId}`, testOrg, authorId],
    );
    const kb = await createKnowledgeBase({ name: "Docs", createdBy: "someone-else" }, testOrg);
    configWithRef(kb.storageKey);
    authorAsMember();
    const res = await getAttach(agent.id);
    const body = (await res.json()) as { canCurate: boolean };
    expect(body.canCurate).toBe(true);
  });

  it("a legacy no-owner row is admin-curated only — false for a non-admin author", async () => {
    const kb = await createKnowledgeBase({ name: "Docs", createdBy: authorId }, testOrg);
    await query(`UPDATE knowledge_bases SET created_by = NULL WHERE id = $1`, [kb.id]);
    configWithRef(kb.storageKey);
    authorAsMember();
    const res = await getAttach(agent.id);
    const body = (await res.json()) as { canCurate: boolean };
    expect(body.canCurate).toBe(false);
  });
});

describe("DELETE /api/agents/[id]/knowledge/attachment", () => {
  it("preserves an attachment that changed since the installer reviewed it", async () => {
    const reviewed = await createKnowledgeBase({ name: "Reviewed", createdBy: authorId }, testOrg);
    const current = await createKnowledgeBase({ name: "Current", createdBy: authorId }, testOrg);
    mockGetCurrentConfig.mockResolvedValue({ knowledge: { name: current.storageKey } });
    const response = await DELETE(new Request("http://localhost/attachment", {
      method: "DELETE",
      body: JSON.stringify({ expectedKbId: reviewed.id }),
    }), { params: Promise.resolve({ id: agent.id }) });
    expect(response.status).toBe(409);
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it("returns 401 when unauthenticated, 404 for an unknown agent, 403 for a non-author", async () => {
    mockGetCurrentUser.mockResolvedValue(null);
    expect((await deleteAttach(agent.id)).status).toBe(401);
    mockGetCurrentUser.mockImplementation(async () => getSyntheticAdmin());
    expect((await deleteAttach("nope")).status).toBe(404);
    const notMine = await createFixture({ authorUserId: "someone-else" });
    expect((await deleteAttach(notMine.id)).status).toBe(403);
  });

  it("rides the agentMutate bucket", async () => {
    await deleteAttach(agent.id);
    expect(checkUserLimit).toHaveBeenCalledWith(authorId, "agentMutate");
  });

  it("detaches: publishes the config WITHOUT the ref — the KB row and corpus survive", async () => {
    const kb = await createKnowledgeBase({ name: "Docs", createdBy: authorId }, testOrg);
    mockGetCurrentConfig.mockResolvedValue({
      id: "comp-1",
      name: "Fixture",
      model: { id: "gpt-4o-mini", name: "OpenAIChat" },
      instructions: ["base prompt"],
      tools: [],
      knowledge: { name: kb.storageKey },
    });
    const res = await deleteAttach(agent.id);
    expect(res.status).toBe(200);
    expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
    const [, config] = mockUpdateConfig.mock.calls[0] as [string, Record<string, unknown>];
    expect("knowledge" in config).toBe(false);
    const stored = await getAgent(agent.id, testOrg);
    expect("knowledge" in (stored?.requirements ?? {})).toBe(false);
    // The KB row survives the detach (detach never deletes).
    expect(await listKnowledgeBases(testOrg)).toHaveLength(1);
  });

  it("detaching a ref-less agent is a no-op: 200, no publish", async () => {
    const res = await deleteAttach(agent.id);
    expect(res.status).toBe(200);
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });
});
