import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// Mock the auth context so tests can vary the caller (platform admin vs
// regular member). Solo-mode defaults would make every caller an admin.
const mockGetCurrentUser = vi.fn();
vi.mock("@/lib/auth/context", () => ({
  getCurrentUser: (...a: unknown[]) => mockGetCurrentUser(...a),
}));

// Mock the SSRF guard so route tests focus on route logic.
vi.mock("@/lib/net/safe-fetch", () => ({
  assertSafeUrl: vi.fn().mockResolvedValue(undefined),
  UnsafeUrlError: class UnsafeUrlError extends Error {
    constructor(public readonly reason: string) {
      super(reason);
      this.name = "UnsafeUrlError";
    }
  },
}));

// Mock the rate limiter — defaults to "always allow".
vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));

import { GET, POST } from "./route";
import { listTemplates, deleteTemplate } from "@/lib/catalog/template-store";
import { runMigrations } from "@/lib/db/migrate";
import { assertSafeUrl, UnsafeUrlError } from "@/lib/net/safe-fetch";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { NextResponse } from "next/server";
import { query } from "@/lib/db/pg";

function adminUser() {
  return { id: "admin-1", role: "admin", orgId: "org-1", name: "Admin", email: null };
}
function memberUser() {
  return { id: "member-1", role: "user", orgId: "org-1", name: "Member", email: null };
}

const validBody = {
  name: "Flight Finder",
  slug: "flight-finder",
  tagline: "Find cheap flights",
  description: "Searches live fares",
  endpoint: "http://localhost:8000/agent",
};

async function cleanup() {
  for (const t of await listTemplates({ activeOnly: false })) await deleteTemplate(t.id);
  // listTemplates is platform-only by default — builder-origin listings
  // (created by the list-shape tests) are wiped directly.
  await query(`DELETE FROM agent_templates WHERE origin = 'builder'`);
  // The attribution fixtures below insert runtime-table rows; scope the
  // wipe to their ids so the suite stays self-isolating.
  await query(`DELETE FROM "user" WHERE id LIKE 'catalog-test-%'`);
  await query(`DELETE FROM organization WHERE id LIKE 'catalog-test-%'`);
}

beforeEach(async () => {
  vi.clearAllMocks();
  await runMigrations();
  // Better Auth runtime tables the attribution derivation AND this
  // suite's cleanup read ("user" is a reserved word — double-quoted;
  // same information_schema ensure pattern as the publish route tests'
  // member table — pg-mem's AST audit rejects CREATE TABLE IF NOT
  // EXISTS). The ensures precede cleanup, whose DELETEs touch them.
  const userExists = await query<{ exists: number }>(
    `SELECT count(*)::int AS exists FROM information_schema.tables WHERE table_name = 'user'`,
  );
  if ((userExists.rows[0]?.exists ?? 0) === 0) {
    await query(`CREATE TABLE "user" (id TEXT PRIMARY KEY, name TEXT)`);
  }
  const orgExists = await query<{ exists: number }>(
    `SELECT count(*)::int AS exists FROM information_schema.tables WHERE table_name = 'organization'`,
  );
  if ((orgExists.rows[0]?.exists ?? 0) === 0) {
    await query(`CREATE TABLE organization (id TEXT PRIMARY KEY, name TEXT)`);
  }
  await cleanup();
  mockGetCurrentUser.mockImplementation(async () => adminUser());
  vi.mocked(assertSafeUrl).mockResolvedValue(undefined);
});

function post(body: unknown, ok = true) {
  return new Request("http://localhost/api/catalog", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
    ...(ok ? {} : {}),
  });
}

describe("GET /api/catalog", () => {
  it("returns 200 with active templates for signed-in users", async () => {
    const res = await GET(new Request("http://localhost/api/catalog"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  it("hides deactivated templates by default; ?all=1 includes them for admins", async () => {
    await POST(post({ ...validBody, slug: "active-one" }));
    await POST(post({ ...validBody, slug: "inactive-one", isActive: false }));
    const pub = await GET(new Request("http://localhost/api/catalog"));
    expect((await pub.json())).toHaveLength(1);
    const all = await GET(new Request("http://localhost/api/catalog?all=1"));
    expect(await all.json()).toHaveLength(2);
  });

  it("?all=1 behaves like the default for non-admins", async () => {
    await POST(post({ ...validBody, slug: "active-one" }));
    await POST(post({ ...validBody, slug: "inactive-one", isActive: false }));
    // Only the GET runs as a non-admin — POSTs above ran as the admin.
    mockGetCurrentUser.mockImplementation(async () => memberUser());
    const res = await GET(new Request("http://localhost/api/catalog?all=1"));
    expect(await res.json()).toHaveLength(1);
  });

  it("includes ACTIVE builder listings with attribution in the default list (#414)", async () => {
    // The catalog UI is the publish flow's designed surface: the browse
    // list carries active builder listings alongside the platform
    // templates (platform first, then builder). ?all=1 — the catalog-admin
    // CRUD list — stays platform-only (builder rows answer BUILDER_MANAGED
    // there; the publish routes are the builder surface).
    const { publishBuilderTemplate } = await import("@/lib/catalog/template-store");
    await POST(post({ ...validBody, slug: "platform-one" }));
    await publishBuilderTemplate({
      sourceAgentId: "builder-agent-1",
      authorUserId: "author-1",
      authorOrgId: "org-1",
      card: { name: "Builder Listing", tagline: "t", description: "d" },
    });
    const pub = await GET(new Request("http://localhost/api/catalog"));
    const pubRows = await pub.json();
    expect(pubRows).toHaveLength(2);
    expect(pubRows[0].slug).toBe("platform-one");
    expect(pubRows[0].origin).toBe("platform");
    expect(pubRows[1].slug).toBe("builder-listing");
    expect(pubRows[1].origin).toBe("builder");
    expect(pubRows[1].name).toBe("Builder Listing");
    // No resolvable display rows → null attribution (cards render their
    // fallback), and the raw attribution ids never reach the wire.
    expect(pubRows[1].authorName).toBeNull();
    expect(pubRows[1].authorOrgName).toBeNull();
    expect("authorUserId" in pubRows[1]).toBe(false);
    expect("endpoint" in pubRows[1]).toBe(false);
    const all = await GET(new Request("http://localhost/api/catalog?all=1"));
    const allRows = await all.json();
    expect(allRows).toHaveLength(1);
    expect(allRows[0].slug).toBe("platform-one");
  });

  it("only shows MCP listings while the endpoint used by the author is approved", async () => {
    const { createAgent, deleteAgent } = await import("@/lib/agents/agent-store");
    const { publishBuilderTemplate } = await import("@/lib/catalog/template-store");
    const { upsertConnector, deleteConnector } = await import("@/lib/connectors/connector-store");
    const { addApprovedMcpServer, removeApprovedMcpServer } = await import("@/lib/connectors/approved-mcp");
    const orgId = "approval-owner";
    const server = await upsertConnector({ orgId, name: "company-search", url: "https://company.test/mcp" });
    const source = await createAgent({
      origin: "builder", name: "Company search", description: "Find company docs",
      endpoint: "https://agent.test/agent", authMode: "none",
      authorUserId: "company-author", remoteAgentId: "company-search",
      requirements: {
        model: { provider: "openai", id: "demo", platformTier: false, depKey: "openai_api_key", name: "OpenAIChat" },
        tools: [], connectors: [{ id: server.id, name: server.name }],
      },
    }, orgId);
    await publishBuilderTemplate({
      sourceAgentId: source.id, authorUserId: "company-author", authorOrgId: orgId,
      card: { name: "Company search", tagline: "Find docs", description: "Find company docs" },
    });
    const load = async () => (await GET(new Request("http://localhost/api/catalog"))).json();
    expect(await load()).toEqual([]);
    const approval = await addApprovedMcpServer({ url: server.url, name: "Company search", instructions: "" });
    expect(await load()).toMatchObject([{ slug: "company-search", requiresMcp: true }]);
    await removeApprovedMcpServer(approval!.id);
    expect(await load()).toEqual([]);
    await deleteAgent(source.id, orgId);
    await deleteConnector(orgId, server.name);
  });

  it("derives attribution display names from the user/organization rows (#414)", async () => {
    const { publishBuilderTemplate } = await import("@/lib/catalog/template-store");
    await query(
      `INSERT INTO "user" (id, name) VALUES ('catalog-test-author', 'Ada Lovelace')`,
    );
    await query(
      `INSERT INTO organization (id, name) VALUES ('catalog-test-org', 'Tack UI')`,
    );
    await publishBuilderTemplate({
      sourceAgentId: "builder-agent-1",
      authorUserId: "catalog-test-author",
      authorOrgId: "catalog-test-org",
      card: { name: "Builder Listing", tagline: "t", description: "d" },
    });
    const res = await GET(new Request("http://localhost/api/catalog"));
    const rows = await res.json();
    const listing = rows.find(
      (r: { slug?: string }) => r.slug === "builder-listing",
    );
    expect(listing.authorName).toBe("Ada Lovelace");
    expect(listing.authorOrgName).toBe("Tack UI");
  });

  it("returns 429 when rate limited", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 }),
    );
    const res = await GET(new Request("http://localhost/api/catalog"));
    expect(res.status).toBe(429);
  });
});

describe("GET /api/catalog — the derived takedown bit (#415)", () => {
  const ORG_A = "catalog-test-org-a";
  const ORG_B = "catalog-test-org-b";

  /** Ensure + seed the member table (Better Auth runtime table — the
   *  governance branch of canUnpublish queries it), wipe scoped. */
  async function seedMember(id: string, orgId: string, userId: string, role: string) {
    const exists = await query<{ exists: number }>(
      `SELECT count(*)::int AS exists FROM information_schema.tables WHERE table_name = 'member'`,
    );
    if ((exists.rows[0]?.exists ?? 0) === 0) {
      await query(
        `CREATE TABLE member (id TEXT PRIMARY KEY, "organizationId" TEXT, "userId" TEXT, role TEXT, "createdAt" TIMESTAMPTZ)`,
      );
    }
    await query(
      `INSERT INTO member (id, "organizationId", "userId", role) VALUES ($1, $2, $3, $4)`,
      [id, orgId, userId, role],
    );
  }

  afterEach(async () => {
    // The member table only exists if a test seeded it (the ensure
    // pattern creates it lazily) — guard the wipe the same way.
    const exists = await query<{ exists: number }>(
      `SELECT count(*)::int AS exists FROM information_schema.tables WHERE table_name = 'member'`,
    );
    if ((exists.rows[0]?.exists ?? 0) > 0) {
      await query(`DELETE FROM member WHERE id LIKE 'catalog-test-%'`);
    }
    mockGetCurrentUser.mockImplementation(async () => adminUser());
  });

  it("a platform admin (an authority) gets the bit + source agent id on builder entries", async () => {
    const { publishBuilderTemplate } = await import("@/lib/catalog/template-store");
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: "builder-agent-7",
      authorUserId: "author-1",
      authorOrgId: ORG_A,
      card: { name: "Builder Listing", tagline: "t", description: "d" },
    });
    const res = await GET(new Request("http://localhost/api/catalog"));
    const rows = await res.json();
    const entry = rows.find((r: { id?: string }) => r.id === listing.id);
    expect(entry.canTakedown).toBe(true);
    expect(entry.sourceAgentId).toBe("builder-agent-7");
  });

  it("a plain member gets neither field — the bit is the VIEWER's, not a listing property", async () => {
    const { publishBuilderTemplate } = await import("@/lib/catalog/template-store");
    await seedMember("catalog-test-m1", ORG_A, "member-1", "member");
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: "builder-agent-8",
      authorUserId: "author-9",
      authorOrgId: ORG_A,
      card: { name: "Builder Listing", tagline: "t", description: "d" },
    });
    mockGetCurrentUser.mockImplementation(async () => memberUser());
    const res = await GET(new Request("http://localhost/api/catalog"));
    const rows = await res.json();
    const entry = rows.find((r: { id?: string }) => r.id === listing.id);
    expect("canTakedown" in entry).toBe(false);
    expect("sourceAgentId" in entry).toBe(false);
  });

  it("a source-org admin sees the control ONLY on their org's listings", async () => {
    const { publishBuilderTemplate } = await import("@/lib/catalog/template-store");
    await seedMember("catalog-test-m2", ORG_A, "org-a-admin", "admin");
    await seedMember("catalog-test-m3", ORG_B, "org-b-admin", "admin");
    const mine = await publishBuilderTemplate({
      sourceAgentId: "builder-agent-a",
      authorUserId: "author-a",
      authorOrgId: ORG_A,
      card: { name: "Listing A", tagline: "t", description: "d" },
    });
    const theirs = await publishBuilderTemplate({
      sourceAgentId: "builder-agent-b",
      authorUserId: "author-b",
      authorOrgId: ORG_B,
      card: { name: "Listing B", tagline: "t", description: "d" },
    });

    // Org A's admin: the bit on THEIR org's listing only.
    mockGetCurrentUser.mockImplementation(async () => ({
      id: "org-a-admin",
      role: "user",
      orgId: ORG_A,
      name: "Org A Admin",
      email: null,
    }));
    const res = await GET(new Request("http://localhost/api/catalog"));
    const rows = await res.json();
    const mineEntry = rows.find((r: { id?: string }) => r.id === mine.listing.id);
    const theirsEntry = rows.find((r: { id?: string }) => r.id === theirs.listing.id);
    expect(mineEntry.canTakedown).toBe(true);
    expect(theirsEntry.canTakedown).toBeUndefined();
    expect("sourceAgentId" in theirsEntry).toBe(false);

    // The mirror: org B's admin is an UNRELATED org's admin for listing
    // A — they see nothing on it, and the bit on their own org's.
    mockGetCurrentUser.mockImplementation(async () => ({
      id: "org-b-admin",
      role: "user",
      orgId: ORG_B,
      name: "Org B Admin",
      email: null,
    }));
    const resB = await GET(new Request("http://localhost/api/catalog"));
    const rowsB = await resB.json();
    const mineEntryB = rowsB.find((r: { id?: string }) => r.id === mine.listing.id);
    const theirsEntryB = rowsB.find((r: { id?: string }) => r.id === theirs.listing.id);
    expect("canTakedown" in mineEntryB).toBe(false);
    expect(theirsEntryB.canTakedown).toBe(true);
  });
});

describe("POST /api/catalog", () => {
  it("creates a template (201) with a server-generated id", async () => {
    const res = await POST(post(validBody));
    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.id).toMatch(/^[0-9a-f]{12}$/);
    expect(data.slug).toBe("flight-finder");
    expect("jwtSecret" in data).toBe(false);
  });

  it("returns 403 for non-platform-admins", async () => {
    mockGetCurrentUser.mockImplementation(async () => memberUser());
    const res = await POST(post(validBody));
    expect(res.status).toBe(403);
  });

  it("returns 400 for validation failures (bad slug)", async () => {
    const res = await POST(post({ ...validBody, slug: "Bad Slug!" }));
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain("Validation");
  });

  it("returns 400 for a missing/empty tagline or description", async () => {
    const res = await POST(post({ ...validBody, tagline: "", description: "" }));
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain("Validation");
    expect(data.details.fieldErrors).toHaveProperty("tagline");
    expect(data.details.fieldErrors).toHaveProperty("description");
  });

  it("returns 400 when the icon is a word rather than a single emoji", async () => {
    const res = await POST(post({ ...validBody, icon: "hady" }));
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.details.fieldErrors).toHaveProperty("icon");
  });

  it("returns 400 for invalid JSON", async () => {
    const res = await POST(post("not json"));
    expect(res.status).toBe(400);
  });

  it("returns 400 when SSRF guard rejects the endpoint", async () => {
    vi.mocked(assertSafeUrl).mockRejectedValueOnce(
      new UnsafeUrlError("hostname resolves to a private address"),
    );
    const res = await POST(post({ ...validBody, endpoint: "http://169.254.169.254/" }));
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain("private or internal address");
    const list = await GET(new Request("http://localhost/api/catalog?all=1"));
    expect(await list.json()).toHaveLength(0);
  });

  it("returns 409 when the slug already exists", async () => {
    await POST(post(validBody));
    const res = await POST(post(validBody));
    expect(res.status).toBe(409);
    const data = await res.json();
    expect(data.error).toContain("flight-finder");
  });

  it("returns 402-shaped rejection surface only via plan gates (no plan gate here)", async () => {
    // This route has no plan logic — a sanity check that POST of a
    // pro-gated template succeeds (the gate applies at INSTALL time).
    const res = await POST(post({ ...validBody, requiredPlan: "pro" }));
    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.requiredPlan).toBe("pro");
  });
});
