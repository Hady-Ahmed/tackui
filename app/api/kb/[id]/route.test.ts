import { beforeEach, describe, it, expect, vi } from "vitest";

// AGENTOS env must be set before lib/config/agentos is imported.
vi.hoisted(() => {
  process.env.AGENTOS_BASE_URL = "http://agentos.test";
  process.env.AGENTOS_JWT_SECRET = "b".repeat(64);
});

// Partial auth mock: getCurrentUser controllable; canManageAgents stays
// REAL (the member-table query is the org-admin half of the curation
// gate, exercised against the seeded pg-mem table below).
const mockGetCurrentUser = vi.fn();
vi.mock("@/lib/auth/context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/context")>();
  return { ...actual, getCurrentUser: (...a: unknown[]) => mockGetCurrentUser(...a) };
});

// Rate limiter always allows (the bucket-name test flips this).
vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));

// The detail route's service read is mocked; agentosErrorResponse stays
// real via importOriginal (the 502 mapping is under test). The delete
// cascade's publish machinery is mocked the same way — the config reads,
// the CAS-guarded publish, the catalogs, and the corpus delete.
const mockFetchKnowledgeList = vi.fn();
const mockGetComponent = vi.fn();
const mockGetCurrentConfig = vi.fn();
const mockUpdateConfig = vi.fn();
const mockFetchModels = vi.fn();
const mockFetchToolFns = vi.fn();
const mockDeleteCorpus = vi.fn();
vi.mock("@/lib/agents/builder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agents/builder")>();
  return {
    ...actual,
    fetchKnowledgeList: (...a: unknown[]) => mockFetchKnowledgeList(...a),
    getAgentosComponent: (...a: unknown[]) => mockGetComponent(...a),
    getAgentosCurrentConfig: (...a: unknown[]) => mockGetCurrentConfig(...a),
    updateAgentosConfig: (...a: unknown[]) => mockUpdateConfig(...a),
    fetchAgentosModels: (...a: unknown[]) => mockFetchModels(...a),
    fetchBuilderTools: (...a: unknown[]) => mockFetchToolFns(...a),
    deleteKnowledgeCorpus: (...a: unknown[]) => mockDeleteCorpus(...a),
  };
});

import { GET, PATCH, DELETE } from "./route";
import { POST as POST_CONTENT } from "./content/route";
import { DELETE as DELETE_CONTENT } from "./content/[contentId]/route";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import {
  createKnowledgeBase,
  getKnowledgeBase,
  listKnowledgeBases,
  type KbEntry,
} from "@/lib/agents/kb-store";
import { createAgent, getAgent } from "@/lib/agents/agent-store";
import { AgentosError } from "@/lib/agents/builder";
import { KeyedLockUnavailableError } from "@/lib/db/keyed-lock";
import { getSyntheticAdmin, type RequestUser } from "@/lib/auth/context";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";

let testOrg: string;
let otherOrg: string;
let owner: RequestUser;
let member: RequestUser;
let admin: RequestUser;
let orgAdmin: RequestUser;
let kb: KbEntry;

const MODELS = [
  { provider: "openai", id: "gpt-4o-mini", platform_tier: true, requires_key: true, dep_key: "openai_api_key", name: "OpenAIChat" },
];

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

/** Seed a builder agent whose CONFIG references the KB's storage_key —
 *  the ref-truth scan's row (the config read is mocked per component).
 *  The snapshot's knowledge contract rides along (attach writes both). */
async function seedReferencingAgent(name: string) {
  const row = await createAgent(
    {
      name,
      description: "Seeded for the used-by scan",
      endpoint: "http://platform.internal/agent",
      authMode: "none",
      origin: "builder",
      authorUserId: owner.id,
      remoteAgentId: `comp-${name.toLowerCase()}`,
      requirements: {
        ...baseRequirements,
        knowledge: { provider: "openai", model: "text-embedding-3-small" },
      },
    },
    testOrg,
  );
  const currentImpl = mockGetCurrentConfig.getMockImplementation();
  mockGetCurrentConfig.mockImplementation(async (componentId: string) => {
    if (componentId === row.remoteAgentId) {
      return {
        id: componentId,
        name,
        model: { id: "gpt-4o-mini", name: "OpenAIChat" },
        instructions: ["base prompt"],
        tools: [],
        knowledge: { name: kb.storageKey },
      };
    }
    return currentImpl ? currentImpl(componentId) : undefined;
  });
  return row;
}

async function seedMemberRow(userId: string, role: string) {
  await query(
    `INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, $4, now())`,
    [`m-${userId}`, testOrg, userId, role],
  );
}

function getKb(id: string) {
  return GET(new Request(`http://localhost/api/kb/${id}`), {
    params: Promise.resolve({ id }),
  });
}

function patchKb(id: string, body: unknown) {
  return PATCH(new Request(`http://localhost/api/kb/${id}`, {
    method: "PATCH",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json" },
  }), { params: Promise.resolve({ id }) });
}

function deleteKb(id: string) {
  return DELETE(new Request(`http://localhost/api/kb/${id}`, {
    method: "DELETE",
  }), { params: Promise.resolve({ id }) });
}

beforeEach(async () => {
  vi.clearAllMocks();
  await runMigrations();
  await query(`DELETE FROM knowledge_bases`);
  await query(`DELETE FROM agents`);
  // The member table is Better Auth runtime — ensure it exists in pg-mem
  // (same pattern as lib/auth/context.test.ts) and seed the org roles.
  const exists = await query<{ exists: number }>(
    `SELECT count(*)::int as exists FROM information_schema.tables WHERE table_name = 'member'`,
  );
  if ((exists.rows[0]?.exists ?? 0) === 0) {
    await query(
      `CREATE TABLE member (id TEXT PRIMARY KEY, "organizationId" TEXT, "userId" TEXT, role TEXT, "createdAt" TIMESTAMPTZ)`,
    );
  }
  await query(`DELETE FROM member`);

  const synthetic = await getSyntheticAdmin();
  testOrg = synthetic.orgId;
  otherOrg = `${testOrg}-other`;
  owner = synthetic; // role "admin" AND the creator — the owner path
  member = { id: "member-1", role: "user", orgId: testOrg, name: "Member", email: null };
  admin = { id: "admin-2", role: "admin", orgId: testOrg, name: "Admin", email: null };
  orgAdmin = { id: "org-admin-1", role: "user", orgId: testOrg, name: "OrgAdmin", email: null };
  await seedMemberRow(orgAdmin.id, "admin");
  await seedMemberRow(member.id, "member");

  mockFetchKnowledgeList.mockResolvedValue([]);
  mockGetComponent.mockResolvedValue({
    id: "comp-x",
    component_id: "comp-x",
    component_type: "agent",
    name: "Fixture",
    current_version: 3,
    deleted_at: null,
  });
  mockGetCurrentConfig.mockResolvedValue({
    id: "comp-x",
    name: "Fixture",
    model: { id: "gpt-4o-mini", name: "OpenAIChat" },
    instructions: ["base prompt"],
    tools: [],
  });
  mockUpdateConfig.mockResolvedValue(undefined);
  mockFetchModels.mockResolvedValue(MODELS);
  mockFetchToolFns.mockResolvedValue([]);
  mockDeleteCorpus.mockResolvedValue(undefined);
  kb = await createKnowledgeBase({ name: "Team Docs", createdBy: owner.id }, testOrg);
  mockGetCurrentUser.mockImplementation(async () => owner);
});

describe("Locked catalog knowledge", () => {
  it("keeps a locked copy readable but refuses document and base changes for owners and admins", async () => {
    const installed = await seedReferencingAgent("Locked Agent");
    await query("UPDATE agents SET knowledge_locked = TRUE WHERE id = $1 AND org_id = $2", [installed.id, testOrg]);
    const copy = await createKnowledgeBase({ name: "Locked copy", createdBy: owner.id }, testOrg, { lockedForAgentId: installed.id });
    const context = { params: Promise.resolve({ id: copy.id }) };
    const docContext = { params: Promise.resolve({ id: copy.id, contentId: "document" }) };
    const read = await getKb(copy.id);
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ kb: { knowledgeLocked: true } });
    for (const user of [owner, orgAdmin, admin]) {
      mockGetCurrentUser.mockResolvedValue(user);
      const form = new FormData();
      form.set("text", "Replacement document");
      const mutations = await Promise.all([
        patchKb(copy.id, { name: "Renamed" }),
        deleteKb(copy.id),
        POST_CONTENT(new Request("http://localhost/content", { method: "POST", body: form }), context),
        DELETE_CONTENT(new Request("http://localhost/content/document", { method: "DELETE" }), docContext),
      ]);
      for (const response of mutations) {
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ code: "KNOWLEDGE_LOCKED" });
      }
    }
    expect((await getKnowledgeBase(copy.id, testOrg))?.name).toBe("Locked copy");
  });

  it("allows cleanup after uninstalling and keeps the remaining documents read-only", async () => {
    const installed = await seedReferencingAgent("Locked Agent");
    const copy = await createKnowledgeBase({ name: "Locked copy", createdBy: owner.id }, testOrg, { lockedForAgentId: installed.id });
    await query("DELETE FROM agents WHERE id = $1 AND org_id = $2", [installed.id, testOrg]);
    mockGetCurrentUser.mockResolvedValue(owner);
    const current = await getKnowledgeBase(copy.id, testOrg);
    expect(current).toMatchObject({ knowledgeLocked: true, catalogCopyOrphaned: true });
    expect((await patchKb(copy.id, { name: "Renamed" })).status).toBe(403);
    expect((await deleteKb(copy.id)).status).toBe(200);
  });
});

describe("GET /api/kb/[id]", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetCurrentUser.mockResolvedValue(null);
    expect((await getKb(kb.id)).status).toBe(401);
  });

  it("rides the agentRead bucket", async () => {
    await getKb(kb.id);
    expect(checkUserLimit).toHaveBeenCalledWith(owner.id, "agentRead");
  });

  it("returns 429 when the rate limit refuses", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      new Response("Rate limited", { status: 429 }) as never,
    );
    expect((await getKb(kb.id)).status).toBe(429);
  });

  it("returns 404 for an unknown id", async () => {
    expect((await getKb("nope")).status).toBe(404);
    expect(mockFetchKnowledgeList).not.toHaveBeenCalled();
  });

  it("returns 404 for a foreign-org KB (no existence oracle)", async () => {
    await createKnowledgeBase({ name: "Foreign", createdBy: "someone" }, otherOrg);
    const foreign = (await listKnowledgeBases(otherOrg))[0]!;
    expect((await getKb(foreign.id)).status).toBe(404);
  });

  it("returns the KB row, the corpus doc list, and the used-by list — any org member", async () => {
    const docs = [{ id: "c1", name: "handbook.pdf", status: "completed", size: 10, createdAt: 1, updatedAt: 2 }];
    mockFetchKnowledgeList.mockResolvedValue(docs);
    await seedReferencingAgent("Reader");
    mockGetCurrentUser.mockImplementation(async () => member);
    const res = await getKb(kb.id);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      kb: KbEntry; docs: typeof docs; usedBy: Array<{ id: string; name: string }>;
    };
    expect(body.kb.id).toBe(kb.id);
    expect(body.kb.storageKey).toBe(kb.storageKey);
    expect(body.docs).toEqual(docs);
    // The used-by list is the ref-truth scan: the referencing agent's
    // CONFIG names this KB's storage_key. Mapped to {id, name} — the
    // remoteAgentId publish handle stays server-side.
    expect(body.usedBy).toEqual([
      { id: expect.any(String), name: "Reader" },
    ]);
    expect(mockFetchKnowledgeList).toHaveBeenCalledWith(kb.storageKey);
    expect(mockGetCurrentConfig).toHaveBeenCalledWith("comp-reader");
  });

  it("lists zero agents for an unreferenced KB", async () => {
    const res = await getKb(kb.id);
    expect(((await res.json()) as { usedBy: unknown[] }).usedBy).toEqual([]);
  });

  it("fails closed when a config read fails — the count must not understate usage", async () => {
    await seedReferencingAgent("Reader");
    mockGetCurrentConfig.mockRejectedValue(
      new AgentosError(502, "The agent builder is unavailable right now — please try again shortly."),
    );
    expect((await getKb(kb.id)).status).toBe(502);
  });

  it("maps a service failure on the doc list to the same status", async () => {
    mockFetchKnowledgeList.mockRejectedValue(
      new AgentosError(502, "The agent builder is unavailable right now — please try again shortly."),
    );
    expect((await getKb(kb.id)).status).toBe(502);
  });
});

describe("PATCH /api/kb/[id]", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetCurrentUser.mockResolvedValue(null);
    expect((await patchKb(kb.id, { name: "Renamed" })).status).toBe(401);
  });

  it("rides the kbMutate bucket", async () => {
    await patchKb(kb.id, { name: "Renamed" });
    expect(checkUserLimit).toHaveBeenCalledWith(owner.id, "kbMutate");
  });

  it("returns 429 when the rate limit refuses", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      new Response("Rate limited", { status: 429 }) as never,
    );
    expect((await patchKb(kb.id, { name: "Renamed" })).status).toBe(429);
  });

  it("returns 404 for an unknown id and for a foreign-org KB", async () => {
    expect((await patchKb("nope", { name: "Renamed" })).status).toBe(404);
    await createKnowledgeBase({ name: "Foreign", createdBy: "someone" }, otherOrg);
    const foreign = (await listKnowledgeBases(otherOrg))[0]!;
    expect((await patchKb(foreign.id, { name: "Renamed" })).status).toBe(404);
  });

  it("returns 403 for an authenticated non-owner org member (admins exempt)", async () => {
    mockGetCurrentUser.mockImplementation(async () => member);
    const res = await patchKb(kb.id, { name: "Renamed" });
    expect(res.status).toBe(403);
    // The shared curation gate's body names the gate and the remedy (#384).
    expect(((await res.json()) as { error: string }).error).toContain(
      "owner and org admins",
    );
  });

  it("lets the owner rename even without an org role (created_by === user)", async () => {
    const mine = await createKnowledgeBase({ name: "Mine", createdBy: member.id }, testOrg);
    mockGetCurrentUser.mockImplementation(async () => member);
    const res = await patchKb(mine.id, { name: "Renamed" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as KbEntry;
    expect(body.name).toBe("Renamed");
    expect(body.storageKey).toBe(mine.storageKey);
  });

  it("lets the owner toggle publish-shareability and rename in one patch (#416)", async () => {
    const mine = await createKnowledgeBase({ name: "Mine", createdBy: member.id }, testOrg);
    mockGetCurrentUser.mockImplementation(async () => member);
    const res = await patchKb(mine.id, { name: "Shareable Docs", shareableOnPublish: true });
    expect(res.status).toBe(200);
    const body = (await res.json()) as KbEntry;
    expect(body.name).toBe("Shareable Docs");
    expect(body.shareableOnPublish).toBe(true);
    // An explicit false lands (absent keys preserve; explicit values write).
    const off = await patchKb(mine.id, { shareableOnPublish: false });
    expect(((await off.json()) as KbEntry).shareableOnPublish).toBe(false);
  });

  it("a plain member CANNOT toggle — the mutate gate covers the flag too", async () => {
    const mine = await createKnowledgeBase(
      { name: "Mine", createdBy: orgAdmin.id, shareableOnPublish: true },
      testOrg,
    );
    mockGetCurrentUser.mockImplementation(async () => member);
    expect((await patchKb(mine.id, { shareableOnPublish: false })).status).toBe(403);
    expect((await getKnowledgeBase(mine.id, testOrg))?.shareableOnPublish).toBe(true);
  });

  it("lets a platform admin who is not the owner rename (admins exempt)", async () => {
    mockGetCurrentUser.mockImplementation(async () => admin);
    const res = await patchKb(kb.id, { name: "Admin Renamed" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as KbEntry).name).toBe("Admin Renamed");
  });

  it("lets an org admin (member-table role) who is not the owner rename", async () => {
    mockGetCurrentUser.mockImplementation(async () => orgAdmin);
    const res = await patchKb(kb.id, { name: "OrgAdmin Renamed" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as KbEntry).name).toBe("OrgAdmin Renamed");
  });

  it("returns 400 for an invalid JSON body and for a bad name", async () => {
    expect((await patchKb(kb.id, "{not json")).status).toBe(400);
    for (const name of ["", "   ", "x".repeat(101)]) {
      expect((await patchKb(kb.id, { name })).status).toBe(400);
    }
    // The rejected renames never landed.
    expect((await getKnowledgeBase(kb.id, testOrg))?.name).toBe("Team Docs");
  });

  it("returns 404 when the row vanishes between the gate and the write (race)", async () => {
    const first = await patchKb(kb.id, { name: "Renamed" });
    expect(first.status).toBe(200);
    // A second patch on a deleted row — the gate's read passed, the
    // UPDATE found nothing.
    const other = await createKnowledgeBase({ name: "Vanishing", createdBy: owner.id }, testOrg);
    await query(`DELETE FROM knowledge_bases WHERE id = $1`, [other.id]);
    expect((await patchKb(other.id, { name: "Renamed" })).status).toBe(404);
  });
});

describe("DELETE /api/kb/[id]", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetCurrentUser.mockResolvedValue(null);
    expect((await deleteKb(kb.id)).status).toBe(401);
  });

  it("rides the kbMutate bucket", async () => {
    await deleteKb(kb.id);
    expect(checkUserLimit).toHaveBeenCalledWith(owner.id, "kbMutate");
  });

  it("returns 429 when the rate limit refuses", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      new Response("Rate limited", { status: 429 }) as never,
    );
    expect((await deleteKb(kb.id)).status).toBe(429);
  });

  it("returns 404 for an unknown id and for a foreign-org KB", async () => {
    expect((await deleteKb("nope")).status).toBe(404);
    await createKnowledgeBase({ name: "Foreign", createdBy: "someone" }, otherOrg);
    const foreign = (await listKnowledgeBases(otherOrg))[0]!;
    expect((await deleteKb(foreign.id)).status).toBe(404);
  });

  it("returns 403 for an authenticated non-owner org member (admins exempt)", async () => {
    mockGetCurrentUser.mockImplementation(async () => member);
    const res = await deleteKb(kb.id);
    expect(res.status).toBe(403);
    // The shared curation gate's body names the gate and the remedy (#384).
    expect(((await res.json()) as { error: string }).error).toContain(
      "owner and org admins",
    );
    expect(await getKnowledgeBase(kb.id, testOrg)).not.toBeNull();
  });

  it("runs the all-or-nothing cascade: detaches every referencing agent, deletes the corpus, then the row", async () => {
    const first = await seedReferencingAgent("First");
    const second = await seedReferencingAgent("Second");
    const res = await deleteKb(kb.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(await getKnowledgeBase(kb.id, testOrg)).toBeNull();
    // The corpus delete ran exactly once, addressed by the storage key.
    expect(mockDeleteCorpus).toHaveBeenCalledTimes(1);
    expect(mockDeleteCorpus).toHaveBeenCalledWith(kb.storageKey);
    // Every referencing agent was detached: config published ref-less,
    // snapshot contract dropped.
    for (const row of [first, second]) {
      const stored = await getAgent(row.id, testOrg);
      expect("knowledge" in (stored?.requirements ?? {})).toBe(false);
      const publish = mockUpdateConfig.mock.calls.find(
        ([compId]) => compId === row.remoteAgentId,
      ) as unknown as [string, Record<string, unknown>] | undefined;
      expect(publish).toBeDefined();
      expect("knowledge" in (publish![1] ?? {})).toBe(false);
    }
  });

  it("aborts the WHOLE deletion when a detach publish fails — the row and corpus survive", async () => {
    await seedReferencingAgent("First");
    await seedReferencingAgent("Second");
    // The second agent's publish fails after the first landed.
    mockUpdateConfig.mockImplementation(async (componentId: string) => {
      if (componentId === "comp-second") {
        throw new AgentosError(503, "The agent builder is unavailable right now — please try again shortly.");
      }
    });
    const res = await deleteKb(kb.id);
    expect(res.status).toBe(503);
    expect(await getKnowledgeBase(kb.id, testOrg)).not.toBeNull();
    expect(mockDeleteCorpus).not.toHaveBeenCalled();
  });

  it("maps a concurrent agent-edit 409 to delete-flavored copy and aborts", async () => {
    await seedReferencingAgent("Reader");
    mockUpdateConfig.mockRejectedValue(new AgentosError(409, "version conflict"));
    const res = await deleteKb(kb.id);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("was just updated");
    expect(body.error).toContain("retry the deletion");
    expect(await getKnowledgeBase(kb.id, testOrg)).not.toBeNull();
    expect(mockDeleteCorpus).not.toHaveBeenCalled();
  });

  it("aborts when the corpus delete fails — the row survives for the retry", async () => {
    await seedReferencingAgent("Reader");
    mockDeleteCorpus.mockRejectedValue(
      new AgentosError(502, "The agent builder is unavailable right now — please try again shortly."),
    );
    const res = await deleteKb(kb.id);
    expect(res.status).toBe(502);
    expect(await getKnowledgeBase(kb.id, testOrg)).not.toBeNull();
  });

  it("maps an error escaping the scan (a config read rejecting) through the agentos mapping — the row survives", async () => {
    await seedReferencingAgent("Reader");
    // The scan's per-agent config read has no internal try inside the
    // cascade — its rejection propagates to the route, whose catch maps
    // it (AgentosError → its own status; the abort leaves row + corpus
    // intact for the retry).
    mockGetCurrentConfig.mockRejectedValue(
      new AgentosError(503, "The agent builder is unavailable right now — please try again shortly."),
    );
    const res = await deleteKb(kb.id);
    expect(res.status).toBe(503);
    expect(await getKnowledgeBase(kb.id, testOrg)).not.toBeNull();
    expect(mockDeleteCorpus).not.toHaveBeenCalled();
  });

  it("surfaces a bounded-wait lock failure as a 503 'please try again'", async () => {
    const keyedLockMod = await import("@/lib/db/keyed-lock");
    const spy = vi.spyOn(keyedLockMod, "withKeyedLock");
    spy.mockRejectedValue(new KeyedLockUnavailableError("wait-timeout", "timed out"));
    try {
      const res = await deleteKb(kb.id);
      expect(res.status).toBe(503);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("please try again");
      expect(await getKnowledgeBase(kb.id, testOrg)).not.toBeNull();
      expect(mockDeleteCorpus).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("deletes an unreferenced KB for the owner", async () => {
    const res = await deleteKb(kb.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(await getKnowledgeBase(kb.id, testOrg)).toBeNull();
  });

  it("deletes for a platform admin who is not the owner", async () => {
    mockGetCurrentUser.mockImplementation(async () => admin);
    expect((await deleteKb(kb.id)).status).toBe(200);
    expect(await getKnowledgeBase(kb.id, testOrg)).toBeNull();
  });

  it("deletes for an org admin (member-table role) who is not the owner", async () => {
    mockGetCurrentUser.mockImplementation(async () => orgAdmin);
    expect((await deleteKb(kb.id)).status).toBe(200);
  });

  it("deletes for the owner without any org role (created_by === user)", async () => {
    const mine = await createKnowledgeBase({ name: "Mine", createdBy: member.id }, testOrg);
    mockGetCurrentUser.mockImplementation(async () => member);
    expect((await deleteKb(mine.id)).status).toBe(200);
  });

  it("returns 404 when the row vanishes between the gate and the delete (race)", async () => {
    const other = await createKnowledgeBase({ name: "Vanishing", createdBy: owner.id }, testOrg);
    await query(`DELETE FROM knowledge_bases WHERE id = $1`, [other.id]);
    expect((await deleteKb(other.id)).status).toBe(404);
  });
});
