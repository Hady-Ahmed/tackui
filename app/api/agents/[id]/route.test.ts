import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// AGENTOS env must be set before lib/config/agentos is imported — the
// sealed-install fixture runs the real installBuilderTemplate, which
// resolves the copy's endpoint from it at module load. No platform round
// trip happens for real: every AgentOS call the routes and the install
// compose is mocked below.
vi.hoisted(() => {
  process.env.AGENTOS_BASE_URL = "http://agentos.test";
  process.env.AGENTOS_JWT_SECRET = "b".repeat(64);
});

// Mock the SSRF guard so route tests focus on route logic.
// The guard itself is tested in lib/net/safe-fetch.test.ts.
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

// Mock the AgentOS round trips the routes make (GET's instructions
// prefill, DELETE's component cleanup) plus the ones the install fixture
// needs (the source component read, the copy's component create);
// everything else in the builder module stays real (error classes, etc.).
vi.mock("@/lib/agents/builder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agents/builder")>();
  return {
    ...actual,
    getAgentosComponent: vi.fn(),
    getAgentosCurrentConfig: vi.fn(),
    createAgentosComponent: vi.fn(),
    deleteAgentosComponent: vi.fn(),
  };
});

// Passthrough mock of the delete cascade: every existing test keeps
// running the real store code (the mock delegates by default). Only the
// abortable-500 test (#588) swaps in a rejection for a single call.
vi.mock("@/lib/catalog/template-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/catalog/template-store")>();
  return {
    ...actual,
    unpublishListingForDeletedSourceAgent: vi.fn(
      actual.unpublishListingForDeletedSourceAgent,
    ),
  };
});

import { GET, PATCH, DELETE } from "./route";
import { listAgents, createAgent, deleteAgent } from "@/lib/agents/agent-store";
import { unpublishListingForDeletedSourceAgent } from "@/lib/catalog/template-store";
import { deleteAgentosComponent } from "@/lib/agents/builder";
import type { CreateAgentInput } from "@/lib/agents/agent-store";
import { getSyntheticAdmin } from "@/lib/auth/context";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import { assertSafeUrl, UnsafeUrlError } from "@/lib/net/safe-fetch";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { NextResponse } from "next/server";


afterEach(() => {
  // Vitest 4's mockReset() restores the `vi.fn(impl)` original and clears
  // once-impls, so the one-shot rejection in the #588 test cannot leak.
  vi.mocked(unpublishListingForDeletedSourceAgent).mockReset();
});

let testOrg: string;
// The sealed-install fixture's SOURCE lives in a second org (the listing
// author's) — its rows need the same wipe between tests.
const AUTHOR_ORG = "author-org-442";
// The id of the agent created in beforeEach — used as the URL path param
// throughout. Server-generated, so we must capture it at runtime.
let agentId: string;

async function cleanup() {
  for (const org of [testOrg, AUTHOR_ORG]) {
    for (const a of await listAgents(org, { bypassOrgScope: true })) {
      await deleteAgent(a.id, org, { bypassOrgScope: true });
    }
  }
}

const validInput: CreateAgentInput = {
  name: "Test Agent",
  description: "A test agent",
  endpoint: "http://localhost:8000/agent",
  authMode: "none",
};

function makeParams(id: string) {
  return { params: Promise.resolve({ id }) };
}

beforeEach(async () => {
  await runMigrations();
  testOrg = (await getSyntheticAdmin()).orgId;
  await cleanup();
  const created = await createAgent(validInput, testOrg);
  agentId = created.id;
  vi.mocked(assertSafeUrl).mockClear();
  vi.mocked(assertSafeUrl).mockResolvedValue(undefined);
  vi.mocked(checkUserLimit).mockClear();
  vi.mocked(checkUserLimit).mockReturnValue(null);
});

describe("GET /api/agents/[id]", () => {
  it("returns 200 for existing agent", async () => {
    const res = await GET(
      new Request(`http://localhost/api/agents/${agentId}`),
      makeParams(agentId),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.id).toBe(agentId);
    expect(data.name).toBe("Test Agent");
  });

  it("returns 404 for missing agent", async () => {
    const res = await GET(
      new Request("http://localhost/api/agents/nonexistent"),
      makeParams("nonexistent"),
    );
    expect(res.status).toBe(404);
  });

  it("returns 429 when rate limited", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 }),
    );
    const res = await GET(
      new Request(`http://localhost/api/agents/${agentId}`),
      makeParams(agentId),
    );
    expect(res.status).toBe(429);
  });

  it("returns the AgentOS instructions for builder agents (edit-form prefill)", async () => {
    const { createAgent } = await import("@/lib/agents/agent-store");
    const { getAgentosCurrentConfig } = await import("@/lib/agents/builder");
    vi.mocked(getAgentosCurrentConfig).mockResolvedValue({
      instructions: ["Line one", "Line two"],
    });
    const builderAgent = await createAgent(
      {
        name: "Built",
        description: "A builder agent",
        endpoint: "http://localhost:8000/agent",
        authMode: "none",
        origin: "builder",
        authorUserId: "user-1",
        remoteAgentId: "remote-instr-1",
      },
      testOrg,
    );
    const res = await GET(
      new Request(`http://localhost/api/agents/${builderAgent.id}`),
      makeParams(builderAgent.id),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    // Joined back into one prompt string — the config stores an array.
    expect(data.instructions).toBe("Line one\nLine two");
    expect(getAgentosCurrentConfig).toHaveBeenCalledWith("remote-instr-1");
  });

  it("omits instructions when the platform config is unreachable (degradation)", async () => {
    const { createAgent } = await import("@/lib/agents/agent-store");
    const { getAgentosCurrentConfig } = await import("@/lib/agents/builder");
    vi.mocked(getAgentosCurrentConfig).mockRejectedValue(new Error("platform down"));
    const builderAgent = await createAgent(
      {
        name: "Built",
        description: "A builder agent",
        endpoint: "http://localhost:8000/agent",
        authMode: "none",
        origin: "builder",
        authorUserId: "user-1",
        remoteAgentId: "remote-instr-2",
      },
      testOrg,
    );
    const res = await GET(
      new Request(`http://localhost/api/agents/${builderAgent.id}`),
      makeParams(builderAgent.id),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.instructions).toBeUndefined();
  });

  it("never reads the AgentOS config for non-builder agents", async () => {
    const { getAgentosCurrentConfig } = await import("@/lib/agents/builder");
    vi.mocked(getAgentosCurrentConfig).mockClear();
    const res = await GET(
      new Request(`http://localhost/api/agents/${agentId}`),
      makeParams(agentId),
    );
    expect(res.status).toBe(200);
    expect(getAgentosCurrentConfig).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/agents/[id]", () => {
  it("updates name and returns 200", async () => {
    const res = await PATCH(
      new Request(`http://localhost/api/agents/${agentId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Renamed" }),
      }),
      makeParams(agentId),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.name).toBe("Renamed");
    expect(data.id).toBe(agentId);
  });

  it("updates endpoint", async () => {
    const res = await PATCH(
      new Request(`http://localhost/api/agents/${agentId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ endpoint: "http://localhost:9000/new" }),
      }),
      makeParams(agentId),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.endpoint).toBe("http://localhost:9000/new");
  });

  it("ignores `id` in the PATCH body (id comes from the URL only)", async () => {
    const res = await PATCH(
      new Request(`http://localhost/api/agents/${agentId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "attacker-supplied", name: "Hacked" }),
      }),
      makeParams(agentId),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.id).toBe(agentId);
    expect(data.id).not.toBe("attacker-supplied");
    expect(data.name).toBe("Hacked");
  });

  it("returns 404 for missing agent", async () => {
    const res = await PATCH(
      new Request("http://localhost/api/agents/nonexistent", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "X" }),
      }),
      makeParams("nonexistent"),
    );
    expect(res.status).toBe(404);
  });

  it("accepts a patch that sends kind (unknown fields stripped)", async () => {
    const res = await PATCH(
      new Request(`http://localhost/api/agents/${agentId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "agui", name: "Renamed" }),
      }),
      makeParams(agentId),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.name).toBe("Renamed");
    expect("kind" in data).toBe(false);
  });

  it("returns 400 for invalid JSON", async () => {
    const res = await PATCH(
      new Request(`http://localhost/api/agents/${agentId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: "not json",
      }),
      makeParams(agentId),
    );
    expect(res.status).toBe(400);
  });

  it("returns 400 when SSRF guard rejects a new endpoint", async () => {
    vi.mocked(assertSafeUrl).mockRejectedValueOnce(
      new UnsafeUrlError("hostname resolves to a private address"),
    );
    const res = await PATCH(
      new Request(`http://localhost/api/agents/${agentId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ endpoint: "http://169.254.169.254/" }),
      }),
      makeParams(agentId),
    );
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain("private or internal address");
    // Endpoint was not updated
    const getRes = await GET(
      new Request(`http://localhost/api/agents/${agentId}`),
      makeParams(agentId),
    );
    const agent = await getRes.json();
    expect(agent.endpoint).toBe("http://localhost:8000/agent");
  });

  it("does not call the SSRF guard when endpoint is not in the patch", async () => {
    const res = await PATCH(
      new Request(`http://localhost/api/agents/${agentId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Just Renamed" }),
      }),
      makeParams(agentId),
    );
    expect(res.status).toBe(200);
    expect(assertSafeUrl).not.toHaveBeenCalled();
  });

  it("returns 429 when rate limited", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 }),
    );
    const res = await PATCH(
      new Request(`http://localhost/api/agents/${agentId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "X" }),
      }),
      makeParams(agentId),
    );
    expect(res.status).toBe(429);
  });
});

describe("DELETE /api/agents/[id]", () => {
  it("deletes an agent and returns 204", async () => {
    const res = await DELETE(
      new Request(`http://localhost/api/agents/${agentId}`, {
        method: "DELETE",
      }),
      makeParams(agentId),
    );
    expect(res.status).toBe(204);
  });

  it("returns 404 for missing agent", async () => {
    const res = await DELETE(
      new Request("http://localhost/api/agents/nonexistent", {
        method: "DELETE",
      }),
      makeParams("nonexistent"),
    );
    expect(res.status).toBe(404);
  });

  it("returns 429 when rate limited", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 }),
    );
    const res = await DELETE(
      new Request(`http://localhost/api/agents/${agentId}`, {
        method: "DELETE",
      }),
      makeParams(agentId),
    );
    expect(res.status).toBe(429);
  });

  it("auto-unpublishes a published builder agent's live catalog listing (#416)", async () => {
    // Deleting a builder agent via the standard agents page must not leave
    // a LIVE catalog listing orphaned behind the deleted source — the same
    // auto-unpublish the builder route's DELETE performs. Mirrors that
    // suite's fixture: publish first, delete, then assert the flip.
    const { createAgent, getAgent } = await import("@/lib/agents/agent-store");
    const { publishBuilderTemplate, getBuilderTemplateBySourceAgentId } =
      await import("@/lib/catalog/template-store");
    const builderAgent = await createAgent(
      {
        name: "Built",
        description: "A builder agent",
        endpoint: "http://localhost:8000/agent",
        authMode: "none",
        origin: "builder",
        authorUserId: "user-1",
        remoteAgentId: "remote-del-1",
      },
      testOrg,
    );
    await publishBuilderTemplate({
      sourceAgentId: builderAgent.id,
      authorUserId: "user-1",
      authorOrgId: testOrg,
      card: { name: "Fixture Listing", tagline: "t", description: "d" },
    });
    const res = await DELETE(
      new Request(`http://localhost/api/agents/${builderAgent.id}`, {
        method: "DELETE",
      }),
      makeParams(builderAgent.id),
    );
    expect(res.status).toBe(204);
    expect(await getAgent(builderAgent.id, testOrg)).toBeNull();
    // The listing row remains (attribution) but is unpublished.
    const listing = await getBuilderTemplateBySourceAgentId(builderAgent.id);
    expect(listing?.isActive).toBe(false);
  });

  it("aborts with a retryable 500 when the auto-unpublish cascade fails — no AgentOS or local delete (#588)", async () => {
    // The cascade is abortable and runs FIRST: its failure must leave both
    // the AgentOS component and the local row untouched so the retry is
    // safe. A regression that swallowed the error (or proceeded to the
    // deletes) could leave a live listing behind a deleted source — the
    // one outcome the ordering exists to prevent.
    const { getAgent } = await import("@/lib/agents/agent-store");
    const { publishBuilderTemplate } = await import("@/lib/catalog/template-store");
    const builderAgent = await createAgent(
      {
        name: "Built",
        description: "A builder agent",
        endpoint: "http://localhost:8000/agent",
        authMode: "none",
        origin: "builder",
        authorUserId: "user-1",
        remoteAgentId: "remote-del-588",
      },
      testOrg,
    );
    await publishBuilderTemplate({
      sourceAgentId: builderAgent.id,
      authorUserId: "user-1",
      authorOrgId: testOrg,
      card: { name: "Fixture Listing", tagline: "t", description: "d" },
    });
    // One-shot DB failure through the passthrough mock; every other test
    // in this file still runs the real cascade.
    vi.mocked(unpublishListingForDeletedSourceAgent).mockRejectedValueOnce(
      new Error("db down"),
    );
    // Earlier DELETE tests in this file hit builder rows, so the shared
    // module mock carries their calls — only THIS request matters below.
    vi.mocked(deleteAgentosComponent).mockClear();

    const res = await DELETE(
      new Request(`http://localhost/api/agents/${builderAgent.id}`, {
        method: "DELETE",
      }),
      makeParams(builderAgent.id),
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: "Couldn't delete the agent — please try again.",
    });
    // Nothing after the cascade ran: the component is intact and the
    // local row is still there for the retry.
    expect(deleteAgentosComponent).not.toHaveBeenCalled();
    expect(await getAgent(builderAgent.id, testOrg)).not.toBeNull();
  });

  it("auto-unpublish resolves the listing's open reports as taken_down, stamped by the deleting actor (#415)", async () => {
    // The route-level seam: the delete path hands the SESSION user to
    // unpublishBuilderTemplate, so the reports the flip auto-resolves
    // carry the DELETER's id in resolved_by (not the store's null
    // fallback) — while the rest of the delete contract stays put.
    const { createAgent, getAgent } = await import("@/lib/agents/agent-store");
    const { publishBuilderTemplate, getBuilderTemplateBySourceAgentId } =
      await import("@/lib/catalog/template-store");
    const { createCatalogReport, getCatalogReport } =
      await import("@/lib/catalog/report-store");
    // The route authenticates as the synthetic admin under the test
    // harness (AUTH_DISABLED) — that user is the deleting actor.
    const deletingUser = await getSyntheticAdmin();
    const builderAgent = await createAgent(
      {
        name: "Built",
        description: "A builder agent",
        endpoint: "http://localhost:8000/agent",
        authMode: "none",
        origin: "builder",
        authorUserId: "user-1",
        remoteAgentId: "remote-del-3",
      },
      testOrg,
    );
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: builderAgent.id,
      authorUserId: "user-1",
      authorOrgId: testOrg,
      card: { name: "Fixture Listing", tagline: "t", description: "d" },
    });
    const report = await createCatalogReport({
      templateId: listing.id,
      reporterUserId: "user-2",
      input: { reason: "spam", note: "shady" },
    });
    const res = await DELETE(
      new Request(`http://localhost/api/agents/${builderAgent.id}`, {
        method: "DELETE",
      }),
      makeParams(builderAgent.id),
    );
    // The rest of the delete contract is unchanged (#416): 204, the row
    // gone, the listing flipped off.
    expect(res.status).toBe(204);
    expect(await getAgent(builderAgent.id, testOrg)).toBeNull();
    const flipped = await getBuilderTemplateBySourceAgentId(builderAgent.id);
    expect(flipped?.isActive).toBe(false);
    // The report landed taken_down, stamped with the deleting user.
    const row = await getCatalogReport(report.id);
    expect(row?.status).toBe("taken_down");
    expect(row?.resolvedAt).not.toBeNull();
    expect(row?.resolvedBy).toBe(deletingUser.id);
  });

  it("deletes a builder agent with no listing cleanly (auto-unpublish is a no-op)", async () => {
    const { createAgent, getAgent } = await import("@/lib/agents/agent-store");
    const builderAgent = await createAgent(
      {
        name: "Built",
        description: "A builder agent",
        endpoint: "http://localhost:8000/agent",
        authMode: "none",
        origin: "builder",
        authorUserId: "user-1",
        remoteAgentId: "remote-del-2",
      },
      testOrg,
    );
    const res = await DELETE(
      new Request(`http://localhost/api/agents/${builderAgent.id}`, {
        method: "DELETE",
      }),
      makeParams(builderAgent.id),
    );
    expect(res.status).toBe(204);
    expect(await getAgent(builderAgent.id, testOrg)).toBeNull();
  });

  it("author delete also tombstones installed copies into the Removed state (#481)", async () => {
    // The listing survives (attribution) but its installer copies must
    // not promise "it may come back" forever: the author is gone, so the
    // cascade stamps them template_deleted_at — the existing Removed
    // state (gray chip, past chats viewable, runs 410) the platform-
    // template delete already produces. Mirrors the auto-unpublish
    // fixture above plus a real owned-copy install into a second org.
    const { createAgent, getAgent, toPublicAgent } = await import(
      "@/lib/agents/agent-store"
    );
    const {
      publishBuilderTemplate,
      installBuilderTemplate,
      getBuilderTemplateBySourceAgentId,
    } = await import("@/lib/catalog/template-store");
    const builderAgent = await createAgent(
      {
        name: "Built",
        description: "A builder agent",
        endpoint: "http://localhost:8000/agent",
        authMode: "none",
        origin: "builder",
        authorUserId: "user-1",
        remoteAgentId: "remote-del-481",
        requirements: {
          model: {
            provider: "openai",
            id: "gpt-4o-mini",
            platformTier: false,
            requiresKey: true,
            depKey: "openai_api_key",
            name: "OpenAIChat",
          },
          tools: [],
          connectors: [],
        },
      },
      testOrg,
    );
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: builderAgent.id,
      authorUserId: "user-1",
      authorOrgId: testOrg,
      card: { name: "Fixture Listing", tagline: "t", description: "d" },
    });
    // Arm the platform mocks the real install composes (knowledge-less
    // config → the "none" KB state, no capability read).
    const { getAgentosComponent, getAgentosCurrentConfig, createAgentosComponent } =
      await import("@/lib/agents/builder");
    vi.mocked(getAgentosComponent).mockResolvedValue({
      component_id: "remote-del-481",
      component_type: "agent",
      name: "Built",
      description: "A builder agent",
      current_version: 3,
      deleted_at: null,
    });
    vi.mocked(getAgentosCurrentConfig).mockResolvedValue({
      instructions: ["Be helpful."],
    });
    vi.mocked(createAgentosComponent).mockResolvedValue({
      component_id: "remote-del-481-copy",
      component_type: "agent",
      name: "Fixture Listing",
      description: "d",
      current_version: 1,
      deleted_at: null,
    });
    const install = await installBuilderTemplate(listing, AUTHOR_ORG, "installer-user-481");

    const res = await DELETE(
      new Request(`http://localhost/api/agents/${builderAgent.id}`, {
        method: "DELETE",
      }),
      makeParams(builderAgent.id),
    );
    expect(res.status).toBe(204);
    expect(await getAgent(builderAgent.id, testOrg)).toBeNull();
    // The listing row survives (attribution) but is unpublished — the
    // unchanged #416 contract.
    const listingAfter = await getBuilderTemplateBySourceAgentId(builderAgent.id);
    expect(listingAfter?.isActive).toBe(false);
    // NEW (#481): the installer's copy landed in the Removed state, not
    // the recoverable Paused state — on the store read and the public
    // shape the sidebar/run gate both read.
    const copy = await getAgent(install.agent.id, AUTHOR_ORG);
    expect(copy).not.toBeNull();
    expect(copy!.templateRemovedAt).toBeTruthy();
    expect(toPublicAgent(copy!).templateRemovedAt).toBeTruthy();
  });

  it("a twin-in-org id collision's delete leaves the foreign listing live and unstamped (#439)", async () => {
    // The cascades resolve the listing GLOBALLY by source_agent_id while
    // agent rows are keyed (id, org_id) — the same theoretical twin-org
    // collision the publish routes re-proof against (#439). Fixture shape
    // mirrors the publish-route #439 suite: ids are server-generated, so
    // the twin row (same id, second org) is raw-inserted — the composite
    // PK permits exactly this. The caller (testOrg) deletes THEIR twin;
    // the listing the global lookup resolves is stamped to the foreign
    // org, so the cascade must treat it as no-listing: no unpublish, no
    // #481 tombstone stamp — and the local delete still proceeds.
    const { createAgent, getAgent, toPublicAgent } = await import(
      "@/lib/agents/agent-store"
    );
    const {
      publishBuilderTemplate,
      installBuilderTemplate,
      getBuilderTemplateBySourceAgentId,
    } = await import("@/lib/catalog/template-store");
    const synthetic = await getSyntheticAdmin();
    // The foreign org's REAL agent (same id, other org) — the listing's
    // install source read resolves through the claimed (sourceAgentId,
    // authorOrgId) pair, so this row carries the requirements snapshot.
    const source = await createAgent(
      {
        name: "Collision Source",
        description: "The foreign org's agent",
        endpoint: "http://localhost:8000/agent",
        authMode: "none",
        origin: "builder",
        authorUserId: "author-user-439",
        remoteAgentId: "remote-439-src",
        requirements: {
          model: {
            provider: "openai",
            id: "gpt-4o-mini",
            platformTier: false,
            requiresKey: true,
            depKey: "openai_api_key",
            name: "OpenAIChat",
          },
          tools: [],
          connectors: [],
        },
      },
      AUTHOR_ORG,
    );
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: source.id,
      authorUserId: "author-user-439",
      authorOrgId: AUTHOR_ORG,
      card: { name: "Foreign Listing", tagline: "t", description: "d" },
    });
    // The twin in the CALLER's org — the collision state.
    await query(
      `INSERT INTO agents (id, name, description, endpoint, org_id, origin, author_user_id, remote_agent_id, auth_mode)
       VALUES ($1, 'Collision Twin', '', '', $2, 'builder', $3, 'remote-439-twin', 'none')`,
      [source.id, testOrg, synthetic.id],
    );
    // Arm the platform mocks the real install composes (knowledge-less
    // config → the "none" KB state) — same fixture as the #481 test.
    const { getAgentosComponent, getAgentosCurrentConfig, createAgentosComponent } =
      await import("@/lib/agents/builder");
    vi.mocked(getAgentosComponent).mockResolvedValue({
      component_id: "remote-439-src",
      component_type: "agent",
      name: "Collision Source",
      description: "The foreign org's agent",
      current_version: 3,
      deleted_at: null,
    });
    vi.mocked(getAgentosCurrentConfig).mockResolvedValue({
      instructions: ["Be helpful."],
    });
    vi.mocked(createAgentosComponent).mockResolvedValue({
      component_id: "remote-439-copy",
      component_type: "agent",
      name: "Foreign Listing",
      description: "d",
      current_version: 1,
      deleted_at: null,
    });
    const install = await installBuilderTemplate(listing, testOrg, "installer-user-439");

    const res = await DELETE(
      new Request(`http://localhost/api/agents/${source.id}`, {
        method: "DELETE",
      }),
      makeParams(source.id),
    );
    // The local delete proceeded — the skip must not block it.
    expect(res.status).toBe(204);
    expect(await getAgent(source.id, testOrg)).toBeNull();
    // The foreign listing was NOT unpublishsed, and its installed copy
    // (sitting in the deleting org) was NOT stamped into Removed — the
    // #497 consequence the stamp would have widened.
    const untouched = await getBuilderTemplateBySourceAgentId(source.id);
    expect(untouched?.isActive).toBe(true);
    expect(untouched?.authorOrgId).toBe(AUTHOR_ORG);
    const copy = await getAgent(install.agent.id, testOrg);
    expect(copy).not.toBeNull();
    expect(copy!.templateRemovedAt).toBeUndefined();
    expect(toPublicAgent(copy!).templateRemovedAt).toBeUndefined();
  });
});

describe("managed agents (catalog installs) — fully locked", () => {
  const templateInput = {
    name: "Flight Finder",
    slug: "flight-finder",
    tagline: "Find cheap flights",
    description: "Searches live fares",
    endpoint: "http://localhost:8000/agent",
    authMode: "none" as const,
    sortOrder: 0,
    isActive: true,
  };
  let managedId: string;

  beforeEach(async () => {
    // Clean templates too — the outer cleanup only removes agents, and
    // the slug is unique across tests.
    const { listTemplates, deleteTemplate } = await import(
      "@/lib/catalog/template-store"
    );
    for (const t of await listTemplates({ activeOnly: false })) {
      await deleteTemplate(t.id);
    }
    const { createTemplate, installTemplate } = await import(
      "@/lib/catalog/template-store"
    );
    const template = await createTemplate(templateInput);
    const result = await installTemplate(template, testOrg);
    managedId = result.agent.id;
  });

  it("GET omits the endpoint for managed agents (curator URL never leaves the server)", async () => {
    const res = await GET(
      new Request(`http://localhost/api/agents/${managedId}`),
      makeParams(managedId),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.sourceTemplateId).toBeTruthy();
    expect("endpoint" in data).toBe(false);
  });

  it("PATCH is rejected with AGENT_MANAGED (config is curator-owned)", async () => {
    const res = await PATCH(
      new Request(`http://localhost/api/agents/${managedId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Renamed", endpoint: "http://evil.example/agent" }),
      }),
      makeParams(managedId),
    );
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.code).toBe("AGENT_MANAGED");
    // Nothing changed.
    const { getAgent } = await import("@/lib/agents/agent-store");
    const stored = await getAgent(managedId, testOrg);
    expect(stored?.name).toBe("Flight Finder");
    expect(stored?.endpoint).toBe("http://localhost:8000/agent");
  });

  it("PATCH is rejected with AGENT_BUILDER_MANAGED (builder rows are projection-only here)", async () => {
    // An org admin PATCHing a builder-origin row would write fields the
    // registry ignores (endpoint/authMode/jwtSecret) while desyncing the
    // local name/description from the AgentOS component — the builder
    // route owns every edit for these rows.
    const { createAgent, getAgent } = await import("@/lib/agents/agent-store");
    const builderAgent = await createAgent(
      {
        name: "Built",
        description: "A builder agent",
        endpoint: "http://localhost:8000/agent",
        authMode: "none",
        origin: "builder",
        authorUserId: "someone-else",
        remoteAgentId: "remote-1",
        requirements: {
          model: { provider: "openai", id: "gpt-4o-mini", platformTier: false, requiresKey: true, depKey: "openai_api_key", name: "OpenAIChat" },
          tools: [],
          connectors: [],
        },
      },
      testOrg,
    );
    const res = await PATCH(
      new Request(`http://localhost/api/agents/${builderAgent.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Renamed", endpoint: "http://evil.example/agent" }),
      }),
      makeParams(builderAgent.id),
    );
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.code).toBe("AGENT_BUILDER_MANAGED");
    const stored = await getAgent(builderAgent.id, testOrg);
    expect(stored?.name).toBe("Built");
    expect(stored?.endpoint).toBe("http://localhost:8000/agent");
  });

  it("DELETE (Remove from workspace) works on managed agents", async () => {
    const res = await DELETE(
      new Request(`http://localhost/api/agents/${managedId}`, {
        method: "DELETE",
      }),
      makeParams(managedId),
    );
    expect(res.status).toBe(204);
    const { getAgent } = await import("@/lib/agents/agent-store");
    expect(await getAgent(managedId, testOrg)).toBeNull();
  });
});

describe("sealed builder installs (installed copies) — the API-level seal (#442)", () => {
  const AUTHOR = "author-user-442";
  // The recipe text the fixture's source config carries — the string the
  // seal must keep out of every response for the installed copy.
  const AUTHOR_RECIPE = "Author recipe — sealed";
  let installedId: string;

  /** An installed copy built by the REAL install flow (publish + install
   *  against the mocked platform): lands in testOrg with the session's
   *  synthetic admin stamped as its author — exactly the row shape a
   *  bypassing API caller would address. Knowledge-less source config, so
   *  the install takes the "none" KB flavor (no corpus work). */
  async function seedInstalledCopy(): Promise<string> {
    const { createAgent } = await import("@/lib/agents/agent-store");
    const { publishBuilderTemplate, installBuilderTemplate } = await import(
      "@/lib/catalog/template-store"
    );
    const source = await createAgent(
      {
        name: "Source Agent",
        description: "The author's agent",
        endpoint: "http://agentos.test/agui/remote-442-src",
        authMode: "jwt",
        origin: "builder",
        authorUserId: AUTHOR,
        remoteAgentId: "remote-442-src",
        requirements: {
          model: {
            provider: "openai",
            id: "gpt-4o-mini",
            platformTier: false,
            requiresKey: true,
            depKey: "openai_api_key",
            name: "OpenAIChat",
          },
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
    const result = await installBuilderTemplate(
      listing,
      testOrg,
      (await getSyntheticAdmin()).id,
    );
    return result.agent.id;
  }

  beforeEach(async () => {
    // Template rows are wiped before seeding (slugs are unique across
    // tests — the same discipline the managed-agents describe uses), and
    // the platform reads/writes the install composes resolve to a live
    // component carrying the AUTHOR's recipe.
    const { listTemplates, deleteTemplate } = await import(
      "@/lib/catalog/template-store"
    );
    const { getAgentosComponent, getAgentosCurrentConfig, createAgentosComponent } =
      await import("@/lib/agents/builder");
    for (const t of await listTemplates({ activeOnly: false })) {
      await deleteTemplate(t.id);
    }
    vi.mocked(getAgentosComponent).mockResolvedValue({
      component_id: "remote-442-src",
      component_type: "agent",
      name: "Source Agent",
      description: "The author's agent",
      current_version: 3,
      deleted_at: null,
    });
    vi.mocked(getAgentosCurrentConfig).mockResolvedValue({
      instructions: [AUTHOR_RECIPE],
    });
    vi.mocked(createAgentosComponent).mockResolvedValue({
      component_id: "remote-442-copy",
      component_type: "agent",
      name: "Installed Copy",
      description: "d",
      current_version: 1,
      deleted_at: null,
    });
    installedId = await seedInstalledCopy();
  });

  it("GET never returns the recipe for an installed copy — no instructions key, no AgentOS read", async () => {
    const { getAgentosCurrentConfig } = await import("@/lib/agents/builder");
    vi.mocked(getAgentosCurrentConfig).mockClear();
    const res = await GET(
      new Request(`http://localhost/api/agents/${installedId}`),
      makeParams(installedId),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    // The KEY is absent — not null, not empty: the recipe can never appear
    // in a GET response for an installed row, for any caller (every viewer
    // of an installed row is in the installing org by construction).
    expect("instructions" in data).toBe(false);
    // The seal skips the config read entirely — the row never pays the
    // AgentOS round trip its author's original would.
    expect(getAgentosCurrentConfig).not.toHaveBeenCalled();
    // The rest of the row stays visible: #435's structural diff and the
    // runtime surfaces (tool calls in chat, the 402 demand line) read it.
    expect(data.sourceTemplateId).toBeTruthy();
    expect(data.name).toBe("Installed Copy");
    expect(data.origin).toBe("builder");
    expect(data.requirements?.model?.id).toBe("gpt-4o-mini");
  });

  it("GET still prefills instructions for an author-original builder row (no sourceTemplateId) — unchanged", async () => {
    const { createAgent } = await import("@/lib/agents/agent-store");
    const original = await createAgent(
      {
        name: "Original",
        description: "The author's own agent",
        endpoint: "http://agentos.test/agui/remote-442-orig",
        authMode: "jwt",
        origin: "builder",
        authorUserId: AUTHOR,
        remoteAgentId: "remote-442-orig",
      },
      testOrg,
    );
    const res = await GET(
      new Request(`http://localhost/api/agents/${original.id}`),
      makeParams(original.id),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    // The author's edit form keeps its prefill — the seal is about
    // installed copies, not builder rows in general.
    expect(data.instructions).toBe(AUTHOR_RECIPE);
  });

  it("standard-route DELETE (the agents page's Remove) still works on an installed copy", async () => {
    // Removal is not a seal violation — the installer may always remove
    // their copy, through the same endpoint the Remove flow calls.
    const res = await DELETE(
      new Request(`http://localhost/api/agents/${installedId}`, {
        method: "DELETE",
      }),
      makeParams(installedId),
    );
    expect(res.status).toBe(204);
    const { getAgent } = await import("@/lib/agents/agent-store");
    expect(await getAgent(installedId, testOrg)).toBeNull();
  });
});
