import { describe, it, expect, beforeEach, vi } from "vitest";

// The builder-origin detail's service seam is mocked; the DB runs real
// against pg-mem. Passthrough keeps AgentosError/agentosErrorResponse real.
const builderMocks = vi.hoisted(() => ({
  getComponent: vi.fn(),
  getCurrentConfig: vi.fn(),
  fetchKnowledgeConfig: vi.fn(),
  fetchKnowledgeList: vi.fn(),
  createComponent: vi.fn(),
  deleteComponent: vi.fn(),
  copyCorpus: vi.fn(),
  deleteCorpus: vi.fn(),
}));
vi.mock("@/lib/agents/builder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agents/builder")>();
  return {
    ...actual,
    getAgentosComponent: (...a: unknown[]) => builderMocks.getComponent(...a),
    getAgentosCurrentConfig: (...a: unknown[]) => builderMocks.getCurrentConfig(...a),
    fetchKnowledgeConfig: (...a: unknown[]) => builderMocks.fetchKnowledgeConfig(...a),
    fetchKnowledgeList: (...a: unknown[]) => builderMocks.fetchKnowledgeList(...a),
    createAgentosComponent: (...a: unknown[]) => builderMocks.createComponent(...a),
    deleteAgentosComponent: (...a: unknown[]) => builderMocks.deleteComponent(...a),
    copyKnowledgeCorpus: (...a: unknown[]) => builderMocks.copyCorpus(...a),
    deleteKnowledgeCorpus: (...a: unknown[]) => builderMocks.deleteCorpus(...a),
  };
});

// Mock the auth context (platform-admin gate + rate limiter bypass).
const mockGetCurrentUser = vi.fn();
vi.mock("@/lib/auth/context", () => ({
  getCurrentUser: (...a: unknown[]) => mockGetCurrentUser(...a),
}));

vi.mock("@/lib/net/safe-fetch", () => ({
  assertSafeUrl: vi.fn().mockResolvedValue(undefined),
  UnsafeUrlError: class UnsafeUrlError extends Error {
    constructor(public readonly reason: string) {
      super(reason);
      this.name = "UnsafeUrlError";
    }
  },
}));

vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));

// Passthrough wrapper around @/lib/db/keyed-lock that counts nothing but
// lets a test inject a lock-wait rejection once — the real updateTemplate
// still runs, so the store surface stays exercised everywhere else.
const mockWithKeyedLock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db/keyed-lock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db/keyed-lock")>();
  mockWithKeyedLock.mockImplementation(actual.withKeyedLock);
  return { ...actual, withKeyedLock: mockWithKeyedLock };
});

import { GET, PATCH, DELETE } from "./route";
import {
  createTemplate,
  updateTemplate,
  getTemplate,
  listTemplates,
  deleteTemplate,
  installTemplate,
  publishBuilderTemplate,
} from "@/lib/catalog/template-store";
import { AgentosError } from "@/lib/agents/builder";
import { createAgent } from "@/lib/agents/agent-store";
import { createKnowledgeBase } from "@/lib/agents/kb-store";
import { KeyedLockUnavailableError } from "@/lib/db/keyed-lock";
import { runMigrations } from "@/lib/db/migrate";
import { assertSafeUrl, UnsafeUrlError } from "@/lib/net/safe-fetch";

// The author-org fixture org the builder-branch listings are published
// from (shared by the member-table seeding and the listing seeder).
const AUTHOR_TEST_ORG = "author-org";

function adminUser() {
  return { id: "admin-1", role: "admin", orgId: "org-1", name: "Admin", email: null };
}
function memberUser() {
  return { id: "member-1", role: "user", orgId: "org-1", name: "Member", email: null };
}

const validInput = {
  name: "Flight Finder",
  slug: "flight-finder",
  tagline: "Find cheap flights",
  description: "Searches live fares",
  endpoint: "http://localhost:8000/agent",
  authMode: "none" as const,
  sortOrder: 0,
  isActive: true,
};

async function cleanup() {
  for (const t of await listTemplates({ activeOnly: false })) await deleteTemplate(t.id);
  // listTemplates is platform-only by default — builder-origin listings
  // (created by the admin-guard tests) are wiped directly.
  await query(`DELETE FROM agent_templates WHERE origin = 'builder'`);
  await query(`DELETE FROM agents`);
  await query(`DELETE FROM knowledge_bases`);
}

// Small subset of pg access for cleanup (template-store owns the rest).
import { query } from "@/lib/db/pg";

function ctx(id: string) {
  return { params: Promise.resolve({ id }) };
}

beforeEach(async () => {
  vi.clearAllMocks();
  await runMigrations();
  await cleanup();
  // The member table is a Better Auth runtime table — the builder branch
  // now derives the viewer's canTakedown bit via canUnpublish (#415),
  // whose governance branch queries it (same ensure-pattern as the
  // publish route tests; pg-mem's AST audit rejects CREATE TABLE IF NOT
  // EXISTS). member-1 is a plain member of the listing's author org, so
  // the member-readable card answers carry no takedown bit.
  const memberExists = await query<{ exists: number }>(
    `SELECT count(*)::int as exists FROM information_schema.tables WHERE table_name = 'member'`,
  );
  if ((memberExists.rows[0]?.exists ?? 0) === 0) {
    await query(
      `CREATE TABLE member (id TEXT PRIMARY KEY, "organizationId" TEXT, "userId" TEXT, role TEXT, "createdAt" TIMESTAMPTZ)`,
    );
  }
  await query(`DELETE FROM member`);
  await query(
    `INSERT INTO member (id, "organizationId", "userId", role) VALUES ('m1', $1, 'member-1', 'member')`,
    [AUTHOR_TEST_ORG],
  );
  mockGetCurrentUser.mockImplementation(async () => adminUser());
  vi.mocked(assertSafeUrl).mockResolvedValue(undefined);
});

describe("GET /api/catalog/[id]", () => {
  it("returns the template + installCount for platform admins", async () => {
    const tpl = await createTemplate(validInput);
    await installTemplate(tpl, "org-1");
    await installTemplate(tpl, "org-2");
    const res = await GET(new Request("http://localhost/api/catalog/x"), ctx(tpl.id));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.slug).toBe("flight-finder");
    expect(data.installCount).toBe(2);
    expect("jwtSecret" in data).toBe(false);
  });

  it("returns 404 for a missing template", async () => {
    const res = await GET(new Request("http://localhost/api/catalog/x"), ctx("missing"));
    expect(res.status).toBe(404);
  });

  it("returns 403 for non-platform-admins", async () => {
    mockGetCurrentUser.mockImplementation(async () => memberUser());
    const tpl = await createTemplate(validInput);
    const res = await GET(new Request("http://localhost/api/catalog/x"), ctx(tpl.id));
    expect(res.status).toBe(403);
  });
});

describe("PATCH /api/catalog/[id]", () => {
  it("updates fields and returns the public shape", async () => {
    const tpl = await createTemplate(validInput);
    const res = await PATCH(
      new Request("http://localhost/api/catalog/x", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Renamed", isActive: false }),
      }),
      ctx(tpl.id),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.name).toBe("Renamed");
    expect(data.isActive).toBe(false);
  });

  it("preserves a draft's publication state, authentication, and ordering when editing copy", async () => {
    const tpl = await createTemplate({
      ...validInput,
      authMode: "jwt",
      jwtSecret: "test-only-secret-for-template-routing",
      sortOrder: 12,
      isActive: false,
    });
    const res = await PATCH(
      new Request("http://localhost/api/catalog/x", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Renamed draft" }),
      }),
      ctx(tpl.id),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      name: "Renamed draft",
      isActive: false,
      authMode: "jwt",
      sortOrder: 12,
    });
  });

  it("returns 404 for a missing template", async () => {
    const res = await PATCH(
      new Request("http://localhost/api/catalog/x", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "X" }),
      }),
      ctx("missing"),
    );
    expect(res.status).toBe(404);
  });

  it("refuses builder-origin listings — author-managed, the admin form is platform-only (#416)", async () => {
    const { publishBuilderTemplate } = await import("@/lib/catalog/template-store");
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: "builder-agent-1",
      authorUserId: "author-1",
      authorOrgId: "org-1",
      card: { name: "Builder Listing", tagline: "t", description: "d" },
    });
    const res = await PATCH(
      new Request("http://localhost/api/catalog/x", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Renamed" }),
      }),
      ctx(listing.id),
    );
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("BUILDER_MANAGED");
    // The listing is untouched.
    expect((await getTemplate(listing.id))?.name).toBe("Builder Listing");
  });

  it("returns 403 for non-platform-admins", async () => {
    mockGetCurrentUser.mockImplementation(async () => memberUser());
    const tpl = await createTemplate(validInput);
    const res = await PATCH(
      new Request("http://localhost/api/catalog/x", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "X" }),
      }),
      ctx(tpl.id),
    );
    expect(res.status).toBe(403);
  });

  it("returns 400 for validation failures", async () => {
    const tpl = await createTemplate(validInput);
    const res = await PATCH(
      new Request("http://localhost/api/catalog/x", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slug: "Invalid Slug!" }),
      }),
      ctx(tpl.id),
    );
    expect(res.status).toBe(400);
  });

  it("returns 400 when a patched icon is a word rather than a single emoji", async () => {
    const tpl = await createTemplate(validInput);
    const res = await PATCH(
      new Request("http://localhost/api/catalog/x", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ icon: "hady" }),
      }),
      ctx(tpl.id),
    );
    expect(res.status).toBe(400);
  });

  it("returns 400 when SSRF guard rejects a changed endpoint", async () => {
    vi.mocked(assertSafeUrl).mockRejectedValueOnce(
      new UnsafeUrlError("private address"),
    );
    const tpl = await createTemplate(validInput);
    const res = await PATCH(
      new Request("http://localhost/api/catalog/x", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ endpoint: "http://169.254.169.254/" }),
      }),
      ctx(tpl.id),
    );
    expect(res.status).toBe(400);
  });

  it("does not trigger the SSRF guard when the endpoint is not in the body", async () => {
    const tpl = await createTemplate(validInput);
    await PATCH(
      new Request("http://localhost/api/catalog/x", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Renamed" }),
      }),
      ctx(tpl.id),
    );
    expect(assertSafeUrl).not.toHaveBeenCalled();
  });

  it("returns 409 when the slug collides", async () => {
    await createTemplate(validInput);
    const other = await createTemplate({ ...validInput, slug: "other-one" });
    const res = await PATCH(
      new Request("http://localhost/api/catalog/x", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slug: "flight-finder" }),
      }),
      ctx(other.id),
    );
    expect(res.status).toBe(409);
  });

  it("maps both keyed-lock wait failures to 503 (retryable), not the generic 500", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const tpl = await createTemplate(validInput);
    mockWithKeyedLock
      .mockRejectedValueOnce(
        new KeyedLockUnavailableError(
          "wait-timeout",
          'keyed-lock: timed out after 30000ms waiting for key "agent_templates:x"',
        ),
      )
      .mockRejectedValueOnce(
        new KeyedLockUnavailableError(
          "queue-full",
          'keyed-lock: wait queue for key "agent_templates:x" is full (32 waiters, cap 32)',
        ),
      );
    for (const body of [{ name: "X" }, { name: "Y" }]) {
      const res = await PATCH(
        new Request("http://localhost/api/catalog/x", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
        ctx(tpl.id),
      );
      expect(res.status).toBe(503);
      expect((await res.json()).error).toBe("Couldn't update the template — please try again.");
    }
    errSpy.mockRestore();
  });

  it("still 500s on an unexpected store failure — the 503 mapping is keyed-lock only", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const tpl = await createTemplate(validInput);
    mockWithKeyedLock.mockRejectedValueOnce(new Error("db down"));
    const res = await PATCH(
      new Request("http://localhost/api/catalog/x", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "X" }),
      }),
      ctx(tpl.id),
    );
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("Couldn't update the template — please try again.");
    errSpy.mockRestore();
  });
});

describe("DELETE /api/catalog/[id]", () => {
  it("deletes the template (204) and tombstones installed copies", async () => {
    const tpl = await createTemplate(validInput);
    const { agent } = await installTemplate(tpl, "org-1");
    const res = await DELETE(new Request("http://localhost/api/catalog/x", { method: "DELETE" }), ctx(tpl.id));
    expect(res.status).toBe(204);
    expect(await getTemplate(tpl.id)).toBeNull();
    // The installed copy survives as a tombstone — listed for history
    // browsing, never runnable again.
    const installed = await query<{ id: string; template_deleted_at: Date | string | null }>(
      `SELECT id, template_deleted_at FROM agents WHERE source_template_id = $1`,
      [tpl.id],
    );
    expect(installed.rows).toHaveLength(1);
    expect(installed.rows[0].id).toBe(agent.id);
    expect(installed.rows[0].template_deleted_at).toBeTruthy();
  });

  it("returns 404 for a missing template", async () => {
    const res = await DELETE(new Request("http://localhost/api/catalog/x", { method: "DELETE" }), ctx("missing"));
    expect(res.status).toBe(404);
  });

  it("returns 403 for non-platform-admins", async () => {
    mockGetCurrentUser.mockImplementation(async () => memberUser());
    const tpl = await createTemplate(validInput);
    const res = await DELETE(new Request("http://localhost/api/catalog/x", { method: "DELETE" }), ctx(tpl.id));
    expect(res.status).toBe(403);
    expect(await getTemplate(tpl.id)).not.toBeNull();
  });

  it("refuses builder-origin listings — no platform tombstone of owned-copy installs (#416)", async () => {
    const { publishBuilderTemplate } = await import("@/lib/catalog/template-store");
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: "builder-agent-1",
      authorUserId: "author-1",
      authorOrgId: "org-1",
      card: { name: "Builder Listing", tagline: "t", description: "d" },
    });
    const res = await DELETE(new Request("http://localhost/api/catalog/x", { method: "DELETE" }), ctx(listing.id));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("BUILDER_MANAGED");
    // The listing row survives (unpublish, not delete, is its lifecycle).
    expect(await getTemplate(listing.id)).not.toBeNull();
  });
});

// updateTemplate is exercised above indirectly; direct import keeps the
// linter honest about the store surface used.
void updateTemplate;

/* ------------------------------------------------------------------------ */
/* GET — builder-origin listings (#412, the installer card)                  */
/*                                                                          */
/* Any signed-in member may read an ACTIVE builder listing; the response    */
/* carries the three-state knowledge preview evaluated live against the     */
/* author's source (service seam mocked, DB real). Inactive listings 404    */
/* to members — they are not publicly visible anymore.                      */
/* ------------------------------------------------------------------------ */

describe("GET /api/catalog/[id] — builder-origin listings", () => {
  const AUTHOR_ORG = AUTHOR_TEST_ORG;
  const CONTRACT = { provider: "openai", model: "text-embedding-3-small" };

  /** The author's agent + fixtures + the listing. Returns the listing id. */
  async function seedListing(opts: {
    withKnowledge?: boolean;
    kb?: { shareable: boolean };
    capability?: { enabled: boolean; provider: string; model: string };
    docs?: unknown[];
  } = {}) {
    const withKnowledge = opts.withKnowledge ?? false;
    const agent = await createAgent(
      {
        name: "Source Agent",
        description: "The author's agent",
        endpoint: "http://agentos.test/agui/comp-src-1",
        authMode: "jwt",
        origin: "builder",
        authorUserId: "author-1",
        remoteAgentId: "comp-src-1",
        requirements: {
          model: {
            provider: "openai",
            id: "gpt-4o-mini",
            platformTier: true,
            requiresKey: true,
            depKey: "openai_api_key",
            name: "OpenAIChat",
          },
          tools: [],
          connectors: [],
          ...(withKnowledge ? { knowledge: CONTRACT } : {}),
        },
      },
      AUTHOR_ORG,
    );
    builderMocks.getComponent.mockResolvedValue({
      component_id: "comp-src-1",
      component_type: "agent",
      name: "Source Agent",
      description: "The author's agent",
      current_version: 3,
      deleted_at: null,
    });
    let ref: string | undefined;
    let sharedKnowledgeBaseId: string | undefined;
    if (opts.kb) {
      const kb = await createKnowledgeBase(
        { name: "Company Policies", createdBy: "author-1", shareableOnPublish: opts.kb.shareable },
        AUTHOR_ORG,
      );
      ref = kb.storageKey;
      if (opts.kb.shareable) sharedKnowledgeBaseId = kb.id;
    }
    builderMocks.getCurrentConfig.mockResolvedValue({
      id: "comp-src-1",
      name: "Source Agent",
      model: { id: "gpt-4o-mini", name: "OpenAIChat" },
      instructions: ["Be helpful."],
      ...(ref ? { knowledge: { name: ref } } : {}),
    });
    builderMocks.fetchKnowledgeConfig.mockResolvedValue(
      opts.capability ?? { enabled: true, ...CONTRACT },
    );
    builderMocks.fetchKnowledgeList.mockResolvedValue(opts.docs ?? []);
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: agent.id,
      authorUserId: "author-1",
      authorOrgId: AUTHOR_ORG,
      card: { name: "Weather Pro", tagline: "Live forecasts", description: "Forecasts by city", sharedKnowledgeBaseId },
    });
    return listing.id;
  }

  it("is member-readable: card copy + the copied-knowledge preview with the doc count", async () => {
    mockGetCurrentUser.mockImplementation(async () => memberUser());
    const listingId = await seedListing({
      withKnowledge: true,
      kb: { shareable: true },
      docs: [{ id: "d1" }, { id: "d2" }],
    });

    const res = await GET(new Request("http://localhost/api/catalog/x"), ctx(listingId));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.name).toBe("Weather Pro");
    expect(data.slug).toBe("weather-pro");
    expect(data.description).toBe("Forecasts by city");
    expect(data.origin).toBe("builder");
    expect(data.sharedKnowledgeBaseId).toBeUndefined();
    expect(data.knowledge).toEqual({
      state: "copied",
      name: "Company Policies",
      docCount: 2,
      requiresEmbeddingKey: true,
      provider: "openai",
      model: "text-embedding-3-small",
    });
    // No admin-only fields leak onto the installer card.
    expect("jwtSecret" in data).toBe(false);
    expect("installCount" in data).toBe(false);
  });

  it("previews the none state without touching the capability signal (no ref in config)", async () => {
    mockGetCurrentUser.mockImplementation(async () => memberUser());
    const listingId = await seedListing({ withKnowledge: false });

    const res = await GET(new Request("http://localhost/api/catalog/x"), ctx(listingId));
    expect(res.status).toBe(200);
    expect((await res.json()).knowledge).toEqual({ state: "none" });
    expect(builderMocks.fetchKnowledgeConfig).not.toHaveBeenCalled();
  });

  it("returns 404 to members for an INACTIVE listing (unpublished = not publicly visible)", async () => {
    mockGetCurrentUser.mockImplementation(async () => memberUser());
    const listingId = await seedListing({ withKnowledge: false });
    await query(`UPDATE agent_templates SET is_active = FALSE WHERE id = $1`, [listingId]);

    const res = await GET(new Request("http://localhost/api/catalog/x"), ctx(listingId));
    expect(res.status).toBe(404);
  });

  it("maps a source-gone listing to 400 — active card, nothing behind it", async () => {
    mockGetCurrentUser.mockImplementation(async () => memberUser());
    const listingId = await seedListing({ withKnowledge: false });
    await query(`DELETE FROM agents WHERE remote_agent_id = 'comp-src-1'`);

    const res = await GET(new Request("http://localhost/api/catalog/x"), ctx(listingId));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("no longer available");
  });

  it("maps AgentosError from the service read through agentosErrorResponse", async () => {
    mockGetCurrentUser.mockImplementation(async () => memberUser());
    const listingId = await seedListing({ withKnowledge: true });
    builderMocks.getCurrentConfig.mockRejectedValue(
      new AgentosError(503, "The agent builder is temporarily unavailable."),
    );

    const res = await GET(new Request("http://localhost/api/catalog/x"), ctx(listingId));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toContain("temporarily unavailable");
  });

  it("still 403s a member on a PLATFORM template (the admin-only branch is unchanged)", async () => {
    mockGetCurrentUser.mockImplementation(async () => memberUser());
    const tpl = await createTemplate(validInput);
    const res = await GET(new Request("http://localhost/api/catalog/x"), ctx(tpl.id));
    expect(res.status).toBe(403);
  });

  it("carries the takedown bit + source agent id for an authority (#415)", async () => {
    // The AUTHOR views the card: canUnpublish's ownership branch passes,
    // so the response carries canTakedown with the AGENT id the takedown
    // route is addressed by (present exactly when the viewer can act).
    const listingId = await seedListing({ withKnowledge: false });
    const sourceRow = await query<{ source_agent_id: string }>(
      `SELECT source_agent_id FROM agent_templates WHERE id = $1`,
      [listingId],
    );
    mockGetCurrentUser.mockImplementation(async () => ({
      id: "author-1",
      role: "user",
      orgId: AUTHOR_TEST_ORG,
      name: "Author",
      email: null,
    }));

    const res = await GET(new Request("http://localhost/api/catalog/x"), ctx(listingId));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.canTakedown).toBe(true);
    expect(data.sourceAgentId).toBe(sourceRow.rows[0].source_agent_id);
  });

  it("an admin of the listing's author org gets the bit (governance branch)", async () => {
    const listingId = await seedListing({ withKnowledge: false });
    await query(
      `INSERT INTO member (id, "organizationId", "userId", role) VALUES ('m2', $1, 'org-admin-9', 'admin')`,
      [AUTHOR_TEST_ORG],
    );
    mockGetCurrentUser.mockImplementation(async () => ({
      id: "org-admin-9",
      role: "user",
      orgId: AUTHOR_TEST_ORG,
      name: "Org Admin",
      email: null,
    }));

    const res = await GET(new Request("http://localhost/api/catalog/x"), ctx(listingId));
    expect(res.status).toBe(200);
    expect((await res.json()).canTakedown).toBe(true);
  });

  it("a plain member gets NEITHER the bit nor the source agent id", async () => {
    // member-1 is seeded as a plain member of the author org — the
    // governance branch reads admin/owner only, so no authority: the
    // fields are absent entirely (the card renders neither control).
    const listingId = await seedListing({ withKnowledge: false });
    mockGetCurrentUser.mockImplementation(async () => memberUser());

    const res = await GET(new Request("http://localhost/api/catalog/x"), ctx(listingId));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect("canTakedown" in data).toBe(false);
    expect("sourceAgentId" in data).toBe(false);
  });
});

// The builder service mocks above are shared with the PATCH/DELETE suites'
// passthrough wrapper; arm nothing here — unused mocks stay inert.
void builderMocks;
