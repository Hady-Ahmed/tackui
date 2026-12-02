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
const mockGetComponent = vi.fn();
const mockGetCurrentConfig = vi.fn();
const mockFetchModels = vi.fn();
vi.mock("@/lib/agents/builder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agents/builder")>();
  return {
    ...actual,
    getAgentosComponent: (...a: unknown[]) => mockGetComponent(...a),
    getAgentosCurrentConfig: (...a: unknown[]) => mockGetCurrentConfig(...a),
    fetchAgentosModels: (...a: unknown[]) => mockFetchModels(...a),
  };
});

import { POST, DELETE } from "./route";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { AgentosError } from "@/lib/agents/builder";
import {
  createAgent,
  listAgents,
  deleteAgent,
} from "@/lib/agents/agent-store";
import {
  getBuilderTemplateBySourceAgentId,
} from "@/lib/catalog/template-store";
import { getSyntheticAdmin } from "@/lib/auth/context";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import type { AgentEntry } from "@/lib/agents/agents.config";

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

async function wipeTemplates() {
  await query(`DELETE FROM agent_templates`);
}

beforeEach(async () => {
  vi.clearAllMocks();
  await runMigrations();
  const synthetic = await getSyntheticAdmin();
  testOrg = synthetic.orgId;
  authorId = synthetic.id;
  mockGetCurrentUser.mockImplementation(async () => synthetic);
  mockGetComponent.mockResolvedValue(componentFixture());
  mockGetCurrentConfig.mockResolvedValue({ instructions: ["base prompt"] });
  mockFetchModels.mockResolvedValue(MODELS);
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
