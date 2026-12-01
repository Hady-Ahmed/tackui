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

const mockDeleteKnowledgeContent = vi.fn();
const mockUpdateConfig = vi.fn();
vi.mock("@/lib/agents/builder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agents/builder")>();
  return {
    ...actual,
    deleteKnowledgeContent: (...a: unknown[]) => mockDeleteKnowledgeContent(...a),
    updateAgentosConfig: (...a: unknown[]) => mockUpdateConfig(...a),
  };
});

import { DELETE } from "./route";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { AgentosError } from "@/lib/agents/builder";
import {
  createKnowledgeBase,
  listKnowledgeBases,
  getKnowledgeBase,
  type KbEntry,
} from "@/lib/agents/kb-store";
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

async function seedMemberRow(userId: string, role: string) {
  await query(
    `INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, $4, now())`,
    [`m-${userId}`, testOrg, userId, role],
  );
}

function deleteDoc(kbId: string, contentId = "c2") {
  return DELETE(
    new Request(`http://localhost/api/kb/${kbId}/content/${contentId}`, {
      method: "DELETE",
    }),
    { params: Promise.resolve({ id: kbId, contentId }) },
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  await runMigrations();
  await query(`DELETE FROM knowledge_bases`);
  await query(`DELETE FROM agents`);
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
  owner = { id: "kb-owner-1", role: "user", orgId: testOrg, name: "Owner", email: null };
  member = { id: "member-1", role: "user", orgId: testOrg, name: "Member", email: null };
  admin = { id: "admin-1", role: "admin", orgId: testOrg, name: "Admin", email: null };
  orgAdmin = { id: "org-admin-1", role: "user", orgId: testOrg, name: "OrgAdmin", email: null };
  await seedMemberRow(orgAdmin.id, "admin");
  await seedMemberRow(member.id, "member");

  mockDeleteKnowledgeContent.mockResolvedValue(undefined);
  kb = await createKnowledgeBase({ name: "Team Docs", createdBy: owner.id }, testOrg);
  mockGetCurrentUser.mockImplementation(async () => owner);
});

describe("DELETE /api/kb/[id]/content/[contentId]", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetCurrentUser.mockResolvedValue(null);
    expect((await deleteDoc(kb.id)).status).toBe(401);
  });

  it("rides the knowledgeMutate bucket", async () => {
    await deleteDoc(kb.id);
    expect(checkUserLimit).toHaveBeenCalledWith(owner.id, "knowledgeMutate");
  });

  it("returns 429 when the rate limit refuses", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      new Response("Rate limited", { status: 429 }) as never,
    );
    expect((await deleteDoc(kb.id)).status).toBe(429);
    expect(mockDeleteKnowledgeContent).not.toHaveBeenCalled();
  });

  it("returns 404 for an unknown KB and for a foreign-org KB (no existence oracle)", async () => {
    expect((await deleteDoc("nope")).status).toBe(404);
    await createKnowledgeBase({ name: "Foreign", createdBy: "someone" }, otherOrg);
    const foreign = (await listKnowledgeBases(otherOrg))[0]!;
    expect((await deleteDoc(foreign.id)).status).toBe(404);
    expect(mockDeleteKnowledgeContent).not.toHaveBeenCalled();
  });

  it("returns 403 for an authenticated non-owner org member (admins exempt)", async () => {
    mockGetCurrentUser.mockImplementation(async () => member);
    const res = await deleteDoc(kb.id);
    expect(res.status).toBe(403);
    // The body names the gate and the remedy (#384).
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("owner and org admins");
    expect(body.error).toContain("ask the owner or an org admin");
    expect(mockDeleteKnowledgeContent).not.toHaveBeenCalled();
  });

  it("deletes the content for the owner and answers ok (idempotent service posture)", async () => {
    const res = await deleteDoc(kb.id, "c9");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    // The corpus is addressed by the KB row's storage_key — resolved by
    // the store, never derived route-side.
    expect(mockDeleteKnowledgeContent).toHaveBeenCalledWith({
      componentId: kb.storageKey,
      contentId: "c9",
    });
  });

  it("deletes for a platform admin who is not the owner", async () => {
    mockGetCurrentUser.mockImplementation(async () => admin);
    expect((await deleteDoc(kb.id)).status).toBe(200);
  });

  it("deletes for an org admin (member-table role) who is not the owner", async () => {
    mockGetCurrentUser.mockImplementation(async () => orgAdmin);
    expect((await deleteDoc(kb.id)).status).toBe(200);
  });

  it("maps a service failure to the same status", async () => {
    mockDeleteKnowledgeContent.mockRejectedValue(new AgentosError(502, "unavailable"));
    expect((await deleteDoc(kb.id)).status).toBe(502);
  });

  it("never publishes an agent config — no detach lifecycle here", async () => {
    // These routes curate the corpus; agents referencing it keep their
    // config ref. Deleting the "last" doc (empty list semantics aside)
    // must not publish anything.
    mockUpdateConfig.mockClear();
    await deleteDoc(kb.id);
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });
});
