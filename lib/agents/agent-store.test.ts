import { describe, it, expect, beforeEach, afterAll, afterEach, beforeAll, vi } from "vitest";
import {
  listAgents,
  getAgent,
  createAgent,
  updateAgent,
  deleteAgent,
  countAgents,
  createAgentBodySchema,
  updateAgentBodySchema,
  generateAgentId,
  stampAgentComponentVersion,
  toPublicAgent,
  resolveAgentSecret,
} from "./agent-store";
import type { CreateAgentInput } from "./agent-store";
import { runMigrations } from "@/lib/db/migrate";
import { query, withTransaction } from "@/lib/db/pg";
import { useRealPostgres } from "@/lib/db/test-postgres";
import type { AgentEntry } from "./agents.config";

const TEST_ORG = "test-org-id";
const OTHER_ORG = "other-org-id";

// Deterministic 32-byte hex key — all store round-trips in this file run
// with encryption enabled (reads decrypt transparently, so existing
// assertions are unaffected).
const ENCRYPTION_TEST_KEY = "ab".repeat(32);

beforeAll(() => {
  vi.stubEnv("DB_ENCRYPTION_KEY", ENCRYPTION_TEST_KEY);
});

afterAll(() => {
  vi.unstubAllEnvs();
});

const validInput: CreateAgentInput = {
  name: "Test Agent",
  description: "A test agent",
  endpoint: "http://localhost:8000/agent",
  authMode: "none",
};

async function cleanup() {
  for (const a of await listAgents(TEST_ORG, { bypassOrgScope: true })) await deleteAgent(a.id, TEST_ORG, { bypassOrgScope: true });
}

beforeEach(async () => {
  // Ensure the agents table exists (no-op if already created by an earlier
  // test file in this module registry). pg-mem recreates the DB per file
  // because vitest's isolate:true gives each file its own module registry.
  await runMigrations();
  await cleanup();
});

describe("createAgentBodySchema", () => {
  it("accepts a valid body (no id)", () => {
    const result = createAgentBodySchema.safeParse(validInput);
    expect(result.success).toBe(true);
  });

  it("strips `id` if a client sends it (defense-in-depth)", () => {
    const result = createAgentBodySchema.safeParse({ ...validInput, id: "attacker" });
    expect(result.success).toBe(true);
    expect(result.success && "id" in result.data).toBe(false);
  });

  it("rejects non-URL endpoints", () => {
    const result = createAgentBodySchema.safeParse({
      ...validInput,
      endpoint: "not-a-url",
    });
    expect(result.success).toBe(false);
  });

  it("strips unknown fields like the removed `kind` (legacy senders keep working)", () => {
    const result = createAgentBodySchema.safeParse({
      ...validInput,
      kind: "agui",
    });
    expect(result.success).toBe(true);
    expect(result.success && "kind" in result.data).toBe(false);
  });

  it("defaults authMode to 'none' when omitted", () => {
    const result = createAgentBodySchema.safeParse(validInput);
    expect(result.success).toBe(true);
    expect(result.success && result.data.authMode).toBe("none");
  });

  it("accepts authMode 'jwt' with a ≥32-char jwtSecret", () => {
    const result = createAgentBodySchema.safeParse({
      ...validInput,
      authMode: "jwt",
      jwtSecret: "a".repeat(32),
    });
    expect(result.success).toBe(true);
  });

  it("rejects jwtSecret shorter than 32 chars", () => {
    const result = createAgentBodySchema.safeParse({
      ...validInput,
      authMode: "jwt",
      jwtSecret: "short",
    });
    expect(result.success).toBe(false);
  });

  it("rejects invalid authMode", () => {
    const result = createAgentBodySchema.safeParse({
      ...validInput,
      authMode: "oauth",
    });
    expect(result.success).toBe(false);
  });

  it("rejects empty name", () => {
    const result = createAgentBodySchema.safeParse({
      ...validInput,
      name: "",
    });
    expect(result.success).toBe(false);
  });

  it("rejects empty or whitespace-only description", () => {
    expect(
      createAgentBodySchema.safeParse({ ...validInput, description: "" }).success,
    ).toBe(false);
    expect(
      createAgentBodySchema.safeParse({ ...validInput, description: "   " }).success,
    ).toBe(false);
  });

  it("trims description", () => {
    const result = createAgentBodySchema.safeParse({
      ...validInput,
      description: "  padded  ",
    });
    expect(result.success).toBe(true);
    expect(result.success && result.data.description).toBe("padded");
  });
});

describe("updateAgentBodySchema", () => {
  it("accepts a partial body", () => {
    expect(updateAgentBodySchema.safeParse({ name: "Renamed" }).success).toBe(true);
    expect(updateAgentBodySchema.safeParse({ endpoint: "http://x/y" }).success).toBe(true);
    expect(updateAgentBodySchema.safeParse({}).success).toBe(true);
  });

  it("strips `id` if a client sends it", () => {
    const result = updateAgentBodySchema.safeParse({ id: "attacker", name: "X" });
    expect(result.success).toBe(true);
    expect(result.success && "id" in result.data).toBe(false);
  });
});

describe("generateAgentId", () => {
  it("returns a 12-char lowercase hex string", () => {
    const id = generateAgentId();
    expect(id).toMatch(/^[0-9a-f]{12}$/);
    expect(id).toHaveLength(12);
  });

  it("returns distinct ids on repeated calls", () => {
    const ids = new Set(Array.from({ length: 50 }, () => generateAgentId()));
    expect(ids.size).toBe(50);
  });
});

describe("createAgent", () => {
  it("creates an agent with a server-generated id and returns it", async () => {
    const created = await createAgent(validInput, TEST_ORG);
    expect(created.id).toMatch(/^[0-9a-f]{12}$/);
    expect(created.name).toBe("Test Agent");
    expect(created.endpoint).toBe("http://localhost:8000/agent");
    expect(created.orgId).toBe(TEST_ORG);
  });

  it("round-trips the requirements snapshot through the store — including model.requiresKey (zod must not strip undeclared keys)", async () => {
    // This is the test that pins the c44983f class of bug: a zod schema
    // that fails to declare model.requiresKey strips it on BOTH the write
    // (agentRowSchema.parse) and the read (parseRequirements), and every
    // downstream consumer — the run gate's keyless check — sees a legacy
    // snapshot. Assert the full shape survives a write + read.
    const requirements = {
      model: {
        provider: "ollama",
        id: "llama3:8b",
        platformTier: false,
        requiresKey: false,
        depKey: null,
        name: "Ollama",
      },
      tools: [
        {
          name: "web_search",
          requiresKey: null,
          provider: "duckduckgo",
          platformFallback: false,
          credentials: [],
        },
      ],
      connectors: [],
    };
    const created = await createAgent(
      { ...validInput, origin: "builder", requirements },
      TEST_ORG,
    );
    const loaded = await getAgent(created.id, TEST_ORG);
    expect(loaded?.requirements).toEqual(requirements);
  });

  it.each([
    ["azure-openai-chat", "azure_openai_api_key"],
    ["azure-openai-responses", "azure_openai_api_key"],
    ["azure-claude", "azure_foundry_claude_api_key"],
    ["azure-ai-foundry", "azure_api_key"],
  ])("reads a pre-split %s model snapshot with the correct credential requirement", async (provider, depKey) => {
    const created = await createAgent({ ...validInput, origin: "builder" }, TEST_ORG);
    const snapshot = {
      model: { provider, id: "azure-deployment", platformTier: false, depKey: "azure_api_key", name: "AzureModel" },
      tools: [],
      connectors: [],
    };
    await query("UPDATE agents SET requirements = $1 WHERE id = $2 AND org_id = $3",
      [JSON.stringify(snapshot), created.id, TEST_ORG]);
    const loaded = await getAgent(created.id, TEST_ORG);
    expect(loaded?.requirements).toEqual({ ...snapshot, model: { ...snapshot.model, depKey } });
  });

  it("keeps requiresKey absent on read when omitted (no default injected)", async () => {
    // `in` + undefined: a default(true/false) in the schema would make
    // requiresKey PRESENT on the parsed output; the gate's undefined-means-
    // keyed contract requires it to be absent. depKey and name, by
    // contrast, are REQUIRED now — a snapshot without them fails to parse
    // (stale-snapshot fail-closed), it is never silently reshaped.
    const requirements = {
      model: {
        provider: "openai",
        id: "gpt-4o-mini",
        platformTier: true,
        depKey: "openai_api_key",
        name: "OpenAIChat",
      },
      tools: [],
      connectors: [],
    };
    const created = await createAgent(
      { ...validInput, origin: "builder", requirements },
      TEST_ORG,
    );
    const loaded = await getAgent(created.id, TEST_ORG);
    expect(loaded?.requirements).toEqual(requirements);
    expect("requiresKey" in (loaded?.requirements?.model ?? {})).toBe(false);
  });

  it("round-trips the snapshot's knowledge field (zod must not strip it on write OR read)", async () => {
    // THE #235 pin: an undeclared requirementsSchema field is silently
    // stripped on EVERY store write AND read — the run gate's
    // embedding-key demand would be dead code while tests stay green.
    // Write a snapshot WITH knowledge → read it back intact.
    const requirements = {
      model: {
        provider: "openai",
        id: "gpt-4o-mini",
        platformTier: true,
        depKey: "openai_api_key",
        name: "OpenAIChat",
      },
      tools: [],
      connectors: [],
      knowledge: { provider: "openai", model: "text-embedding-3-small" },
    };
    const created = await createAgent(
      { ...validInput, origin: "builder", requirements },
      TEST_ORG,
    );
    const loaded = await getAgent(created.id, TEST_ORG);
    expect(loaded?.requirements).toEqual(requirements);
    expect(loaded?.requirements?.knowledge).toEqual({
      provider: "openai",
      model: "text-embedding-3-small",
    });
  });

  it("keeps knowledge absent on read when the snapshot has none (no default materializes)", async () => {
    // The other half of the #235 pin: presence ⇔ the config references
    // knowledge — a default in the schema would materialize the field on
    // every knowledge-less snapshot and make the run gate 402 agents that
    // need no key.
    const requirements = {
      model: {
        provider: "openai",
        id: "gpt-4o-mini",
        platformTier: true,
        depKey: "openai_api_key",
        name: "OpenAIChat",
      },
      tools: [],
      connectors: [],
    };
    const created = await createAgent(
      { ...validInput, origin: "builder", requirements },
      TEST_ORG,
    );
    const loaded = await getAgent(created.id, TEST_ORG);
    expect(loaded?.requirements).toEqual(requirements);
    expect("knowledge" in (loaded?.requirements ?? {})).toBe(false);
  });

  it("survives an update round-trip with the knowledge field intact (the attach path's write)", async () => {
    // The knowledge routes' attach/detach updates the snapshot via
    // updateAgent — the write-boundary parse must keep the field too.
    const base = {
      model: {
        provider: "openai",
        id: "gpt-4o-mini",
        platformTier: true,
        depKey: "openai_api_key",
        name: "OpenAIChat",
      },
      tools: [],
      connectors: [],
    };
    const created = await createAgent(
      { ...validInput, origin: "builder", requirements: base },
      TEST_ORG,
    );
    const updated = await updateAgent(created.id, {
      requirements: { ...base, knowledge: { provider: "openai", model: "text-embedding-3-small" } },
    }, TEST_ORG);
    expect(updated?.requirements?.knowledge).toEqual({
      provider: "openai",
      model: "text-embedding-3-small",
    });
    // And the detach direction — a patch writing the snapshot WITHOUT
    // knowledge keeps it absent.
    const detached = await updateAgent(created.id, { requirements: base }, TEST_ORG);
    expect(detached?.requirements).toEqual(base);
    expect("knowledge" in (detached?.requirements ?? {})).toBe(false);
  });

  it("fails closed on a pre-door snapshot: the blob fails the schema and reads back as undefined", async () => {
    // THE load-bearing rejection, pinned at the store level: a snapshot
    // written before depKey/name were required (exactly what an upgrade
    // leaves behind) must FAIL to parse — never be silently reshaped into
    // something runnable. The run gate blocks builder agents whose
    // requirements read back undefined, so this test guards the first link
    // of the fail-closed chain; if someone later makes depKey/name
    // optional (or adds a default), this is the test that fails.
    const created = await createAgent({ ...validInput, origin: "builder" }, TEST_ORG);
    await query(
      `UPDATE agents SET requirements = $1 WHERE id = $2`,
      [
        JSON.stringify({
          model: { provider: "openai", id: "gpt-4o-mini", platformTier: true },
          tools: [],
          connectors: [],
        }),
        created.id,
      ],
    );
    const loaded = await getAgent(created.id, TEST_ORG);
    expect(loaded?.requirements).toBeUndefined();
  });

  it("stores authMode and jwtSecret (plaintext available on demand, not on the row mapping)", async () => {
    const created = await createAgent({
      ...validInput,
      authMode: "jwt",
      jwtSecret: "s".repeat(32),
    }, TEST_ORG);
    expect(created.authMode).toBe("jwt");
    // Presence-only mapping: the raw ciphertext rides along, the
    // plaintext resolves on demand.
    expect(created.jwtSecret).toBeUndefined();
    expect(created.jwtSecretStored).toMatch(/^enc:v1:/);
    expect(resolveAgentSecret(created)).toMatchObject({
      status: "set",
      secret: "s".repeat(32),
    });
  });

  it("defaults authMode to 'none' when not specified", async () => {
    const created = await createAgent(validInput, TEST_ORG);
    expect(created.authMode).toBe("none");
    expect(resolveAgentSecret(created).status).toBe("none");
  });

  it("toPublicAgent strips raw secrets, exposes the tri-state", async () => {
    const created = await createAgent({
      ...validInput,
      authMode: "jwt",
      jwtSecret: "s".repeat(32),
    }, TEST_ORG);
    const pub = toPublicAgent(created);
    expect(pub.authMode).toBe("jwt");
    expect(pub.hasJwtSecret).toBe(true);
    expect(pub.jwtSecretStatus).toBe("set");
    expect("jwtSecret" in pub).toBe(false);
    expect("jwtSecretStored" in pub).toBe(false);
  });

  it("stores and retrieves jwtScopes as a comma-separated string", async () => {
    const created = await createAgent({
      ...validInput,
      authMode: "jwt",
      jwtSecret: "s".repeat(32),
      jwtScopes: ["agents:run", "app:superadmin"],
    }, TEST_ORG);
    expect(created.jwtScopes).toEqual(["agents:run", "app:superadmin"]);

    const fetched = await getAgent(created.id, TEST_ORG);
    expect(fetched!.jwtScopes).toEqual(["agents:run", "app:superadmin"]);
  });

  it("toPublicAgent exposes jwtScopes as an array", async () => {
    const created = await createAgent({
      ...validInput,
      authMode: "jwt",
      jwtSecret: "s".repeat(32),
      jwtScopes: ["agents:run"],
    }, TEST_ORG);
    const pub = toPublicAgent(created);
    expect(pub.jwtScopes).toEqual(["agents:run"]);
  });

  it("defaults jwtScopes to undefined when not specified", async () => {
    const created = await createAgent(validInput, TEST_ORG);
    expect(created.jwtScopes).toBeUndefined();
  });

  it("generates distinct ids for two creates in the same org", async () => {
    const a = await createAgent(validInput, TEST_ORG);
    const b = await createAgent({ ...validInput, name: "Second" }, TEST_ORG);
    expect(a.id).not.toBe(b.id);
  });

  it("allows the same name (and same generated id space) across different orgs", async () => {
    // With random ids + composite PK, two orgs each creating an agent
    // never collide — the bug fix for the auth-on → auth-off scenario.
    const a = await createAgent(validInput, TEST_ORG);
    const b = await createAgent(validInput, OTHER_ORG);
    expect(a.id).not.toBe(b.id);
    expect(a.orgId).toBe(TEST_ORG);
    expect(b.orgId).toBe(OTHER_ORG);
  });
});

describe("listAgents", () => {
  it("returns empty array when no agents", async () => {
    expect(await listAgents(TEST_ORG)).toEqual([]);
  });

  it("returns all agents ordered by created_at", async () => {
    await createAgent(validInput, TEST_ORG);
    await createAgent({ ...validInput, name: "Second" }, TEST_ORG);
    const list = await listAgents(TEST_ORG);
    expect(list).toHaveLength(2);
  });

  it("scopes by org_id — other orgs' agents are hidden", async () => {
    await createAgent(validInput, TEST_ORG);
    await createAgent({ ...validInput, name: "Other Org Agent" }, OTHER_ORG);
    const list = await listAgents(TEST_ORG);
    expect(list).toHaveLength(1);
    expect(list[0].orgId).toBe(TEST_ORG);
  });

  it("bypassOrgScope returns all orgs' agents", async () => {
    await createAgent(validInput, TEST_ORG);
    await createAgent({ ...validInput, name: "Other Org Agent" }, OTHER_ORG);
    const list = await listAgents(TEST_ORG, { bypassOrgScope: true });
    expect(list).toHaveLength(2);
  });
});

describe("getAgent", () => {
  it("returns agent by ID", async () => {
    const created = await createAgent(validInput, TEST_ORG);
    const agent = await getAgent(created.id, TEST_ORG);
    expect(agent).not.toBeNull();
    expect(agent!.name).toBe("Test Agent");
  });

  it("returns null for missing ID", async () => {
    expect(await getAgent("nonexistent", TEST_ORG)).toBeNull();
  });

  it("returns null when agent belongs to another org", async () => {
    const created = await createAgent(validInput, OTHER_ORG);
    expect(await getAgent(created.id, TEST_ORG)).toBeNull();
  });

  it("can fetch the same-name agent from each org independently (composite PK)", async () => {
    const a = await createAgent(validInput, TEST_ORG);
    const b = await createAgent(validInput, OTHER_ORG);
    expect(await getAgent(a.id, TEST_ORG)).not.toBeNull();
    expect(await getAgent(b.id, OTHER_ORG)).not.toBeNull();
  });
});

describe("updateAgent", () => {
  it("updates fields and returns the updated agent", async () => {
    const created = await createAgent(validInput, TEST_ORG);
    const updated = await updateAgent(created.id, { name: "Renamed" }, TEST_ORG);
    expect(updated).not.toBeNull();
    expect(updated!.name).toBe("Renamed");
    expect(updated!.endpoint).toBe("http://localhost:8000/agent");
  });

  it("updates endpoint", async () => {
    const created = await createAgent(validInput, TEST_ORG);
    const updated = await updateAgent(created.id, {
      endpoint: "http://localhost:9000/new",
    }, TEST_ORG);
    expect(updated!.endpoint).toBe("http://localhost:9000/new");
  });

  it("returns null for missing agent", async () => {
    expect(await updateAgent("nonexistent", { name: "X" }, TEST_ORG)).toBeNull();
  });

  it("returns null when agent belongs to another org", async () => {
    const created = await createAgent(validInput, OTHER_ORG);
    expect(await updateAgent(created.id, { name: "X" }, TEST_ORG)).toBeNull();
  });

  it("validates merged result", async () => {
    const created = await createAgent(validInput, TEST_ORG);
    await expect(
      updateAgent(created.id, { endpoint: "not-a-url" }, TEST_ORG),
    ).rejects.toThrow();
  });

  it("rejects an empty description on the merged row", async () => {
    const created = await createAgent(validInput, TEST_ORG);
    await expect(
      updateAgent(created.id, { description: "" }, TEST_ORG),
    ).rejects.toThrow();
  });

  it("does not throw on missing id — returns null cleanly", async () => {
    const result = await updateAgent("totally-missing", { name: "X" }, TEST_ORG);
    expect(result).toBeNull();
  });

  it("preserves jwtSecret when patch omits it (blank-preserve)", async () => {
    const secret = "s".repeat(32);
    const created = await createAgent({
      ...validInput,
      authMode: "jwt",
      jwtSecret: secret,
    }, TEST_ORG);
    // Patch name only — jwtSecret not in patch → existing value kept
    const updated = await updateAgent(created.id, { name: "Renamed" }, TEST_ORG);
    expect(updated!.authMode).toBe("jwt");
    expect(resolveAgentSecret(updated!)).toMatchObject({ status: "set", secret });
  });

  it("overwrites jwtSecret when patch provides a new value", async () => {
    const created = await createAgent({
      ...validInput,
      authMode: "jwt",
      jwtSecret: "s".repeat(32),
    }, TEST_ORG);
    const newSecret = "t".repeat(40);
    const updated = await updateAgent(created.id, { jwtSecret: newSecret }, TEST_ORG);
    expect(resolveAgentSecret(updated!)).toMatchObject({ status: "set", secret: newSecret });
  });

  it("updates authMode from none to jwt", async () => {
    const created = await createAgent(validInput, TEST_ORG);
    expect(created.authMode).toBe("none");
    const updated = await updateAgent(created.id, {
      authMode: "jwt",
      jwtSecret: "x".repeat(32),
    }, TEST_ORG);
    expect(updated!.authMode).toBe("jwt");
    expect(resolveAgentSecret(updated!)).toMatchObject({
      status: "set",
      secret: "x".repeat(32),
    });
  });

  it("updates jwtScopes", async () => {
    const created = await createAgent({
      ...validInput,
      authMode: "jwt",
      jwtSecret: "s".repeat(32),
      jwtScopes: ["agents:run"],
    }, TEST_ORG);
    const updated = await updateAgent(created.id, {
      jwtScopes: ["agents:run", "app:superadmin"],
    }, TEST_ORG);
    expect(updated!.jwtScopes).toEqual(["agents:run", "app:superadmin"]);
  });

  it("clears jwtScopes when patch sends an empty array", async () => {
    const created = await createAgent({
      ...validInput,
      authMode: "jwt",
      jwtSecret: "s".repeat(32),
      jwtScopes: ["agents:run", "app:superadmin"],
    }, TEST_ORG);
    expect(created.jwtScopes).toEqual(["agents:run", "app:superadmin"]);
    // Empty array = "remove all scopes" (not blank-preserve like jwtSecret)
    const updated = await updateAgent(created.id, { jwtScopes: [] }, TEST_ORG);
    expect(updated!.jwtScopes).toBeUndefined();
  });
});

describe("deleteAgent", () => {
  it("deletes an agent and returns true", async () => {
    const created = await createAgent(validInput, TEST_ORG);
    expect(await deleteAgent(created.id, TEST_ORG)).toBe(true);
    expect(await getAgent(created.id, TEST_ORG)).toBeNull();
  });

  it("returns false for missing agent", async () => {
    expect(await deleteAgent("nonexistent", TEST_ORG)).toBe(false);
  });

  it("returns false when agent belongs to another org", async () => {
    const created = await createAgent(validInput, OTHER_ORG);
    expect(await deleteAgent(created.id, TEST_ORG)).toBe(false);
  });
});

describe("stampAgentComponentVersion (#446 detection stamp)", () => {
  it("stamps the component version and reads it back on the entry", async () => {
    const created = await createAgent(
      { ...validInput, origin: "builder", remoteAgentId: "comp-stamp-1" },
      TEST_ORG,
    );
    expect(created.componentVersion).toBeUndefined();
    expect(
      await stampAgentComponentVersion(created.id, TEST_ORG, 7),
    ).toBe(true);
    const fresh = await getAgent(created.id, TEST_ORG);
    expect(fresh?.componentVersion).toBe(7);
  });

  it("is the ONLY field it writes — updated_at is untouched (a meta edit must not look like a publish)", async () => {
    const created = await createAgent(
      { ...validInput, origin: "builder", remoteAgentId: "comp-stamp-2" },
      TEST_ORG,
    );
    const before = await getAgent(created.id, TEST_ORG);
    await stampAgentComponentVersion(created.id, TEST_ORG, 3);
    const after = await getAgent(created.id, TEST_ORG);
    expect(after?.updatedAt).toBe(before?.updatedAt);
    expect(after?.name).toBe(before?.name);
  });

  it("is org-scoped — a foreign org's stamp attempt writes nothing", async () => {
    const created = await createAgent(
      { ...validInput, origin: "builder", remoteAgentId: "comp-stamp-3" },
      OTHER_ORG,
    );
    expect(
      await stampAgentComponentVersion(created.id, TEST_ORG, 7),
    ).toBe(false);
    expect((await getAgent(created.id, OTHER_ORG))?.componentVersion).toBeUndefined();
  });

  it("returns false for a missing row", async () => {
    expect(await stampAgentComponentVersion("nonexistent", TEST_ORG, 7)).toBe(
      false,
    );
  });
});

describe("countAgents (live agents — tombstones excluded)", () => {  it("counts manually-added + catalog-installed agents", async () => {
    expect(await countAgents(TEST_ORG)).toBe(0);
    await createAgent(validInput, TEST_ORG);
    expect(await countAgents(TEST_ORG)).toBe(1);
  });

  it("excludes tombstones (deleted templates kept for history)", async () => {
    await createAgent(validInput, TEST_ORG);
    // A tombstone row: catalog install whose template was deleted.
    await query(
      `INSERT INTO agents (id, name, description, endpoint, org_id, auth_mode, source_template_id, template_deleted_at)
       VALUES ('tombstone01', 'Ghost', 'removed', 'http://localhost:8002/agent', $1, 'none', 'tpl-gone', now())`,
      [TEST_ORG],
    );
    expect(await countAgents(TEST_ORG)).toBe(1);
    // but listAgents still surfaces it (sidebar history browsing)
    expect(await listAgents(TEST_ORG)).toHaveLength(2);
  });

  it("scopes by org", async () => {
    await createAgent(validInput, OTHER_ORG);
    expect(await countAgents(TEST_ORG)).toBe(0);
  });
});

describe("jwt secret encryption at rest", () => {
  it("stores jwt_secret as ciphertext and resolves plaintext on demand", async () => {
    const secret = "s".repeat(32);
    const created = await createAgent(
      { ...validInput, authMode: "jwt", jwtSecret: secret },
      TEST_ORG,
    );
    const raw = await query<{ jwt_secret: string }>(
      `SELECT jwt_secret FROM agents WHERE id = $1 AND org_id = $2`,
      [created.id, TEST_ORG],
    );
    expect(raw.rows[0].jwt_secret).toMatch(/^enc:v1:/);
    expect(raw.rows[0].jwt_secret).not.toContain(secret);
    expect(resolveAgentSecret((await getAgent(created.id, TEST_ORG))!)).toMatchObject({
      status: "set",
      secret,
    });
  });

  it("re-encrypts a new secret on update (old ciphertext replaced)", async () => {
    const created = await createAgent(
      { ...validInput, authMode: "jwt", jwtSecret: "s".repeat(32) },
      TEST_ORG,
    );
    const newSecret = "t".repeat(40);
    await updateAgent(created.id, { jwtSecret: newSecret }, TEST_ORG);
    const raw = await query<{ jwt_secret: string }>(
      `SELECT jwt_secret FROM agents WHERE id = $1 AND org_id = $2`,
      [created.id, TEST_ORG],
    );
    expect(raw.rows[0].jwt_secret).toMatch(/^enc:v1:/);
    expect(raw.rows[0].jwt_secret).not.toContain(newSecret);
    expect(resolveAgentSecret((await getAgent(created.id, TEST_ORG))!)).toMatchObject({
      status: "set",
      secret: newSecret,
    });
  });

  it("legacy plaintext rows are still readable (passthrough)", async () => {
    await query(
      `INSERT INTO agents (id, name, description, endpoint, org_id, auth_mode, jwt_secret)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      ["legacyagent01", "Legacy", "raw plaintext row", "http://localhost:8001/agent", TEST_ORG, "jwt", "p".repeat(32)],
    );
    const fetched = await getAgent("legacyagent01", TEST_ORG);
    expect(resolveAgentSecret(fetched!)).toMatchObject({
      status: "set",
      secret: "p".repeat(32),
    });
    expect(toPublicAgent(fetched!).hasJwtSecret).toBe(true);
    expect(toPublicAgent(fetched!).jwtSecretStatus).toBe("set");
  });

  it("resolves plaintext (never raw stored bytes) through the store API", async () => {
    const secret = "leak-check-" + "x".repeat(21);
    const created = await createAgent(
      { ...validInput, authMode: "jwt", jwtSecret: secret },
      TEST_ORG,
    );
    const fetched = (await getAgent(created.id, TEST_ORG))!;
    expect(resolveAgentSecret(fetched).secret).toBe(secret);
    expect(toPublicAgent(fetched)).not.toHaveProperty("jwtSecret");
    expect(toPublicAgent(fetched)).not.toHaveProperty("jwtSecretStored");
  });
});

describe("row mapping is presence-only (no eager decryption)", () => {
  // Decrypt failures used to log from rowToEntry on EVERY list/read —
  // both the noise this file's spies had to mute and wasted work for
  // rows whose secret no consumer of that read ever uses. The mapping
  // must carry the raw stored value untouched and never attempt a
  // decrypt (a decrypt attempt on this garbage ciphertext logs loudly —
  // the spy proves it doesn't happen).
  const GARBAGE = "enc:v1:AAAAAAAAAAAAAAAA:AAAA:AAAAAAAAAAAAAAAAAAAAAA==";

  async function garbageRow() {
    const created = await createAgent(
      { ...validInput, authMode: "jwt", jwtSecret: "s".repeat(32) },
      TEST_ORG,
    );
    await query(
      `UPDATE agents SET jwt_secret = $1 WHERE id = $2 AND org_id = $3`,
      [GARBAGE, created.id, TEST_ORG],
    );
    return created.id;
  }

  it("listAgents/getAgent carry the raw stored value without decrypting", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const id = await garbageRow();
    const listed = (await listAgents(TEST_ORG)).find((a) => a.id === id)!;
    expect(listed.jwtSecret).toBeUndefined();
    expect(listed.jwtSecretStored).toBe(GARBAGE);
    const single = await getAgent(id, TEST_ORG);
    expect(single!.jwtSecret).toBeUndefined();
    expect(single!.jwtSecretStored).toBe(GARBAGE);
    expect(errSpy).not.toHaveBeenCalled();
  });

  it("resolution happens only on demand — and honestly (undecryptable, not secret-less)", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const id = await garbageRow();
    const entry = (await getAgent(id, TEST_ORG))!;
    const resolved = resolveAgentSecret(entry);
    expect(resolved.status).toBe("undecryptable");
    expect(resolved.secret).toBeUndefined();
    // The honest public tri-state: presence is TRUE (a secret IS stored)
    // — it is the status that tells the admin it can't be decrypted.
    const pub = toPublicAgent(entry);
    expect(pub.jwtSecretStatus).toBe("undecryptable");
    expect(pub.hasJwtSecret).toBe(true);
    expect(errSpy).toHaveBeenCalledTimes(1);
  });

  it("logs an undecryptable secret once per process, not per list load", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const id = await garbageRow();
    // Three independent reads (fresh entry objects each time — the shape
    // of repeated list loads) must produce exactly ONE log line.
    for (let i = 0; i < 3; i++) {
      const entry = (await getAgent(id, TEST_ORG))!;
      expect(resolveAgentSecret(entry).status).toBe("undecryptable");
    }
    const calls = errSpy.mock.calls.filter((c) =>
      c.some(
        (a) =>
          typeof a === "object" &&
          a !== null &&
          "agentId" in a &&
          a.agentId === id,
      ),
    );
    expect(calls).toHaveLength(1);
  });
});

describe("resolveAgentSecret tri-state", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("none — nothing stored", async () => {
    const created = await createAgent(validInput, TEST_ORG);
    expect(resolveAgentSecret(created)).toEqual({ status: "none" });
  });

  it("set — healthy ciphertext decrypts on demand and memoizes onto the entry", async () => {
    const created = await createAgent(
      { ...validInput, authMode: "jwt", jwtSecret: "s".repeat(32) },
      TEST_ORG,
    );
    expect(created.jwtSecret).toBeUndefined();
    const first = resolveAgentSecret(created);
    expect(first.status).toBe("set");
    expect(first.secret).toBe("s".repeat(32));
    // The memoization lands on the entry, so a second resolution of the
    // SAME object reports the same plaintext.
    expect(resolveAgentSecret(created)).toMatchObject({
      status: "set",
      secret: "s".repeat(32),
    });
  });

  it("set — legacy plaintext (no enc:v1: prefix) passes through without a key", async () => {
    await query(
      `INSERT INTO agents (id, name, description, endpoint, org_id, auth_mode, jwt_secret)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      ["legacytri01", "Legacy", "raw plaintext row", "http://localhost:8001/agent", TEST_ORG, "jwt", "p".repeat(32)],
    );
    const fetched = await getAgent("legacytri01", TEST_ORG);
    expect(resolveAgentSecret(fetched!)).toMatchObject({
      status: "set",
      secret: "p".repeat(32),
    });
  });

  it("undecryptable — an already-resolved plaintext wins over the stored copy", async () => {
    // The registry's template/builder overrides ride `jwtSecret`; the
    // resolver must honor that material instead of decrypting (or
    // failing on) the row copy beneath it.
    const created = await createAgent(
      { ...validInput, authMode: "jwt", jwtSecret: "s".repeat(32) },
      TEST_ORG,
    );
    await query(
      `UPDATE agents SET jwt_secret = 'enc:v1:AAAAAAAAAAAAAAAA:AAAA:AAAAAAAAAAAAAAAAAAAAAA==' WHERE id = $1 AND org_id = $2`,
      [created.id, TEST_ORG],
    );
    const entry = (await getAgent(created.id, TEST_ORG))!;
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(
      resolveAgentSecret({ ...entry, jwtSecret: "override-secret-material" }),
    ).toMatchObject({ status: "set", secret: "override-secret-material" });
    expect(errSpy).not.toHaveBeenCalled();
  });
});

describe("jwt secret preservation on update (undecryptable ciphertext)", () => {
  // Each test spies on console.error (decrypt failures are expected and
  // loud). Restore in afterEach so a failing assertion can't leak the
  // mock into the rest of the file.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("preserves UNDECRYPTABLE stored ciphertext byte-for-byte when the patch omits jwtSecret", async () => {
    // SECURITY rule: test the bypass attempt. The old behavior wrote NULL
    // whenever the merged row had no USABLE secret — and rowToEntry
    // degrades an undecryptable ciphertext to secret-less — so an
    // unrelated edit (a rename) silently DESTROYED the stored ciphertext
    // (key rotation / backup mismatch), unrecoverable even after the key
    // is restored. The fixture below never decrypts under the test key,
    // so under the old behavior this assertion fails: the column would
    // read NULL instead of the preserved bytes.
    vi.spyOn(console, "error").mockImplementation(() => {});
    const created = await createAgent(
      { ...validInput, authMode: "jwt", jwtSecret: "s".repeat(32) },
      TEST_ORG,
    );
    const GARBAGE = "enc:v1:AAAAAAAAAAAAAAAA:AAAA:AAAAAAAAAAAAAAAAAAAAAA==";
    await query(
      `UPDATE agents SET jwt_secret = $1 WHERE id = $2 AND org_id = $3`,
      [GARBAGE, created.id, TEST_ORG],
    );

    const updated = await updateAgent(created.id, { name: "Renamed" }, TEST_ORG);
    expect(updated?.name).toBe("Renamed");

    // Byte-for-byte preserved — NOT nulled, NOT re-encrypted.
    const raw = await query<{ jwt_secret: string | null }>(
      `SELECT jwt_secret FROM agents WHERE id = $1 AND org_id = $2`,
      [created.id, TEST_ORG],
    );
    expect(raw.rows[0].jwt_secret).toBe(GARBAGE);
    // The read-path contract is now HONEST: the row does not degrade to
    // secret-less — it surfaces "undecryptable" (a secret exists but
    // can't be recovered), never mistaking a broken secret for a
    // deliberate absence.
    const fetched = (await getAgent(created.id, TEST_ORG))!;
    expect(resolveAgentSecret(fetched)).toMatchObject({ status: "undecryptable" });
    const pub = toPublicAgent(fetched);
    expect(pub.jwtSecretStatus).toBe("undecryptable");
    expect(pub.hasJwtSecret).toBe(true);
  });

  it("preserves undecryptable ciphertext under bypassOrgScope too", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const created = await createAgent(
      { ...validInput, authMode: "jwt", jwtSecret: "s".repeat(32) },
      TEST_ORG,
    );
    const GARBAGE = "enc:v1:BBBBBBBBBBBBBBBB:BBBB:BBBBBBBBBBBBBBBBBBBBBB==";
    await query(
      `UPDATE agents SET jwt_secret = $1 WHERE id = $2 AND org_id = $3`,
      [GARBAGE, created.id, TEST_ORG],
    );

    const updated = await updateAgent(
      created.id,
      { description: "Admin-side edit" },
      OTHER_ORG,
      { bypassOrgScope: true },
    );
    expect(updated?.description).toBe("Admin-side edit");

    const raw = await query<{ jwt_secret: string | null }>(
      `SELECT jwt_secret FROM agents WHERE id = $1`,
      [created.id],
    );
    expect(raw.rows[0].jwt_secret).toBe(GARBAGE);
  });

  it("a patch supplying a new secret REPLACES undecryptable ciphertext (recovery path)", async () => {
    // Preservation must not be a trap: entering a fresh secret is the
    // documented recovery from an undecryptable row, and it must win.
    vi.spyOn(console, "error").mockImplementation(() => {});
    const created = await createAgent(
      { ...validInput, authMode: "jwt", jwtSecret: "s".repeat(32) },
      TEST_ORG,
    );
    await query(
      `UPDATE agents SET jwt_secret = 'enc:v1:AAAAAAAAAAAAAAAA:AAAA:AAAAAAAAAAAAAAAAAAAAAA==' WHERE id = $1 AND org_id = $2`,
      [created.id, TEST_ORG],
    );
    const newSecret = "t".repeat(32);
    const updated = await updateAgent(created.id, { jwtSecret: newSecret }, TEST_ORG);
    expect(resolveAgentSecret(updated!)).toMatchObject({ status: "set", secret: newSecret });
    expect(resolveAgentSecret((await getAgent(created.id, TEST_ORG))!)).toMatchObject({
      status: "set",
      secret: newSecret,
    });
  });
});

describe("updateAgent concurrency (real Postgres)", () => {
  // pg-mem has no row locking, so only real Postgres can prove that
  // updateAgent's SELECT ... FOR UPDATE is a real serialization point
  // (same shape as the updateTemplate tests these are ported from).
  it("serializes concurrent renames of the same agent — both survive (real Postgres)", async (ctx) => {
    const restore = await useRealPostgres();
    if (!restore) {
      ctx.skip(); // Docker-less local environment only; CI must never skip
      return;
    }
    try {
      // The container persists across this file's real-PG tests (and
      // beforeEach's cleanup runs against pg-mem, not here) — clear the
      // table this test touches.
      await query(`DELETE FROM agents`);
      const created = await createAgent(
        { ...validInput, authMode: "jwt", jwtSecret: "s".repeat(32) },
        TEST_ORG,
      );

      // Hold the agent row's lock from OUTSIDE both renames so each one's
      // read-merge-write QUEUES behind it. Under the fix each call blocks
      // at its SELECT ... FOR UPDATE and reads only after the previous
      // writer committed — both resolve (no 55P03 lock-timeout failure)
      // and the final row is one complete serialized write, with the
      // stored secret intact. NOTE: for two same-field renames this is a
      // concurrency smoke test, not a lost-update detector — two unlocked
      // renames of the SAME name field happen to converge, and the secret
      // both writers carry decrypts identically. The test that actually
      // fails without the FOR UPDATE (stale write-back clobbers a
      // DIFFERENT field's fresh value) is the rename + secret re-save
      // case below.
      let pending!: Promise<(AgentEntry | null)[]>;
      await withTransaction(async (holder) => {
        await holder.query(
          `SELECT id FROM agents WHERE id = $1 AND org_id = $2 FOR UPDATE`,
          [created.id, TEST_ORG],
        );
        pending = Promise.all([
          updateAgent(created.id, { name: "Rename One" }, TEST_ORG),
          updateAgent(created.id, { name: "Rename Two" }, TEST_ORG),
        ]);
        // Give both updates time to reach their lock wait, then release
        // the holder (COMMIT) — from here the updates proceed one at a
        // time, the second merging over the first's committed row.
        await new Promise((resolve) => setTimeout(resolve, 150));
      });

      const [one, two] = await pending;
      expect(one).not.toBeNull();
      expect(two).not.toBeNull();
      const after = await getAgent(created.id, TEST_ORG);
      expect(after?.name === "Rename One" || after?.name === "Rename Two").toBe(true);
      // THE assertion: the renames' write-backs didn't clobber the stored
      // secret with stale pre-read bytes.
      expect(resolveAgentSecret(after!)).toMatchObject({
        status: "set",
        secret: "s".repeat(32),
      });
    } finally {
      restore();
    }
  });

  it("serializes a concurrent rename + secret re-save — both survive (real Postgres)", async (ctx) => {
    const restore = await useRealPostgres();
    if (!restore) {
      ctx.skip(); // Docker-less local environment only; CI must never skip
      return;
    }
    try {
      await query(`DELETE FROM agents`);
      const created = await createAgent(
        { ...validInput, authMode: "jwt", jwtSecret: "s".repeat(32) },
        TEST_ORG,
      );

      // Hold the agent row's lock from OUTSIDE both updates so each one's
      // read-merge-write QUEUES behind it. Under the fix each call blocks
      // at its SELECT ... FOR UPDATE and reads only after the previous
      // writer committed. (Unserialized, both calls read the ORIGINAL row
      // before either write — the rename's write-back then carries the
      // stale pre-save secret bytes and the just-saved secret is silently
      // destroyed.)
      let pending!: Promise<(AgentEntry | null)[]>;
      await withTransaction(async (holder) => {
        await holder.query(
          `SELECT id FROM agents WHERE id = $1 AND org_id = $2 FOR UPDATE`,
          [created.id, TEST_ORG],
        );
        pending = Promise.all([
          updateAgent(created.id, { name: "Renamed" }, TEST_ORG),
          updateAgent(created.id, { jwtSecret: "t".repeat(32) }, TEST_ORG),
        ]);
        await new Promise((resolve) => setTimeout(resolve, 150));
      });

      const [renamed, secreted] = await pending;
      expect(renamed).not.toBeNull();
      expect(secreted).not.toBeNull();
      // THE assertion: both concurrent edits landed — the rename AND the
      // new secret decrypt (the rename didn't carry back the old secret).
      const after = await getAgent(created.id, TEST_ORG);
      expect(after?.name).toBe("Renamed");
      expect(resolveAgentSecret(after!)).toMatchObject({
        status: "set",
        secret: "t".repeat(32),
      });
    } finally {
      restore();
    }
  });

  it("the agents row lock is a real serialization point: a competing FOR UPDATE waits, then times out (real Postgres)", async (ctx) => {
    const restore = await useRealPostgres();
    if (!restore) {
      ctx.skip(); // Docker-less local environment only; CI must never skip
      return;
    }
    try {
      await query(`DELETE FROM agents`);
      const created = await createAgent(validInput, TEST_ORG);
      // tx1 takes updateAgent's lock and holds it; tx2 — the same shape of
      // statement the update runs — must block on that row. Proves FOR
      // UPDATE genuinely conflicts across connections (pg-mem has no
      // locking, so only real Postgres can answer this).
      await withTransaction(async (holder) => {
        await holder.query(
          `SELECT id FROM agents WHERE id = $1 AND org_id = $2 FOR UPDATE`,
          [created.id, TEST_ORG],
        );
        await expect(
          withTransaction(async (competing) => {
            // Transaction-local so nothing outlives this tx.
            await competing.query(`SET LOCAL lock_timeout = '250ms'`);
            await competing.query(
              `SELECT id FROM agents WHERE id = $1 AND org_id = $2 FOR UPDATE`,
              [created.id, TEST_ORG],
            );
          }),
        ).rejects.toMatchObject({ code: "55P03" }); // lock_not_available
      });
    } finally {
      restore();
    }
  });
});
