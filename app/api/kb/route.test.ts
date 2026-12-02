import { beforeEach, describe, it, expect, vi } from "vitest";

// AGENTOS env must be set before lib/config/agentos is imported.
vi.hoisted(() => {
  process.env.AGENTOS_BASE_URL = "http://agentos.test";
  process.env.AGENTOS_JWT_SECRET = "b".repeat(64);
});

// Partial auth mock: getCurrentUser controllable (401 test + member/admin
// personas), everything else real.
const mockGetCurrentUser = vi.fn();
vi.mock("@/lib/auth/context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/context")>();
  return { ...actual, getCurrentUser: (...a: unknown[]) => mockGetCurrentUser(...a) };
});

// Rate limiter always allows (the bucket-name test flips this).
vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));

import { GET, POST } from "./route";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { createKnowledgeBase, listKnowledgeBases } from "@/lib/agents/kb-store";
import { getSyntheticAdmin, type RequestUser } from "@/lib/auth/context";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";

let testOrg: string;
let otherOrg: string;
let owner: RequestUser;
let member: RequestUser;

function getKb() {
  return GET();
}

function postKb(body: unknown, headers?: Record<string, string>) {
  return POST(new Request("http://localhost/api/kb", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers },
  }));
}

beforeEach(async () => {
  vi.clearAllMocks();
  await runMigrations();
  await query(`DELETE FROM knowledge_bases`);
  const synthetic = await getSyntheticAdmin();
  testOrg = synthetic.orgId;
  otherOrg = `${testOrg}-other`;
  owner = synthetic;
  member = { id: "member-1", role: "user", orgId: testOrg, name: "Member", email: null };
  mockGetCurrentUser.mockImplementation(async () => owner);
});

describe("GET /api/kb", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetCurrentUser.mockResolvedValue(null);
    expect((await getKb()).status).toBe(401);
  });

  it("rides the agentRead bucket", async () => {
    await getKb();
    expect(checkUserLimit).toHaveBeenCalledWith(owner.id, "agentRead");
  });

  it("returns 429 when the rate limit refuses", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      new Response("Rate limited", { status: 429 }) as never,
    );
    expect((await getKb()).status).toBe(429);
  });

  it("lists only the org's KBs", async () => {
    const first = await createKnowledgeBase({ name: "First", createdBy: owner.id }, testOrg);
    const second = await createKnowledgeBase({ name: "Second", createdBy: owner.id }, testOrg);
    await createKnowledgeBase({ name: "Foreign", createdBy: "someone" }, otherOrg);
    mockGetCurrentUser.mockImplementation(async () => member);
    const res = await getKb();
    expect(res.status).toBe(200);
    const rows = (await res.json()) as { id: string; name: string; orgId: string }[];
    // Set equality, not order — pg-mem's timestamps can tie across
    // inserts (the store test pins the same posture).
    expect(new Set(rows.map((r) => r.id))).toEqual(new Set([first.id, second.id]));
    expect(rows.every((r) => r.orgId === testOrg)).toBe(true);
  });

  it("returns an empty list for an org with no KBs", async () => {
    const rows = (await (await getKb()).json()) as unknown[];
    expect(rows).toEqual([]);
  });
});

describe("POST /api/kb", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetCurrentUser.mockResolvedValue(null);
    expect((await postKb({ name: "Docs" })).status).toBe(401);
  });

  it("rides the kbMutate bucket", async () => {
    await postKb({ name: "Docs" });
    expect(checkUserLimit).toHaveBeenCalledWith(owner.id, "kbMutate");
  });

  it("returns 429 when the rate limit refuses", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      new Response("Rate limited", { status: 429 }) as never,
    );
    expect((await postKb({ name: "Docs" })).status).toBe(429);
  });

  it("any org member can create — the creator becomes the owner", async () => {
    // A plain member (role "user", no member-table row): create is NOT
    // gated on canManageAgents — the pinned matrix gives it to every org
    // member.
    mockGetCurrentUser.mockImplementation(async () => member);
    const res = await postKb({ name: "Member Docs" });
    expect(res.status).toBe(201);
    const created = (await res.json()) as {
      id: string; name: string; orgId: string; createdBy: string; storageKey: string;
    };
    expect(created.name).toBe("Member Docs");
    expect(created.orgId).toBe(testOrg);
    expect(created.createdBy).toBe(member.id);
    expect(created.id).toMatch(/^[0-9a-f]{12}$/);
    // The storage_key is server-resolved by the store: kb-<id>.
    expect(created.storageKey).toBe(`kb-${created.id}`);
    const rows = await listKnowledgeBases(testOrg);
    expect(rows).toHaveLength(1);
  });

  it("returns 400 for an invalid JSON body", async () => {
    expect((await postKb("{not json")).status).toBe(400);
  });

  it("returns 400 with the validation-details shape for a bad name", async () => {
    for (const name of ["", "   ", "x".repeat(101)]) {
      const res = await postKb({ name });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; details: unknown };
      expect(body.error).toBe("Validation failed");
      expect(body.details).toBeDefined();
    }
    expect((await postKb({})).status).toBe(400);
  });

  it("strips client-forged id / orgId / storageKey / createdBy (server-stamped)", async () => {
    const res = await postKb({
      name: "Hostile",
      id: "attacker-id",
      orgId: "attacker-org",
      storageKey: "kb-attacker",
      createdBy: "attacker",
      // shareableOnPublish is also server-stamped (defaults false): new
      // KBs share nothing until the owner flips the flag via PATCH (#416).
      shareableOnPublish: true,
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as {
      id: string; orgId: string; createdBy: string; storageKey: string; shareableOnPublish: boolean;
    };
    expect(created.id).not.toBe("attacker-id");
    expect(created.orgId).toBe(testOrg);
    expect(created.createdBy).toBe(owner.id);
    expect(created.storageKey).toBe(`kb-${created.id}`);
    expect(created.shareableOnPublish).toBe(false);
  });
});
