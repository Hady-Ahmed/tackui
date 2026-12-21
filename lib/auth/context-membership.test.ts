import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getCurrentUser, getRequestUser } from "./context";
import { query } from "@/lib/db/pg";

const { getSession } = vi.hoisted(() => ({ getSession: vi.fn() }));
vi.mock("./auth", () => ({ auth: { api: { getSession } }, isAuthDisabled: () => false }));
vi.mock("./migrate", () => ({ ensureAuthTables: async () => true }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

const user = { id: "test-user", name: "Example User", role: "user" };
const request = new Request("http://localhost/api/agents");
const sessionId = "test-session";

async function setSession(activeOrgId: string | null, role = user.role) {
  await query(`INSERT INTO "session" (id, "userId", "activeOrganizationId") VALUES ($1, $2, $3)`,
    [sessionId, user.id, activeOrgId]);
  getSession.mockImplementation(async () => {
    const { rows } = await query<{ id: string; activeOrganizationId: string | null }>(
      `SELECT id, "activeOrganizationId" FROM "session" WHERE id = $1`, [sessionId]);
    return { user: { ...user, role }, session: rows[0] };
  });
}

beforeAll(async () => {
  await query(`CREATE TABLE member
    (id TEXT PRIMARY KEY, "organizationId" TEXT, "userId" TEXT, role TEXT, "createdAt" TIMESTAMPTZ)`);
  await query(`CREATE TABLE "session"
    (id TEXT PRIMARY KEY, "userId" TEXT, "activeOrganizationId" TEXT)`);
});

beforeEach(async () => {
  getSession.mockReset();
  await query(`DELETE FROM member`);
  await query(`DELETE FROM "session"`);
  await query(`INSERT INTO member VALUES
    ('personal-member', 'personal', $1, 'owner', '2026-01-01'),
    ('shared-member', 'shared', $1, 'member', '2026-01-02'),
    ('other-member', 'other', 'another-user', 'owner', '2026-01-01')`,
    [user.id]);
});

describe("workspace membership in authenticated requests", () => {
  it("preserves an active shared workspace with a valid membership", async () => {
    await setSession("shared");

    expect(await getCurrentUser()).toMatchObject({ orgId: "shared" });
    expect(await getRequestUser(request)).toMatchObject({ orgId: "shared" });
  });

  it("rejects a stale workspace request after removal and restores the personal workspace", async () => {
    await setSession("shared");
    await query(`DELETE FROM member WHERE id = 'shared-member'`);

    expect(await getRequestUser(request)).toBeNull();
    expect(await getCurrentUser()).toMatchObject({ orgId: "personal" });
  });

  it("requires membership even for platform admins", async () => {
    await setSession("other", "admin");

    expect(await getCurrentUser()).toBeNull();
    expect(await getRequestUser(request)).toMatchObject({ orgId: "personal", role: "admin" });
  });

  it("fails closed for users with no workspace memberships", async () => {
    await setSession("shared");
    await query(`DELETE FROM member WHERE "userId" = $1`, [user.id]);

    expect(await getCurrentUser()).toBeNull();
    expect(await getRequestUser(request)).toBeNull();
  });
});
