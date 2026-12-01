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
// real via importOriginal (the 502 mapping is under test).
const mockFetchKnowledgeList = vi.fn();
vi.mock("@/lib/agents/builder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agents/builder")>();
  return {
    ...actual,
    fetchKnowledgeList: (...a: unknown[]) => mockFetchKnowledgeList(...a),
  };
});

import { GET, PATCH, DELETE } from "./route";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import {
  createKnowledgeBase,
  getKnowledgeBase,
  listKnowledgeBases,
  type KbEntry,
} from "@/lib/agents/kb-store";
import { createAgent } from "@/lib/agents/agent-store";
import { AgentosError } from "@/lib/agents/builder";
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

/** Seed a builder agent whose config snapshot references the KB's
 *  storage_key — the used-by scan's row. */
async function seedReferencingAgent(name: string) {
  return createAgent(
    {
      name,
      description: "Seeded for the used-by scan",
      endpoint: "http://platform.internal/agent",
      authMode: "none",
      origin: "builder",
      authorUserId: owner.id,
      // The scan matches 'kb-' || remote_agent_id against the storage_key;
      // a new KB's key is kb-<kb_id>, so the component id is the KB id.
      remoteAgentId: kb.id,
      requirements: {
        ...baseRequirements,
        knowledge: { provider: "openai", model: "text-embedding-3-small" },
      },
    },
    testOrg,
  );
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
  kb = await createKnowledgeBase({ name: "Team Docs", createdBy: owner.id }, testOrg);
  mockGetCurrentUser.mockImplementation(async () => owner);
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

  it("returns the KB row, the corpus doc list, and the used-by count — any org member", async () => {
    const docs = [{ id: "c1", name: "handbook.pdf", status: "completed", size: 10, createdAt: 1, updatedAt: 2 }];
    mockFetchKnowledgeList.mockResolvedValue(docs);
    await seedReferencingAgent("Reader");
    mockGetCurrentUser.mockImplementation(async () => member);
    const res = await getKb(kb.id);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      kb: KbEntry; docs: typeof docs; usedByCount: number;
    };
    expect(body.kb.id).toBe(kb.id);
    expect(body.kb.storageKey).toBe(kb.storageKey);
    expect(body.docs).toEqual(docs);
    // The count comes from issue 1's store scan over config snapshots.
    expect(body.usedByCount).toBe(1);
    expect(mockFetchKnowledgeList).toHaveBeenCalledWith(kb.storageKey);
  });

  it("counts zero for an unreferenced KB", async () => {
    const res = await getKb(kb.id);
    expect(((await res.json()) as { usedByCount: number }).usedByCount).toBe(0);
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
    expect((await deleteKb(kb.id)).status).toBe(403);
    expect(await getKnowledgeBase(kb.id, testOrg)).not.toBeNull();
  });

  it("returns 409 while a builder agent's config references the storage_key — the row survives", async () => {
    await seedReferencingAgent("Reader");
    const res = await deleteKb(kb.id);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("in use");
    expect(body.error).toContain("1 agent");
    // The refusal is a refusal — the row stays.
    expect(await getKnowledgeBase(kb.id, testOrg)).not.toBeNull();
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
