import { describe, it, expect, beforeEach, vi } from "vitest";

// AGENTOS env must be set before lib/config/agentos is evaluated (the
// builder-origin install builds the copy's endpoint from it).
vi.hoisted(() => {
  process.env.AGENTOS_BASE_URL = "http://agentos.test";
  process.env.AGENTOS_JWT_SECRET = "b".repeat(64);
});

// The builder-origin install's service seam is mocked; the DB runs real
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

// Mock the auth context — the install route gates on canManageAgents.
const mockGetCurrentUser = vi.fn();
const mockCanManageAgents = vi.fn();
vi.mock("@/lib/auth/context", () => ({
  getCurrentUser: (...a: unknown[]) => mockGetCurrentUser(...a),
  canManageAgents: (...a: unknown[]) => mockCanManageAgents(...a),
}));

// Mock the rate limiter — defaults to "always allow".
vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));

// Mock the plan gates — defaults to "allow". The gate logic itself is
// tested in lib/plans/enforcement.test.ts.
vi.mock("@/lib/plans/enforcement", () => ({
  checkTemplateInstall: vi.fn().mockResolvedValue(null),
  checkAgentCountLimit: vi.fn().mockResolvedValue(null),
}));

// Passthrough wrappers so tests can force the install stores to reject
// with typed errors (a lost install race whose fallback can't see the
// winner's row) — the route must map THOSE to a 409, not the catch-all
// 500. Every other export forwards untouched.
const installOverride = vi.hoisted(() => ({
  impl: null as null | (() => Promise<never>),
}));
const builderInstallOverride = vi.hoisted(() => ({
  impl: null as null | (() => Promise<never>),
}));
vi.mock("@/lib/catalog/template-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/catalog/template-store")>();
  return {
    ...actual,
    installTemplate: (...args: Parameters<typeof actual.installTemplate>) =>
      installOverride.impl
        ? installOverride.impl()
        : actual.installTemplate(...args),
    installBuilderTemplate: (...args: Parameters<typeof actual.installBuilderTemplate>) =>
      builderInstallOverride.impl
        ? builderInstallOverride.impl()
        : actual.installBuilderTemplate(...args),
  };
});

import { POST } from "./route";
import {
  createTemplate,
  updateTemplate,
  getTemplate,
  listTemplates,
  deleteTemplate,
  publishBuilderTemplate,
  TemplateInstallConflictError,
  TemplateInstallVanishedError,
} from "@/lib/catalog/template-store";
import { AgentosError } from "@/lib/agents/builder";
import {
  listAgents,
  deleteAgent,
  getAgent,
  resolveAgentSecret,
  createAgent,
} from "@/lib/agents/agent-store";
import { runMigrations } from "@/lib/db/migrate";
import { checkTemplateInstall, checkAgentCountLimit } from "@/lib/plans/enforcement";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { NextResponse } from "next/server";
import { query } from "@/lib/db/pg";

function managerUser() {
  return { id: "owner-1", role: "user", orgId: "org-1", name: "Owner", email: null };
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

// The builder tests' author-side org (the installer is managerUser's org-1).
const AUTHOR_ORG = "author-org";

async function cleanup() {
  for (const a of await listAgents("org-1", { bypassOrgScope: true })) {
    await deleteAgent(a.id, "org-1", { bypassOrgScope: true });
  }
  for (const a of await listAgents(AUTHOR_ORG, { bypassOrgScope: true })) {
    await deleteAgent(a.id, AUTHOR_ORG, { bypassOrgScope: true });
  }
  for (const t of await listTemplates({ activeOnly: false })) await deleteTemplate(t.id);
  // listTemplates is platform-only by default — builder-origin listings
  // (created by the builder tests) are wiped directly.
  await query(`DELETE FROM agent_templates WHERE origin = 'builder'`);
  await query(`DELETE FROM knowledge_bases`);
}

function ctx(id: string) {
  return { params: Promise.resolve({ id }) };
}

beforeEach(async () => {
  vi.clearAllMocks();
  installOverride.impl = null;
  builderInstallOverride.impl = null;
  await runMigrations();
  await cleanup();
  mockGetCurrentUser.mockImplementation(async () => managerUser());
  mockCanManageAgents.mockResolvedValue(true);
  // mockReset (not just clear): a skipped gate path can leave a queued
  // mockResolvedValueOnce unconsumed — the queue must not leak across
  // tests.
  vi.mocked(checkTemplateInstall).mockReset().mockResolvedValue(null);
  vi.mocked(checkAgentCountLimit).mockReset().mockResolvedValue(null);
});

describe("POST /api/catalog/[id]/install", () => {
  it("installs a template into the caller's org (201)", async () => {
    const tpl = await createTemplate(validInput);
    const res = await POST(new Request("http://localhost/x", { method: "POST" }), ctx(tpl.id));
    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.installed).toBe(true);
    expect(data.agent.sourceTemplateId).toBe(tpl.id);
    expect(data.agent.name).toBe("Flight Finder");
    expect("jwtSecret" in data.agent).toBe(false);
    expect(data.template.slug).toBe("flight-finder");
    // The installed agent is a real org agent — the runtime picks it up.
    const agents = await listAgents("org-1");
    expect(agents).toHaveLength(1);
    expect(agents[0].sourceTemplateId).toBe(tpl.id);
  });

  it("copies the jwt secret (encrypted at rest) + scopes", async () => {
    const tpl = await createTemplate({
      ...validInput,
      authMode: "jwt",
      jwtSecret: "s".repeat(32),
      jwtScopes: ["agents:run"],
    });
    const res = await POST(new Request("http://localhost/x", { method: "POST" }), ctx(tpl.id));
    const data = await res.json();
    expect(data.agent.authMode).toBe("jwt");
    expect(data.agent.hasJwtSecret).toBe(true);
    const stored = await getAgent(data.agent.id, "org-1");
    expect(resolveAgentSecret(stored!)).toMatchObject({
      status: "set",
      secret: "s".repeat(32),
    });
    expect(stored?.jwtScopes).toEqual(["agents:run"]);
  });

  it("is idempotent: re-install re-syncs the SAME agent (200, id preserved)", async () => {
    const tpl = await createTemplate(validInput);
    const first = await POST(new Request("http://localhost/x", { method: "POST" }), ctx(tpl.id));
    const originalId = (await first.json()).agent.id;

    await updateTemplate(tpl.id, { endpoint: "http://localhost:9000/agent" });
    const updated = await getTemplate(tpl.id);

    const second = await POST(new Request("http://localhost/x", { method: "POST" }), ctx(tpl.id));
    expect(second.status).toBe(200);
    const data = await second.json();
    expect(data.installed).toBe(false);
    expect(data.updated).toBe(true);
    expect(data.agent.id).toBe(originalId);
    // The public shape strips endpoint for managed agents — verify the
    // live config through the store instead.
    const { getAgent } = await import("@/lib/agents/agent-store");
    const stored = await getAgent(originalId, "org-1");
    expect(stored?.endpoint).toBe("http://localhost:9000/agent");
    expect(await listAgents("org-1")).toHaveLength(1);
    void updated;
  });

  it("returns 404 for a missing template", async () => {
    const res = await POST(new Request("http://localhost/x", { method: "POST" }), ctx("missing"));
    expect(res.status).toBe(404);
  });

  it("returns 400 for a deactivated template", async () => {
    const tpl = await createTemplate({ ...validInput, isActive: false });
    const res = await POST(new Request("http://localhost/x", { method: "POST" }), ctx(tpl.id));
    expect(res.status).toBe(400);
  });

  it("returns 403 for members without agent-management rights", async () => {
    mockGetCurrentUser.mockImplementation(async () => memberUser());
    mockCanManageAgents.mockResolvedValue(false);
    const tpl = await createTemplate(validInput);
    const res = await POST(new Request("http://localhost/x", { method: "POST" }), ctx(tpl.id));
    expect(res.status).toBe(403);
    expect(await listAgents("org-1")).toHaveLength(0);
  });

  it("maps a lost install race (typed conflict) to 409, not the catch-all 500", async () => {
    const tpl = await createTemplate(validInput);
    // The store throws the typed conflict when the race fallback can't see
    // the winner's row even after a retry — transient by definition (the
    // winner is already committed; a retry re-syncs it), so the route
    // must surface it as 409, not the generic 500.
    installOverride.impl = () =>
      Promise.reject(new TemplateInstallConflictError(tpl.id));
    try {
      const res = await POST(new Request("http://localhost/x", { method: "POST" }), ctx(tpl.id));
      expect(res.status).toBe(409);
      const data = await res.json();
      expect(data.error).toContain("try again");
    } finally {
      installOverride.impl = null;
    }
    // Nothing was installed — the conflicting request didn't create a row.
    expect(await listAgents("org-1")).toHaveLength(0);
  });

  it("maps a vanished installed row (typed error) to 409, not the catch-all 500", async () => {
    const tpl = await createTemplate(validInput);
    // The installed row was deleted by its org between the lookup that
    // produced the id and the re-sync's final read. The store throws the
    // typed vanish error — transient (a retry takes the fresh-install path,
    // since the lookup now returns null), so the route must surface 409,
    // not the generic 500.
    installOverride.impl = () =>
      Promise.reject(new TemplateInstallVanishedError(tpl.id));
    try {
      const res = await POST(new Request("http://localhost/x", { method: "POST" }), ctx(tpl.id));
      expect(res.status).toBe(409);
      const data = await res.json();
      expect(data.error).toContain("try again");
    } finally {
      installOverride.impl = null;
    }
  });

  it("passes through the plan gate 402 (PLAN_AGENT_LOCKED)", async () => {
    vi.mocked(checkTemplateInstall).mockResolvedValueOnce(
      NextResponse.json(
        { error: "Requires pro", code: "PLAN_AGENT_LOCKED" },
        { status: 402 },
      ),
    );
    const tpl = await createTemplate(validInput);
    const res = await POST(new Request("http://localhost/x", { method: "POST" }), ctx(tpl.id));
    expect(res.status).toBe(402);
    expect((await res.json()).code).toBe("PLAN_AGENT_LOCKED");
    expect(await listAgents("org-1")).toHaveLength(0);
  });

  it("passes through the agent-count cap 402 (PLAN_AGENT_LIMIT) on new installs", async () => {
    vi.mocked(checkAgentCountLimit).mockResolvedValueOnce(
      NextResponse.json(
        { error: "Agent cap reached", code: "PLAN_AGENT_LIMIT" },
        { status: 402 },
      ),
    );
    const tpl = await createTemplate(validInput);
    const res = await POST(new Request("http://localhost/x", { method: "POST" }), ctx(tpl.id));
    expect(res.status).toBe(402);
    expect(await listAgents("org-1")).toHaveLength(0);
  });

  it("skips the agent-count cap on the re-sync path (no new row)", async () => {
    const tpl = await createTemplate(validInput);
    await POST(new Request("http://localhost/x", { method: "POST" }), ctx(tpl.id));
    vi.mocked(checkAgentCountLimit).mockResolvedValueOnce(
      NextResponse.json({ error: "cap", code: "PLAN_AGENT_LIMIT" }, { status: 402 }),
    );
    const res = await POST(new Request("http://localhost/x", { method: "POST" }), ctx(tpl.id));
    // Re-sync succeeds even though the mocked cap "would" reject.
    expect(res.status).toBe(200);
    // The cap fired exactly once — on the FIRST (new-install) POST — and
    // was skipped on this re-sync (no new agent row).
    expect(vi.mocked(checkAgentCountLimit)).toHaveBeenCalledTimes(1);
  });

  it("still applies the plan gate on the re-sync path (downgraded org)", async () => {
    const tpl = await createTemplate(validInput);
    await POST(new Request("http://localhost/x", { method: "POST" }), ctx(tpl.id));
    vi.mocked(checkTemplateInstall).mockResolvedValueOnce(
      NextResponse.json({ error: "locked", code: "PLAN_AGENT_LOCKED" }, { status: 402 }),
    );
    const res = await POST(new Request("http://localhost/x", { method: "POST" }), ctx(tpl.id));
    expect(res.status).toBe(402);
  });
});

describe("POST /api/catalog/[id]/install rate limit", () => {
  it("charges the shared agentMutate bucket and propagates its 429 (no install happens)", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 }),
    );
    const tpl = await createTemplate(validInput);
    const res = await POST(new Request("http://localhost/x", { method: "POST" }), ctx(tpl.id));
    expect(res.status).toBe(429);
    // The install is expensive (template copy + encrypted-secret
    // re-wrap) — it must not even start behind the 429.
    expect(vi.mocked(checkUserLimit)).toHaveBeenCalledWith("owner-1", "agentMutate");
    expect(await listAgents("org-1")).toHaveLength(0);
  });

  it("returns 401 without a user — auth gates first; the limiter never sees a null id", async () => {
    mockGetCurrentUser.mockImplementation(async () => null);
    const res = await POST(new Request("http://localhost/x", { method: "POST" }), ctx("any"));
    expect(res.status).toBe(401);
    // The limit check is keyed on user.id — an anonymous request must be
    // rejected by auth before the limiter is ever consulted (a null id
    // would either crash or mint a spoofable bucket, never a 500).
    expect(vi.mocked(checkUserLimit)).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------------ */
/* Builder-origin listings (#412 — owned-copy installs)                      */
/*                                                                          */
/* The service seam is mocked (builderMocks); the DB runs real against      */
/* pg-mem. The store logic itself is pinned in template-store.test.ts —     */
/* these tests pin the ROUTE surface: gates, status codes, response shape.  */
/* ------------------------------------------------------------------------ */

describe("POST /api/catalog/[id]/install — builder-origin listings", () => {
  const sourceRequirements = {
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
  };

  /** The author's agent + component/config fixtures + the listing. */
  async function seedListing(): Promise<string> {
    const agent = await createAgent(
      {
        name: "Source Agent",
        description: "The author's agent",
        endpoint: "http://agentos.test/agui/comp-src-1",
        authMode: "jwt",
        origin: "builder",
        authorUserId: "author-1",
        remoteAgentId: "comp-src-1",
        requirements: sourceRequirements,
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
    builderMocks.getCurrentConfig.mockResolvedValue({
      id: "comp-src-1",
      name: "Source Agent",
      model: { id: "gpt-4o-mini", name: "OpenAIChat" },
      instructions: ["Be helpful."],
    });
    builderMocks.createComponent.mockResolvedValue({
      component_id: "comp-new-1",
      component_type: "agent",
      name: "Weather Pro",
      description: "Forecasts by city",
      current_version: 1,
      deleted_at: null,
    });
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: agent.id,
      authorUserId: "author-1",
      authorOrgId: AUTHOR_ORG,
      card: { name: "Weather Pro", tagline: "Live forecasts", description: "Forecasts by city" },
    });
    return listing.id;
  }

  it("installs an owned copy (201) with the builder response shape", async () => {
    const listingId = await seedListing();
    const res = await POST(new Request("http://localhost/x", { method: "POST" }), ctx(listingId));
    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.installed).toBe(true);
    expect(data.updated).toBe(false);
    expect(data.kb).toBeNull();
    expect(data.kbState).toBe("none");
    expect(data.agent.name).toBe("Weather Pro");
    expect(data.agent.sourceTemplateId).toBe(listingId);
    // The endpoint is platform infrastructure — the public shape strips it.
    expect("endpoint" in data.agent ? data.agent.endpoint : undefined).toBeUndefined();
    expect("jwtSecret" in data.agent).toBe(false);
    expect(data.template.slug).toBe("weather-pro");
    expect(data.template.origin).toBe("builder");
    // The installed agent is a real org agent in the INSTALLER's org.
    const agents = await listAgents("org-1");
    expect(agents).toHaveLength(1);
    expect(agents[0].sourceTemplateId).toBe(listingId);
    expect(agents[0].authorUserId).toBe("owner-1");
  });

  it("answers already-installed WITHOUT re-syncing (200, no new component)", async () => {
    const listingId = await seedListing();
    const first = await POST(new Request("http://localhost/x", { method: "POST" }), ctx(listingId));
    const originalId = (await first.json()).agent.id;
    expect(builderMocks.createComponent).toHaveBeenCalledTimes(1);

    const second = await POST(new Request("http://localhost/x", { method: "POST" }), ctx(listingId));
    expect(second.status).toBe(200);
    const data = await second.json();
    expect(data.installed).toBe(false);
    expect(data.updated).toBe(false);
    expect(data.agent.id).toBe(originalId);
    expect(data.kb).toBeNull();
    // No re-sync exists — nothing ran against the service again.
    expect(builderMocks.createComponent).toHaveBeenCalledTimes(1);
    expect(await listAgents("org-1")).toHaveLength(1);
  });

  it("skips the agent-count cap when the org already holds the install", async () => {
    const listingId = await seedListing();
    await POST(new Request("http://localhost/x", { method: "POST" }), ctx(listingId));
    vi.mocked(checkAgentCountLimit).mockResolvedValueOnce(
      NextResponse.json({ error: "cap", code: "PLAN_AGENT_LIMIT" }, { status: 402 }),
    );
    const res = await POST(new Request("http://localhost/x", { method: "POST" }), ctx(listingId));
    // The already-installed answer succeeds even though the mocked cap
    // "would" reject — no new row either way.
    expect(res.status).toBe(200);
    // The cap fired exactly once — on the FIRST (new-install) POST.
    expect(vi.mocked(checkAgentCountLimit)).toHaveBeenCalledTimes(1);
  });

  it("returns 403 for members without agent-management rights (no copy is made)", async () => {
    const listingId = await seedListing();
    mockGetCurrentUser.mockImplementation(async () => memberUser());
    mockCanManageAgents.mockResolvedValue(false);
    const res = await POST(new Request("http://localhost/x", { method: "POST" }), ctx(listingId));
    expect(res.status).toBe(403);
    expect(await listAgents("org-1")).toHaveLength(0);
  });

  it("maps a source-gone listing to 400 — active card, nothing behind it", async () => {
    const listingId = await seedListing();
    // The author's agent row vanished (the delete flow auto-unpublishes
    // first; this is the crash window where the listing is still active).
    await query(`DELETE FROM agents WHERE remote_agent_id = 'comp-src-1'`);
    const res = await POST(new Request("http://localhost/x", { method: "POST" }), ctx(listingId));
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain("no longer available");
    expect(await listAgents("org-1")).toHaveLength(0);
  });

  it("maps the typed conflict (lost race, invisible winner) to 409", async () => {
    const listingId = await seedListing();
    builderInstallOverride.impl = () =>
      Promise.reject(new TemplateInstallConflictError(listingId));
    try {
      const res = await POST(new Request("http://localhost/x", { method: "POST" }), ctx(listingId));
      expect(res.status).toBe(409);
      expect((await res.json()).error).toContain("try again");
    } finally {
      builderInstallOverride.impl = null;
    }
    expect(await listAgents("org-1")).toHaveLength(0);
  });

  it("maps AgentosError through agentosErrorResponse (502 stays 502)", async () => {
    const listingId = await seedListing();
    builderInstallOverride.impl = () =>
      Promise.reject(new AgentosError(502, "The agent builder is unavailable right now — please try again shortly."));
    try {
      const res = await POST(new Request("http://localhost/x", { method: "POST" }), ctx(listingId));
      expect(res.status).toBe(502);
      expect((await res.json()).error).toContain("try again shortly");
    } finally {
      builderInstallOverride.impl = null;
    }
    expect(await listAgents("org-1")).toHaveLength(0);
  });

  it("maps unexpected store failures to the catch-all 500", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const listingId = await seedListing();
    builderInstallOverride.impl = () => Promise.reject(new Error("boom"));
    try {
      const res = await POST(new Request("http://localhost/x", { method: "POST" }), ctx(listingId));
      expect(res.status).toBe(500);
      expect((await res.json()).error).toContain("try again");
    } finally {
      builderInstallOverride.impl = null;
      errSpy.mockRestore();
    }
  });

  it("still applies the plan gate before a builder install", async () => {
    vi.mocked(checkTemplateInstall).mockResolvedValueOnce(
      NextResponse.json(
        { error: "Requires pro", code: "PLAN_AGENT_LOCKED" },
        { status: 402 },
      ),
    );
    const listingId = await seedListing();
    const res = await POST(new Request("http://localhost/x", { method: "POST" }), ctx(listingId));
    expect(res.status).toBe(402);
    expect(await listAgents("org-1")).toHaveLength(0);
  });
});
