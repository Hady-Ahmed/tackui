import { addApprovedMcpServer } from "@/lib/connectors/approved-mcp";
import { upsertConnector } from "@/lib/connectors/connector-store";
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

// Rate limiter always allows (individual tests force the 429).
vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));

// Mock every AgentOS round trip the publish gate makes; the pure helpers
// (schemas, resolveBuilderModel) and the error classes stay real.
// createAgentosComponent is here for the sealed-install fixture's real
// installBuilderTemplate run (#457 describe).
const mockGetComponent = vi.fn();
const mockGetCurrentConfig = vi.fn();
const mockFetchModels = vi.fn();
const mockCreateComponent = vi.fn();
vi.mock("@/lib/agents/builder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agents/builder")>();
  return {
    ...actual,
    getAgentosComponent: (...a: unknown[]) => mockGetComponent(...a),
    getAgentosCurrentConfig: (...a: unknown[]) => mockGetCurrentConfig(...a),
    fetchAgentosModels: (...a: unknown[]) => mockFetchModels(...a),
    createAgentosComponent: (...a: unknown[]) => mockCreateComponent(...a),
  };
});

// Partial template-store mock: every export stays real except
// getBuilderTemplateBySourceAgentId, which routes through the
// controllable mock (delegating to the real read by default — only the
// GET 500 test forces the rejection once).
const templateStore = vi.hoisted(() => ({
  realGetBuilderTemplateBySourceAgentId: null as unknown as (sourceAgentId: string) => Promise<AgentTemplate | null>,
  getBySourceAgentId: vi.fn(),
}));
vi.mock("@/lib/catalog/template-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/catalog/template-store")>();
  templateStore.realGetBuilderTemplateBySourceAgentId = actual.getBuilderTemplateBySourceAgentId;
  return {
    ...actual,
    getBuilderTemplateBySourceAgentId: (sourceAgentId: string) =>
      templateStore.getBySourceAgentId(sourceAgentId),
  };
});

import { POST, PATCH, DELETE, GET } from "./route";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { AgentosError } from "@/lib/agents/builder";
import {
  createAgent,
  listAgents,
  deleteAgent,
  getAgent,
} from "@/lib/agents/agent-store";
import {
  getBuilderTemplateBySourceAgentId,
  isListingForOrg,
  publishBuilderTemplate,
  installBuilderTemplate,
} from "@/lib/catalog/template-store";
import { getSyntheticAdmin } from "@/lib/auth/context";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import type { AgentEntry } from "@/lib/agents/agents.config";
import type { AgentTemplate } from "@/lib/catalog/catalog.config";
import { createKnowledgeBase } from "@/lib/agents/kb-store";

const MODELS = [
  { provider: "openai", id: "gpt-4o-mini", platform_tier: true, requires_key: true, dep_key: "openai_api_key", name: "OpenAIChat" },
];

const OTHER_ORG = "other-org-id";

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

function card(overrides: Record<string, unknown> = {}) {
  return { name: "Weather Pro", tagline: "Live forecasts", description: "Forecasts by city", ...overrides };
}

describe("MCP publishing eligibility", () => {
  it("shows the blocked server before publishing and rejects a direct publish until it’s approved", async () => {
    const connector = await upsertConnector({
      orgId: testOrg, name: "internal-docs", url: "https://internal-docs.test/mcp",
    });
    const source = await createFixture({
      requirements: { ...agent.requirements!, connectors: [{ id: connector.id, name: connector.name }] },
    });
    mockGetCurrentConfig.mockResolvedValue({ instructions: ["Ready"], connectors: [connector.id] });
    const state = await GET(new Request("http://localhost"), { params: Promise.resolve({ id: source.id }) });
    expect(await state.json()).toEqual({ listing: null, blockedMcpServers: ["internal-docs"] });
    const blocked = await publish(source.id, card());
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ code: "CATALOG_MCP_NOT_APPROVED" });
    expect(await getBuilderTemplateBySourceAgentId(source.id)).toBeNull();

    await addApprovedMcpServer({ url: connector.url, name: "Company docs", instructions: "", authMode: "bearer" });
    const approved = await GET(new Request("http://localhost"), { params: Promise.resolve({ id: source.id }) });
    expect(await approved.json()).toEqual({ listing: null, catalogTokenServers: ["Company docs"] });
    expect((await publish(source.id, card())).status).toBe(201);
  });
});

describe("Listing document consent", () => {
  it("publishes a lock without sharing and preserves it across card-only edits", async () => {
    const published = await publish(agent.id, card({ knowledgeLocked: true }));
    expect(published.status).toBe(201);
    expect(await published.json()).toMatchObject({ knowledgeLocked: true });
    const edited = await patch(agent.id, card({ name: "Renamed listing" }));
    expect(edited.status).toBe(200);
    expect(await edited.json()).toMatchObject({ knowledgeLocked: true });
    expect((await patch(agent.id, card({ knowledgeLocked: false }))).status).toBe(200);
    expect((await getBuilderTemplateBySourceAgentId(agent.id))?.knowledgeLocked).toBeUndefined();
  });

  it("persists consent for an attached base the publisher owns and can revoke it", async () => {
    const kb = await createKnowledgeBase({ name: "Publication material", createdBy: authorId }, testOrg);
    mockGetCurrentConfig.mockResolvedValue({ instructions: ["Ready"], knowledge: { name: kb.storageKey } });
    const published = await publish(agent.id, card({ sharedKnowledgeBaseId: kb.id }));
    expect(published.status).toBe(201);
    expect(await published.json()).toMatchObject({ sharedKnowledgeBaseId: kb.id });
    expect((await getBuilderTemplateBySourceAgentId(agent.id))?.sharedKnowledgeBaseId).toBe(kb.id);

    const saved = await patch(agent.id, card({ sharedKnowledgeBaseId: null }));
    expect(saved.status).toBe(200);
    expect((await getBuilderTemplateBySourceAgentId(agent.id))?.sharedKnowledgeBaseId).toBeUndefined();
  });

  it("refuses to share another member’s base or a base that is no longer attached", async () => {
    const owned = await createKnowledgeBase({ name: "Owned base", createdBy: authorId }, testOrg);
    const other = await createKnowledgeBase({ name: "Another member’s base", createdBy: "other-member" }, testOrg);
    mockGetCurrentConfig.mockResolvedValue({ instructions: ["Ready"], knowledge: { name: other.storageKey } });
    expect((await publish(agent.id, card({ sharedKnowledgeBaseId: other.id }))).status).toBe(409);
    expect((await publish(agent.id, card({ sharedKnowledgeBaseId: owned.id }))).status).toBe(409);
    expect(await getBuilderTemplateBySourceAgentId(agent.id)).toBeNull();
    expect((await publish(agent.id, card())).status).toBe(201);
    expect((await patch(agent.id, card({ sharedKnowledgeBaseId: other.id }))).status).toBe(409);
    expect((await getBuilderTemplateBySourceAgentId(agent.id))?.sharedKnowledgeBaseId).toBeUndefined();
  });
});

async function publish(agentId: string, body: unknown) {
  return POST(
    new Request(`http://localhost/api/agents/builder/${agentId}/publish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: agentId }) },
  );
}

async function unpublish(agentId: string) {
  return DELETE(
    new Request(`http://localhost/api/agents/builder/${agentId}/publish`, {
      method: "DELETE",
    }),
    { params: Promise.resolve({ id: agentId }) },
  );
}

async function patch(agentId: string, body: unknown) {
  return PATCH(
    new Request(`http://localhost/api/agents/builder/${agentId}/publish`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: agentId }) },
  );
}

async function publishState(agentId: string) {
  return GET(
    new Request(`http://localhost/api/agents/builder/${agentId}/publish`),
    { params: Promise.resolve({ id: agentId }) },
  );
}

async function wipeTemplates() {
  await query(`DELETE FROM agent_templates`);
  // The moderation tail's rows (#415) — the takedown test files reports.
  await query(`DELETE FROM catalog_reports`);
}

beforeEach(async () => {
  vi.clearAllMocks();
  // The template-store state read defaults to the real implementation;
  // only the GET 500 test overrides it (once).
  templateStore.getBySourceAgentId.mockImplementation(
    (sourceAgentId: string) =>
      templateStore.realGetBuilderTemplateBySourceAgentId(sourceAgentId),
  );
  await runMigrations();
  const synthetic = await getSyntheticAdmin();
  testOrg = synthetic.orgId;
  authorId = synthetic.id;
  mockGetCurrentUser.mockImplementation(async () => synthetic);
  mockGetComponent.mockResolvedValue(componentFixture());
  mockGetCurrentConfig.mockResolvedValue({ instructions: ["base prompt"] });
  mockFetchModels.mockResolvedValue(MODELS);
  mockCreateComponent.mockResolvedValue(componentFixture(1));
  for (const a of await listAgents(testOrg, { bypassOrgScope: true })) {
    await deleteAgent(a.id, testOrg, { bypassOrgScope: true });
  }
  await wipeTemplates();
  // The member table is a Better Auth runtime table — the unpublish
  // governance branch queries it, so the fixture mirrors a real deployment
  // (same ensure-pattern as the kb route tests; pg-mem's AST audit rejects
  // CREATE TABLE IF NOT EXISTS, hence the information_schema probe).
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
    `INSERT INTO member (id, "organizationId", "userId", role) VALUES
      ('m1', $1, 'source-org-admin', 'admin'),
      ('m2', $1, 'source-org-member', 'member'),
      ('m3', $2, 'unrelated-org-admin', 'admin')`,
    [testOrg, OTHER_ORG],
  );
  agent = await createFixture();
});

afterEach(async () => {
  for (const a of await listAgents(testOrg, { bypassOrgScope: true })) {
    await deleteAgent(a.id, testOrg, { bypassOrgScope: true });
  }
  await wipeTemplates();
  await query(`DELETE FROM member`);
});

describe("POST /api/agents/builder/[id]/publish", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetCurrentUser.mockResolvedValue(null);
    const res = await publish(agent.id, card());
    expect(res.status).toBe(401);
  });

  it("returns 429 when the agentMutate rate limit refuses", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      new Response("Rate limited", { status: 429 }) as never,
    );
    const res = await publish(agent.id, card());
    expect(res.status).toBe(429);
    expect(mockGetComponent).not.toHaveBeenCalled();
  });

  it("returns 404 for an unknown agent", async () => {
    const res = await publish("nope", card());
    expect(res.status).toBe(404);
  });

  it("returns 404 for a non-builder agent (not addressable here at all)", async () => {
    const manual = await createFixture({
      name: "Manual",
      origin: "manual",
      remoteAgentId: undefined,
      endpoint: "http://backend.example.com",
      jwtSecret: undefined,
      authMode: "none",
      requirements: undefined,
    });
    const res = await publish(manual.id, card());
    expect(res.status).toBe(404);
    expect(mockGetComponent).not.toHaveBeenCalled();
  });

  it("returns 403 for a non-author member — the author-only gate, no admin override", async () => {
    const notMine = await createFixture({ authorUserId: "someone-else" });
    const res = await publish(notMine.id, card());
    expect(res.status).toBe(403);
  });

  it("returns 403 for a platform admin — publication stays with the author", async () => {
    // The synthetic user IS role "admin" and same-org, so the agent
    // resolves — proving the author gate outranks the platform role.
    const notMine = await createFixture({ authorUserId: "someone-else" });
    const res = await publish(notMine.id, card());
    expect(res.status).toBe(403);
  });

  it("returns 400 for an invalid card body (zod shapes)", async () => {
    const res = await publish(agent.id, card({ tagline: "line one\nline two" }));
    expect(res.status).toBe(400);
  });

  it("publishes: 201, builder-origin listing, server-stamped provenance, card copy", async () => {
    const res = await publish(agent.id, card({ icon: "🌦️" }));
    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.origin).toBe("builder");
    expect(data.slug).toBe("weather-pro");
    expect(data.name).toBe("Weather Pro");
    expect(data.tagline).toBe("Live forecasts");
    expect(data.icon).toBe("🌦️");
    expect(data.isActive).toBe(true);
    // No platform-model fields on the wire.
    expect("endpoint" in data).toBe(false);
    expect("authMode" in data).toBe(false);
    expect("authorUserId" in data).toBe(false);

    // The row carries the server-stamped attribution the public shape strips.
    const listing = await getBuilderTemplateBySourceAgentId(agent.id);
    expect(listing?.authorUserId).toBe(authorId);
    expect(listing?.authorOrgId).toBe(testOrg);
    expect(listing?.sourceAgentId).toBe(agent.id);
    expect(listing?.endpoint).toBe("");
    expect(listing?.authMode).toBe("none");
  });

  it("answers 409 naming the existing listing when the agent is already published", async () => {
    await publish(agent.id, card());
    const res = await publish(agent.id, card({ name: "Different Name" }));
    expect(res.status).toBe(409);
    const data = await res.json();
    expect(data.error).toContain("weather-pro");
    expect(data.error).toContain("already published");
    // The 409's pointer is the Edit listing affordance (#431) — card copy
    // needs no unpublish — not the stale "unpublish it first" instruction.
    expect(data.error).toContain("Edit listing");
    expect(data.error).not.toContain("Unpublish it first");
    expect(data.listing.slug).toBe("weather-pro");
    // No second row, and the original card copy is untouched.
    const rows = await query<{ count: number }>(
      `SELECT count(*)::int AS count FROM agent_templates WHERE source_agent_id = $1`,
      [agent.id],
    );
    expect(rows.rows[0].count).toBe(1);
    const listing = await getBuilderTemplateBySourceAgentId(agent.id);
    expect(listing?.name).toBe("Weather Pro");
  });

  it("re-publishes after an unpublish: 200, reactivated, card copy applied, slug stable", async () => {
    const first = await publish(agent.id, card());
    const firstData = await first.json();
    await unpublish(agent.id);
    const res = await publish(agent.id, card({
      name: "Weather Pro Renamed",
      tagline: "New tagline",
      description: "New description",
      icon: "🌤️",
    }));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.isActive).toBe(true);
    expect(data.name).toBe("Weather Pro Renamed");
    expect(data.slug).toBe("weather-pro");
    expect(data.id).toBe(firstData.id);
    // The stored row is reactivated (the AGENT_UNPUBLISHED gate clears).
    const listing = await getBuilderTemplateBySourceAgentId(agent.id);
    expect(listing?.isActive).toBe(true);
  });

  it("answers 409 when the config has no instructions (same bar as create)", async () => {
    mockGetCurrentConfig.mockResolvedValue({ instructions: [] });
    const res = await publish(agent.id, card());
    expect(res.status).toBe(409);
    const data = await res.json();
    expect(data.error).toContain("instructions");
  });

  it("answers 409 when the agent's model has left the platform catalog", async () => {
    mockFetchModels.mockResolvedValue([
      { provider: "openai", id: "gpt-5", platform_tier: true, requires_key: true, dep_key: "openai_api_key", name: "OpenAIChat" },
    ]);
    const res = await publish(agent.id, card());
    expect(res.status).toBe(409);
    const data = await res.json();
    expect(data.error).toContain("model");
  });

  it("answers 409 for a snapshot-less row (incomplete saved configuration)", async () => {
    const snapshotless = await createFixture({
      name: "Snapshotless",
      remoteAgentId: "comp-2",
      requirements: undefined,
    });
    const res = await publish(snapshotless.id, card());
    expect(res.status).toBe(409);
    const data = await res.json();
    expect(data.error).toContain("incomplete");
  });

  it("maps a platform failure to the AgentOS error response (503)", async () => {
    mockGetComponent.mockRejectedValue(
      new AgentosError(503, "The agent builder is not enabled on this deployment."),
    );
    const res = await publish(agent.id, card());
    expect(res.status).toBe(503);
  });
});

describe("sealed installed copies (#457) — publish refuses the laundering channel", () => {
  // The bypass attempt, per the security-critical test convention: the
  // caller is the authenticated INSTALLER on their OWN row — installs
  // stamp author_user_id = the installer, so the author gate passes them
  // by construction. Before the seal, such a POST minted a LIVE listing
  // carrying the original author's recipe under the installer's name —
  // outside the author's governance (their unpublish can't reach it, the
  // plan gates don't ride along, the sync lineage re-roots). Only the
  // sourceTemplateId seal stands in the way.
  const AUTHOR = "template-author-457";
  const AUTHOR_ORG = "template-author-org-457";
  let installed: AgentEntry;

  /** An installed copy (#412) built by the REAL publish + install flow
   *  against the mocked platform: lands in testOrg with the session user
   *  (the synthetic admin) stamped as its author — exactly the row a
   *  laundering API caller would address. The source config is
   *  knowledge-less, so the install takes the "none" KB flavor (no
   *  corpus/KB work). */
  async function createInstalledFixture(): Promise<AgentEntry> {
    const source = await createAgent(
      {
        name: "Source Agent",
        description: "The author's agent",
        endpoint: "http://agentos.test/agui/comp-src-457",
        authMode: "jwt",
        origin: "builder",
        authorUserId: AUTHOR,
        remoteAgentId: "comp-src-457",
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
    installed = await createInstalledFixture();
    // The FIXTURE's own platform calls (the install's source reads and
    // component create) must not count against these assertions — each
    // test measures the ROUTE's calls only.
    mockGetComponent.mockClear();
    mockGetCurrentConfig.mockClear();
    mockFetchModels.mockClear();
    mockCreateComponent.mockClear();
  });

  afterEach(async () => {
    // The file-level afterEach only wipes testOrg (via the store) — the
    // source lives in AUTHOR_ORG and is store-created.
    for (const a of await listAgents(AUTHOR_ORG, { bypassOrgScope: true })) {
      await deleteAgent(a.id, AUTHOR_ORG, { bypassOrgScope: true });
    }
  });

  it("POST by the installer on their installed copy is refused — no listing is minted, the AgentOS reads never run", async () => {
    const res = await publish(installed.id, card());
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("AGENT_BUILDER_MANAGED");
    // The refusal precedes the publish gate entirely: no component read,
    // no config read, no model-catalog fetch.
    expect(mockGetComponent).not.toHaveBeenCalled();
    expect(mockGetCurrentConfig).not.toHaveBeenCalled();
    expect(mockFetchModels).not.toHaveBeenCalled();
    // The listing store is untouched — no row exists for the copy: the
    // sealed recipe was never minted into a listing (the route uses the
    // real store, so the count query is the honest assert).
    const rows = await query<{ count: number }>(
      `SELECT count(*)::int AS count FROM agent_templates WHERE source_agent_id = $1`,
      [installed.id],
    );
    expect(rows.rows[0].count).toBe(0);
    // And the copy itself is exactly the install left it.
    const stored = await getAgent(installed.id, testOrg);
    expect(stored?.sourceTemplateId).toBeTruthy();
  });

  it("the seal precedes body parsing — an invalid-JSON body on an installed row still gets the seal, not a parse error", async () => {
    const res = await publish(installed.id, "not json{");
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("AGENT_BUILDER_MANAGED");
    expect(body.error).not.toBe("Invalid JSON body");
    expect(mockGetComponent).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/agents/builder/[id]/publish (author-editable listing copy, #431)", () => {
  const editCard = (overrides: Record<string, unknown> = {}) => ({
    name: "Weather Pro Edited",
    tagline: "Edited tagline",
    description: "Edited description",
    ...overrides,
  });

  // Publishes a listing for an agent owned by someone else, stamped to
  // the synthetic org so the author gate — not a missing listing — is
  // what the 403 exercises.
  async function publishBuilderListingFor(target: AgentEntry) {
    const { publishBuilderTemplate } = await import("@/lib/catalog/template-store");
    const synthetic = await getSyntheticAdmin();
    await publishBuilderTemplate({
      sourceAgentId: target.id,
      authorUserId: target.authorUserId ?? "someone-else",
      authorOrgId: synthetic.orgId,
      card: { name: "Fixture Listing", tagline: "t", description: "d" },
    });
  }

  it("returns 401 when unauthenticated", async () => {
    mockGetCurrentUser.mockResolvedValue(null);
    const res = await patch(agent.id, editCard());
    expect(res.status).toBe(401);
  });

  it("returns 429 when the agentMutate rate limit refuses", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      new Response("Rate limited", { status: 429 }) as never,
    );
    const res = await patch(agent.id, editCard());
    expect(res.status).toBe(429);
  });

  it("returns 404 for an unknown agent", async () => {
    const res = await patch("nope", editCard());
    expect(res.status).toBe(404);
  });

  it("returns 404 for a non-builder agent (not addressable here at all)", async () => {
    const manual = await createFixture({
      name: "Manual",
      origin: "manual",
      remoteAgentId: undefined,
      endpoint: "http://backend.example.com",
      jwtSecret: undefined,
      authMode: "none",
      requirements: undefined,
    });
    const res = await patch(manual.id, editCard());
    expect(res.status).toBe(404);
  });

  it("returns 403 for a non-author member — and never touches the foreign listing (the bypass attempt)", async () => {
    const notMine = await createFixture({ authorUserId: "someone-else" });
    await publishBuilderListingFor(notMine);
    const res = await patch(notMine.id, editCard());
    expect(res.status).toBe(403);
    // The author-only gate runs BEFORE any listing write — the foreign
    // listing's copy is untouched.
    const listing = await getBuilderTemplateBySourceAgentId(notMine.id);
    expect(listing?.name).toBe("Fixture Listing");
    expect(listing?.tagline).toBe("t");
  });

  it("returns 403 for a platform admin — the author gate outranks the role (no admin override)", async () => {
    // The synthetic user IS role "admin" and same-org, so the agent
    // resolves — proving the author gate outranks the platform role.
    const notMine = await createFixture({ authorUserId: "someone-else" });
    await publishBuilderListingFor(notMine);
    const res = await patch(notMine.id, editCard());
    expect(res.status).toBe(403);
    expect((await getBuilderTemplateBySourceAgentId(notMine.id))?.name).toBe("Fixture Listing");
  });

  it("returns 400 for an invalid JSON body", async () => {
    await publish(agent.id, card());
    const res = await patch(agent.id, "{not json");
    expect(res.status).toBe(400);
  });

  it("returns 400 for a zod-invalid card body (multi-line tagline)", async () => {
    await publish(agent.id, card());
    const res = await patch(agent.id, editCard({ tagline: "line one\nline two" }));
    expect(res.status).toBe(400);
    // The stored copy is untouched by the rejected body.
    expect((await getBuilderTemplateBySourceAgentId(agent.id))?.tagline).toBe("Live forecasts");
  });

  it("answers 404 with the DELETE wording when no listing exists (no existence oracle)", async () => {
    const denied = await patch(agent.id, editCard());
    expect(denied.status).toBe(404);
    const missingDelete = await unpublish("never-published-agent");
    expect((await denied.json()).error).toBe((await missingDelete.json()).error);
  });

  it("edits the live listing in place: copy applied, slug + is_active + attribution untouched", async () => {
    const first = await publish(agent.id, card({ icon: "🌦️" }));
    const before = await first.json();

    const res = await patch(agent.id, editCard({ icon: "🌦️" }));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.name).toBe("Weather Pro Edited");
    expect(data.tagline).toBe("Edited tagline");
    expect(data.description).toBe("Edited description");
    expect(data.icon).toBe("🌦️");
    // Immutable anchors: the same row, the same public slug, still live.
    expect(data.id).toBe(before.id);
    expect(data.slug).toBe("weather-pro");
    expect(data.isActive).toBe(true);
    // updated_at bumps.
    expect(Date.parse(data.updatedAt)).toBeGreaterThanOrEqual(Date.parse(before.updatedAt));

    // The stored row agrees.
    const listing = await getBuilderTemplateBySourceAgentId(agent.id);
    expect(listing?.name).toBe("Weather Pro Edited");
    expect(listing?.slug).toBe("weather-pro");
    expect(listing?.isActive).toBe(true);
    expect(listing?.authorUserId).toBe(authorId);
    expect(listing?.authorOrgId).toBe(testOrg);
  });

  it("an absent icon clears a stored icon (wholesale replace — the re-publish semantics)", async () => {
    await publish(agent.id, card({ icon: "🌦️" }));
    const res = await patch(agent.id, editCard({ icon: undefined }));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect("icon" in data).toBe(false);
    expect((await getBuilderTemplateBySourceAgentId(agent.id))?.icon).toBeUndefined();
  });

  it("PATCH never mutates the source agent row — card name is LISTING metadata, not config", async () => {
    await publish(agent.id, card());
    const before = await getAgent(agent.id, testOrg, { bypassOrgScope: true });
    const res = await patch(agent.id, editCard());
    expect(res.status).toBe(200);
    // The agent keeps its own name/description — the edit wrote the
    // listing row only (card copy vs config, the pinned distinction).
    const entry = await getAgent(agent.id, testOrg, { bypassOrgScope: true });
    expect(entry?.name).toBe("Fixture");
    expect(entry?.description).toBe("A fixture agent");
    // And the whole mapped row is identical to before the PATCH — no
    // agent column changed, not just the name/description.
    expect(entry).toEqual(before);
  });
});

describe("GET /api/agents/builder/[id]/publish (the publish-state read, #414; author-or-org-manager per #502)", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetCurrentUser.mockResolvedValue(null);
    const res = await publishState(agent.id);
    expect(res.status).toBe(401);
  });

  it("returns 429 when the agentRead rate limit refuses", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      new Response("Rate limited", { status: 429 }) as never,
    );
    const res = await publishState(agent.id);
    expect(res.status).toBe(429);
  });

  it("returns 404 for an unknown agent", async () => {
    const res = await publishState("nope");
    expect(res.status).toBe(404);
  });

  it("returns 404 for a non-builder agent (not addressable here at all)", async () => {
    const manual = await createFixture({
      name: "Manual",
      origin: "manual",
      remoteAgentId: undefined,
      endpoint: "http://backend.example.com",
      jwtSecret: undefined,
      authMode: "none",
      requirements: undefined,
    });
    const res = await publishState(manual.id);
    expect(res.status).toBe(404);
  });

  it("returns 403 for a plain member of the org — the #502 widening stops at managers (the bypass attempt)", async () => {
    // A member-role caller (member table says "member") must not learn
    // the listing state of a peer's agent: the read widened to the
    // delete-capable set only, and a member can't delete the row.
    const notMine = await createFixture({ authorUserId: "someone-else" });
    await publishBuilderListingForGet(notMine);
    mockGetCurrentUser.mockImplementation(async () => ({
      id: "source-org-member",
      role: "user",
      name: "Member",
      email: null,
      orgId: testOrg,
    }));
    const res = await publishState(notMine.id);
    expect(res.status).toBe(403);
    const data = await res.json();
    expect("listing" in data).toBe(false);
  });

  it("answers a member agent's LIVE listing for an org admin of the agent's org — the widened gate (#502)", async () => {
    // The delete-disclosure case: the org admin can already DELETE this
    // row (canManageAgents — the standard DELETE route's gate), so the
    // read answers for them; the live answer is exactly the datum the
    // confirm's installer blast-radius line rides.
    const notMine = await createFixture({ authorUserId: "someone-else" });
    await publishBuilderListingForGet(notMine);
    mockGetCurrentUser.mockImplementation(async () => ({
      id: "source-org-admin",
      role: "user",
      name: "Org Admin",
      email: null,
      orgId: testOrg,
    }));
    const res = await publishState(notMine.id);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.listing).not.toBeNull();
    expect(data.listing.isActive).toBe(true);
    expect(data.listing.name).toBe("Fixture Listing");
  });

  it("answers {listing: null} for an org admin when the member's agent was never published — no invented blast radius", async () => {
    const notMine = await createFixture({ authorUserId: "someone-else" });
    mockGetCurrentUser.mockImplementation(async () => ({
      id: "source-org-admin",
      role: "user",
      name: "Org Admin",
      email: null,
      orgId: testOrg,
    }));
    const res = await publishState(notMine.id);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.listing).toBeNull();
  });

  it("answers a member agent's state for the platform admin — the same canManageAgents the DELETE route admits", async () => {
    // The synthetic user IS role "admin" (canManageAgents short-circuits
    // true) — the read mirrors the delete gate, so the platform admin
    // sees what their delete would do. Publication (POST/PATCH) stays
    // author-only; this is the state read only.
    const notMine = await createFixture({ authorUserId: "someone-else" });
    await publishBuilderListingForGet(notMine);
    const res = await publishState(notMine.id);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.listing.isActive).toBe(true);
  });

  it("still denies an admin of an UNRELATED org (no existence oracle — the foreign agent never resolves)", async () => {
    const notMine = await createFixture({ authorUserId: "someone-else" });
    await publishBuilderListingForGet(notMine);
    mockGetCurrentUser.mockImplementation(async () => ({
      id: "unrelated-org-admin",
      role: "user",
      name: "Other Org Admin",
      email: null,
      orgId: OTHER_ORG,
    }));
    const res = await publishState(notMine.id);
    expect(res.status).toBe(404);
    const data = await res.json();
    expect("listing" in data).toBe(false);
    // The listing row is untouched by the denied read.
    expect((await getBuilderTemplateBySourceAgentId(notMine.id))?.isActive).toBe(true);
  });

  it("answers {listing: null} for a never-published agent", async () => {
    const res = await publishState(agent.id);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.listing).toBeNull();
  });

  it("answers the live listing (public shape, isActive true) once published", async () => {
    await publish(agent.id, card({ icon: "🌦️" }));
    const res = await publishState(agent.id);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.listing).not.toBeNull();
    expect(data.listing.slug).toBe("weather-pro");
    expect(data.listing.name).toBe("Weather Pro");
    expect(data.listing.isActive).toBe(true);
    expect(data.listing.origin).toBe("builder");
    // The public shape strips attribution ids and platform fields.
    expect("authorUserId" in data.listing).toBe(false);
    expect("endpoint" in data.listing).toBe(false);
  });

  it("answers the UNPUBLISHED listing (isActive false) after an unpublish — the re-publish prefill survives", async () => {
    await publish(agent.id, card());
    await unpublish(agent.id);
    const res = await publishState(agent.id);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.listing.isActive).toBe(false);
    expect(data.listing.name).toBe("Weather Pro");
  });

  it("answers the friendly 500 when the state read fails (the POST/DELETE catch shape)", async () => {
    templateStore.getBySourceAgentId.mockRejectedValueOnce(new Error("db down"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await publishState(agent.id);
      expect(res.status).toBe(500);
      const data = await res.json();
      expect(data.error).toBe("Couldn't load the publish state — please try again.");
    } finally {
      errSpy.mockRestore();
    }
  });

  // Same helper as the DELETE suite's, re-declared to keep the two
  // describes independent.
  async function publishBuilderListingForGet(target: AgentEntry) {
    const { publishBuilderTemplate } = await import("@/lib/catalog/template-store");
    const synthetic = await getSyntheticAdmin();
    await publishBuilderTemplate({
      sourceAgentId: target.id,
      authorUserId: target.authorUserId ?? "someone-else",
      authorOrgId: synthetic.orgId,
      card: { name: "Fixture Listing", tagline: "t", description: "d" },
    });
  }
});

describe("DELETE /api/agents/builder/[id]/publish (three-authority unpublish)", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetCurrentUser.mockResolvedValue(null);
    const res = await unpublish(agent.id);
    expect(res.status).toBe(401);
  });

  it("returns 429 when the agentMutate rate limit refuses", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      new Response("Rate limited", { status: 429 }) as never,
    );
    const res = await unpublish(agent.id);
    expect(res.status).toBe(429);
  });

  it("returns 404 when the agent has no published listing", async () => {
    const res = await unpublish(agent.id);
    expect(res.status).toBe(404);
  });

  it("the author can unpublish — reversible, the machinery flips is_active", async () => {
    await publish(agent.id, card());
    const res = await unpublish(agent.id);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(data.listing.isActive).toBe(false);
    const listing = await getBuilderTemplateBySourceAgentId(agent.id);
    expect(listing?.isActive).toBe(false);
    // Idempotent: a second unpublish answers 200 with the unchanged state.
    const again = await unpublish(agent.id);
    expect(again.status).toBe(200);
  });

  it("an unpublish does NOT tombstone installed copies (#481) — the pause stays reversible", async () => {
    // The #481 negative at the route seam: only the AUTHOR-DELETE cascades
    // opt into the tombstone stamp. The unpublish route — and every
    // reversible authority behind it — leaves installed copies in the
    // recoverable Paused state (402 until re-publication), never Removed.
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: agent.id,
      authorUserId: authorId,
      authorOrgId: testOrg,
      card: { name: "Fixture Listing", tagline: "t", description: "d" },
    });
    const install = await installBuilderTemplate(listing, OTHER_ORG, "installer-user-481");
    const res = await unpublish(agent.id);
    expect(res.status).toBe(200);
    expect((await getBuilderTemplateBySourceAgentId(agent.id))?.isActive).toBe(false);
    // The copy is untouched — no tombstone.
    const copy = await getAgent(install.agent.id, OTHER_ORG);
    expect(copy).not.toBeNull();
    expect(copy!.templateRemovedAt).toBeUndefined();
  });

  it("the platform admin can unpublish someone else's listing (moderation branch)", async () => {
    // The synthetic user is role "admin" and NOT the author of this listing.
    const notMine = await createFixture({ authorUserId: "someone-else" });
    await publishBuilderListingFor(notMine);
    const res = await unpublish(notMine.id);
    expect(res.status).toBe(200);
    expect((await getBuilderTemplateBySourceAgentId(notMine.id))?.isActive).toBe(false);
  });

  it("an admin of the listing's source org can unpublish (governance branch)", async () => {
    const notMine = await createFixture({ authorUserId: "someone-else" });
    await publishBuilderListingFor(notMine);
    mockGetCurrentUser.mockImplementation(async () => ({
      id: "source-org-admin",
      role: "user",
      name: "Org Admin",
      email: null,
      orgId: testOrg,
    }));
    const res = await unpublish(notMine.id);
    expect(res.status).toBe(200);
    expect((await getBuilderTemplateBySourceAgentId(notMine.id))?.isActive).toBe(false);
  });

  it("a plain member of the source org cannot unpublish — governance is admin-level", async () => {
    const notMine = await createFixture({ authorUserId: "someone-else" });
    await publishBuilderListingFor(notMine);
    mockGetCurrentUser.mockImplementation(async () => ({
      id: "source-org-member",
      role: "user",
      name: "Member",
      email: null,
      orgId: testOrg,
    }));
    const res = await unpublish(notMine.id);
    expect(res.status).toBe(404);
    expect((await getBuilderTemplateBySourceAgentId(notMine.id))?.isActive).toBe(true);
  });

  it("an admin of an UNRELATED org cannot unpublish (404 — no existence oracle)", async () => {
    const notMine = await createFixture({ authorUserId: "someone-else" });
    await publishBuilderListingFor(notMine);
    mockGetCurrentUser.mockImplementation(async () => ({
      id: "unrelated-org-admin",
      role: "user",
      name: "Other Org Admin",
      email: null,
      orgId: OTHER_ORG,
    }));
    const res = await unpublish(notMine.id);
    expect(res.status).toBe(404);
    expect((await getBuilderTemplateBySourceAgentId(notMine.id))?.isActive).toBe(true);
  });

  it("failed authority and no-listing answer identically (no existence oracle)", async () => {
    const notMine = await createFixture({ authorUserId: "someone-else" });
    await publishBuilderListingFor(notMine);
    mockGetCurrentUser.mockImplementation(async () => ({
      id: "unrelated-org-admin",
      role: "user",
      name: "Other Org Admin",
      email: null,
      orgId: OTHER_ORG,
    }));
    const denied = await unpublish(notMine.id);
    const missing = await unpublish("never-published-agent");
    expect(denied.status).toBe(404);
    expect(missing.status).toBe(404);
    expect((await denied.json()).error).toBe((await missing.json()).error);
  });

  it("a takedown auto-resolves the listing's open reports — and the author can re-publish afterwards (#415)", async () => {
    const { createCatalogReport, getCatalogReport } = await import(
      "@/lib/catalog/report-store"
    );
    await publish(agent.id, card());
    const listing = await getBuilderTemplateBySourceAgentId(agent.id);
    const filed = await createCatalogReport({
      templateId: listing!.id,
      reporterUserId: "reporter-1",
      input: { reason: "spam", note: "junk listing" },
    });

    // The unpublish IS the takedown whatever authority performed it —
    // here the synthetic (admin/author) via DELETE. The open report
    // auto-resolves in the same transaction, stamped with the actor.
    const res = await unpublish(agent.id);
    expect(res.status).toBe(200);
    const stored = await getCatalogReport(filed.id);
    expect(stored?.status).toBe("taken_down");
    expect(stored?.resolvedBy).toBe(authorId);
    expect(stored?.resolvedAt).toBeTruthy();

    // Reversibility pinned end-to-end: the author re-publishes via POST
    // → 200, the listing is active again — and the closed report stays
    // closed (a fresh report is the re-flag mechanism).
    const republish = await publish(agent.id, card());
    expect(republish.status).toBe(200);
    expect((await republish.json()).isActive).toBe(true);
    expect((await getCatalogReport(filed.id))?.status).toBe("taken_down");
  });

  // Publishes a listing for an agent owned by someone else, stamped to the
  // synthetic org so the governance branches have a source org to resolve.
  async function publishBuilderListingFor(target: AgentEntry) {
    const { publishBuilderTemplate } = await import("@/lib/catalog/template-store");
    const synthetic = await getSyntheticAdmin();
    await publishBuilderTemplate({
      sourceAgentId: target.id,
      authorUserId: target.authorUserId ?? "someone-else",
      authorOrgId: synthetic.orgId,
      card: { name: "Fixture Listing", tagline: "t", description: "d" },
    });
  }
});

describe("cross-org agent-id collision (#439 — the listing org-match gate)", () => {
  // Agent ids are server-generated, so a cross-org collision is otherwise
  // impossible: the org-B twin row is inserted directly — same id, org B,
  // owned by the org-B caller so they pass the route's in-org author gate.
  // The composite PK (id, org_id) permits exactly this.
  const ORG_B_AUTHOR = "org-b-author";

  async function insertOrgBTwin(agentId: string) {
    await query(
      `INSERT INTO agents (id, name, description, endpoint, org_id, origin, author_user_id, remote_agent_id, auth_mode)
       VALUES ($1, 'Collision Twin', '', '', $2, 'builder', $3, 'comp-twin-1', 'none')`,
      [agentId, OTHER_ORG, ORG_B_AUTHOR],
    );
  }

  afterEach(async () => {
    // The file-level afterEach only wipes testOrg (via the store) — the
    // twin lives in OTHER_ORG and is raw-inserted.
    await query(`DELETE FROM agents WHERE org_id = $1`, [OTHER_ORG]);
  });

  it("isListingForOrg: the listing answers true for its own org, false for a colliding org", async () => {
    await publish(agent.id, card());
    const listing = await getBuilderTemplateBySourceAgentId(agent.id);
    expect(listing).not.toBeNull();
    expect(isListingForOrg(listing!, testOrg)).toBe(true);
    expect(isListingForOrg(listing!, OTHER_ORG)).toBe(false);
  });

  it("the org-B caller gets the honest no-existence postures; the org-A author's flow is unchanged", async () => {
    await publish(agent.id, card());
    await insertOrgBTwin(agent.id);
    // The org-scoped read (exactly what the route's gate runs) resolves
    // the twin in org B — the composite PK's second row.
    expect(
      (await getAgent(agent.id, OTHER_ORG))?.authorUserId,
    ).toBe(ORG_B_AUTHOR);

    // The org-B caller passes every in-org gate on THEIR twin row — the
    // listing org-match is what stops the foreign-org listing.
    mockGetCurrentUser.mockImplementation(async () => ({
      id: ORG_B_AUTHOR,
      role: "user",
      name: "Org B Author",
      email: null,
      orgId: OTHER_ORG,
    }));

    // GET: the never-published shape for the twin, never the foreign listing.
    const state = await publishState(agent.id);
    expect(state.status).toBe(200);
    expect((await state.json()).listing).toBeNull();

    // POST: the no-existence-oracle 404 — the store's alreadyPublished 409
    // (which names the foreign listing's name/slug) is never reached, and
    // the publish gate never runs.
    const beforeComponents = mockGetComponent.mock.calls.length;
    const repost = await publish(agent.id, card());
    expect(repost.status).toBe(404);
    expect((await repost.json()).error).toBe("Agent not found");
    expect(mockGetComponent.mock.calls.length).toBe(beforeComponents);

    // PATCH: the no-listing posture — and the foreign copy untouched.
    const edit = await patch(agent.id, {
      name: "Hijacked Name",
      tagline: "t",
      description: "d",
    });
    expect(edit.status).toBe(404);
    expect((await edit.json()).error).toBe(
      "This agent has no published listing.",
    );
    const afterPatch = await getBuilderTemplateBySourceAgentId(agent.id);
    expect(afterPatch?.name).toBe("Weather Pro");
    expect(afterPatch?.authorOrgId).toBe(testOrg);

    // DELETE: the same no-listing posture — the foreign listing stays live.
    const removal = await unpublish(agent.id);
    expect(removal.status).toBe(404);
    expect((await removal.json()).error).toBe(
      "This agent has no published listing.",
    );
    expect(
      (await getBuilderTemplateBySourceAgentId(agent.id))?.isActive,
    ).toBe(true);

    // The org-A author's posture is unchanged: their agent resolves, the
    // listing org-matches, and the state read answers the live listing.
    const synthetic = await getSyntheticAdmin();
    mockGetCurrentUser.mockImplementation(async () => synthetic);
    const authorState = await publishState(agent.id);
    expect(authorState.status).toBe(200);
    const data = await authorState.json();
    expect(data.listing).not.toBeNull();
    expect(data.listing.slug).toBe("weather-pro");
    expect(data.listing.isActive).toBe(true);
  });
});
