import { addApprovedMcpServer, removeApprovedMcpServer } from "@/lib/connectors/approved-mcp";
import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from "vitest";

// AGENTOS env must be set before lib/config/agentos (imported by
// lib/catalog/template-store for builderEndpoint) is evaluated.
vi.hoisted(() => {
  process.env.AGENTOS_BASE_URL = "http://agentos.test";
  process.env.AGENTOS_JWT_SECRET = "b".repeat(64);
});

// The builder-origin install flow's service seam is mocked; every DB
// write runs REAL against pg-mem. The passthrough keeps the pure helpers
// (knowledgeRefOf, AGENTOS_USER_SCOPE, AgentosError) real.
const builderMocks = vi.hoisted(() => ({
  getComponent: vi.fn(),
  getCurrentConfig: vi.fn(),
  updateConfig: vi.fn(),
  fetchModels: vi.fn(),
  fetchToolFns: vi.fn(),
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
    updateAgentosConfig: (...a: unknown[]) => builderMocks.updateConfig(...a),
    fetchAgentosModels: (...a: unknown[]) => builderMocks.fetchModels(...a),
    fetchBuilderTools: (...a: unknown[]) => builderMocks.fetchToolFns(...a),
    fetchKnowledgeConfig: (...a: unknown[]) => builderMocks.fetchKnowledgeConfig(...a),
    fetchKnowledgeList: (...a: unknown[]) => builderMocks.fetchKnowledgeList(...a),
    createAgentosComponent: (...a: unknown[]) => builderMocks.createComponent(...a),
    deleteAgentosComponent: (...a: unknown[]) => builderMocks.deleteComponent(...a),
    copyKnowledgeCorpus: (...a: unknown[]) => builderMocks.copyCorpus(...a),
    deleteKnowledgeCorpus: (...a: unknown[]) => builderMocks.deleteCorpus(...a),
  };
});

import {
  listTemplates,
  getTemplate,
  getTemplateBySlug,
  getTemplatesByIds,
  createTemplate,
  updateTemplate,
  deleteTemplate,
  createTemplateBodySchema,
  updateTemplateBodySchema,
  toPublicTemplate,
  countTemplateInstalls,
  findInstalledAgentId,
  installTemplate,
  getRunUsage,
  annotateAgentTemplateState,
  computeBuilderUpdatePreview,
  builderPublishBodySchema,
  deriveTemplateSlug,
  publishBuilderTemplate,
  unpublishBuilderTemplate,
  unpublishListingForDeletedSourceAgent,
  updateBuilderTemplate,
  getBuilderTemplateBySourceAgentId,
  canUnpublish,
  toPublicBuilderListing,
  installBuilderTemplate,
  getBuilderListingKnowledgeState,
  BuilderSourceUnavailableError,
  applyBuilderInstallSync,
  syncRequirementsSnapshot,
} from "./template-store";
import { toPublicAgent, resolveAgentSecret } from "@/lib/agents/agent-store";
import { publishKnowledgeRefDiff } from "@/lib/agents/kb-attachment";
import type { AgentEntry, AgentRequirements } from "@/lib/agents/agents.config";
import {
  createKnowledgeBase,
  getKnowledgeBase,
  listKnowledgeBases,
  type KbEntry,
} from "@/lib/agents/kb-store";
import { AgentosError } from "@/lib/agents/builder";
import { upsertConnector } from "@/lib/connectors/connector-store";
import { ensurePlatformConnectors } from "@/lib/connectors/platform-sync";

vi.mock("@/lib/connectors/platform-sync", () => ({ ensurePlatformConnectors: vi.fn() }));
import type { CreateTemplateInput, BuilderInstallResult } from "./template-store";
import { TemplateInstallConflictError, TemplateInstallVanishedError } from "./template-store";
import type { AgentTemplate } from "./catalog.config";
import { runMigrations } from "@/lib/db/migrate";
import { query, withTransaction } from "@/lib/db/pg";
import type { PgQueryable } from "@/lib/db/pg";
import { useRealPostgres } from "@/lib/db/test-postgres";
import { createAgent, listAgents, deleteAgent, getAgent } from "@/lib/agents/agent-store";
import type {
  QueryConfigValues,
  QueryResult,
  QueryResultRow,
} from "pg";

// Passthrough wrapper around @/lib/db/pg with two seams:
//   - pgCounters counts withTransaction calls — proof that
//     updateTemplate's read-merge-write runs inside one transaction (the
//     issue-#127 serialization boundary) without reimplementing the runner.
//   - pgScript arms per-test failure injection: `queryScript` scripts
//     module-level query() results/throws by SQL text (the installTemplate
//     lost-race tests), `txFailure` makes ONE matching statement throw
//     inside the transaction client (the deleteTemplate rollback test —
//     which runs against real Postgres, since pg-mem cannot roll back
//     cross-statement mutations). Both default null = full passthrough.
const pgCounters = vi.hoisted(() => ({ withTransaction: 0 }));
const pgScript = vi.hoisted(() => ({
  queryScript: null as null | ((text: string) => unknown),
  txFailure: null as null | { match: string; error: Error },
}));
vi.mock("@/lib/db/pg", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db/pg")>();
  return {
    ...actual,
    query: async <T extends QueryResultRow>(
      text: string,
      values?: unknown[],
    ): Promise<QueryResult<T>> => {
      const scripted = pgScript.queryScript?.(text);
      return scripted !== undefined
        ? (scripted as QueryResult<T>)
        : actual.query<T>(text, values);
    },
    withTransaction: (fn: Parameters<typeof actual.withTransaction>[0]) => {
      pgCounters.withTransaction += 1;
      const failure = pgScript.txFailure;
      if (!failure) return actual.withTransaction(fn);
      // Every statement of the transaction still runs against the real
      // client — only the one whose SQL matches rejects, so the runner's
      // own ROLLBACK (not a stub) is what gets exercised.
      return actual.withTransaction((client) =>
        fn({
          query: async <T extends QueryResultRow>(
            text: string,
            values?: QueryConfigValues<unknown[]>,
          ): Promise<QueryResult<T>> => {
            if (text.includes(failure.match)) throw failure.error;
            return client.query<T>(text, values);
          },
        } as PgQueryable),
      );
    },
  };
});

const TEST_ORG = "test-org-id";
const OTHER_ORG = "other-org-id";

// Deterministic 32-byte hex key — store round-trips run with encryption
// enabled (same convention as agent-store.test.ts).
const ENCRYPTION_TEST_KEY = "ab".repeat(32);

beforeAll(() => {
  vi.stubEnv("DB_ENCRYPTION_KEY", ENCRYPTION_TEST_KEY);
  // Inline test env (never env files): shrink the REAL-Postgres harness
  // pool below the writer count of the hot-row pool-exhaustion test in
  // "updateTemplate concurrency" so the no-pinned-connections invariant is
  // proven deterministically. The harness pool is created lazily on the
  // first useRealPostgres() call, so these are read then; afterAll's
  // unstub keeps a reused vitest worker from leaking them into other files.
  vi.stubEnv("PG_POOL_MAX", "2");
  vi.stubEnv("PG_CONNECT_TIMEOUT", "750");
});

afterAll(() => {
  vi.unstubAllEnvs();
});

const validInput: CreateTemplateInput = {
  name: "Flight Finder",
  slug: "flight-finder",
  tagline: "Find cheap flights",
  description: "Searches live fares across airlines",
  endpoint: "http://localhost:8000/agent",
  authMode: "none",
  sortOrder: 0,
  isActive: true,
};

async function cleanup() {
  // Delete all installed agents (any org) + all templates. No
  // bypassOrgScope needed — agents deletes by id work cross-org via the
  // same helper the agents tests use.
  for (const a of await listAgents(TEST_ORG, { bypassOrgScope: true })) {
    await deleteAgent(a.id, TEST_ORG, { bypassOrgScope: true });
  }
  await query(`DELETE FROM agent_templates`);
  await query(`DELETE FROM knowledge_bases`);
  await query(`DELETE FROM agent_runs`);
  await query(`DELETE FROM thread_metadata`);
}

beforeEach(async () => {
  await runMigrations();
  await cleanup();
  // Reset AFTER setup: runMigrations itself wraps its run in
  // withTransaction, and the counter must count the test's own calls only.
  pgCounters.withTransaction = 0;
  pgScript.queryScript = null;
  pgScript.txFailure = null;
  for (const fn of Object.values(builderMocks)) {
    fn.mockReset();
    // Sensible default so an unexpected service call fails loudly instead
    // of returning undefined mid-test; each test overrides what it needs.
    fn.mockRejectedValue(new AgentosError(502, "no service fixture"));
  }
});

describe("createTemplateBodySchema", () => {
  it("accepts a valid body (no id)", () => {
    const result = createTemplateBodySchema.safeParse(validInput);
    expect(result.success).toBe(true);
  });

  it("strips `id` if a client sends it (defense-in-depth)", () => {
    const result = createTemplateBodySchema.safeParse({ ...validInput, id: "attacker" });
    expect(result.success).toBe(true);
    expect(result.success && "id" in result.data).toBe(false);
  });

  it("rejects slugs with invalid characters", () => {
    const result = createTemplateBodySchema.safeParse({
      ...validInput,
      slug: "Flight Finder!",
    });
    expect(result.success).toBe(false);
  });

  it("rejects multi-line taglines (single-line field — line breaks belong in the description)", () => {
    expect(
      createTemplateBodySchema.safeParse({
        ...validInput,
        tagline: "Line one\nLine two",
      }).success,
    ).toBe(false);
    expect(
      createTemplateBodySchema.safeParse({
        ...validInput,
        tagline: "Line one\r\nLine two",
      }).success,
    ).toBe(false);
    // Multi-line descriptions stay legal (rendered as real breaks).
    expect(
      createTemplateBodySchema.safeParse({
        ...validInput,
        description: "Line one\nLine two",
      }).success,
    ).toBe(true);
  });

  it("rejects non-URL endpoints", () => {
    const result = createTemplateBodySchema.safeParse({
      ...validInput,
      endpoint: "not-a-url",
    });
    expect(result.success).toBe(false);
  });

  it("rejects requiredPlan values outside pro/team", () => {
    const result = createTemplateBodySchema.safeParse({
      ...validInput,
      requiredPlan: "free",
    });
    expect(result.success).toBe(false);
  });

  it("rejects freeDailyQuota < 1 or non-integer", () => {
    expect(
      createTemplateBodySchema.safeParse({ ...validInput, freeDailyQuota: 0 }).success,
    ).toBe(false);
    expect(
      createTemplateBodySchema.safeParse({ ...validInput, freeDailyQuota: 1.5 }).success,
    ).toBe(false);
  });

  it("rejects freeDailyQuota set together with requiredPlan (contradictory)", () => {
    const result = createTemplateBodySchema.safeParse({
      ...validInput,
      requiredPlan: "pro",
      freeDailyQuota: 10,
    });
    expect(result.success).toBe(false);
  });

  it("accepts requiredPlan without a quota", () => {
    const result = createTemplateBodySchema.safeParse({
      ...validInput,
      requiredPlan: "pro",
    });
    expect(result.success).toBe(true);
  });

  it("rejects paidDailyQuota < 1 or non-integer", () => {
    expect(
      createTemplateBodySchema.safeParse({ ...validInput, freeDailyQuota: 10, paidDailyQuota: 0 })
        .success,
    ).toBe(false);
    expect(
      createTemplateBodySchema.safeParse({ ...validInput, freeDailyQuota: 10, paidDailyQuota: 1.5 })
        .success,
    ).toBe(false);
  });

  it("rejects paidDailyQuota on an ungated template without freeDailyQuota (paid can't be worse off than free)", () => {
    expect(
      createTemplateBodySchema.safeParse({ ...validInput, paidDailyQuota: 100 }).success,
    ).toBe(false);
  });

  it("accepts paidDailyQuota alongside freeDailyQuota (per-tier caps)", () => {
    expect(
      createTemplateBodySchema.safeParse({ ...validInput, freeDailyQuota: 10, paidDailyQuota: 100 })
        .success,
    ).toBe(true);
  });

  it("accepts paidDailyQuota alongside requiredPlan (gated templates can cap paid usage)", () => {
    expect(
      createTemplateBodySchema.safeParse({ ...validInput, requiredPlan: "pro", paidDailyQuota: 100 })
        .success,
    ).toBe(true);
  });

  it("rejects paidDailyQuota <= freeDailyQuota (Pro is the higher tier)", () => {
    expect(
      createTemplateBodySchema.safeParse({ ...validInput, freeDailyQuota: 10, paidDailyQuota: 10 })
        .success,
    ).toBe(false);
    expect(
      createTemplateBodySchema.safeParse({ ...validInput, freeDailyQuota: 10, paidDailyQuota: 5 })
        .success,
    ).toBe(false);
  });

  it("rejects jwtSecret shorter than 32 chars", () => {
    const result = createTemplateBodySchema.safeParse({
      ...validInput,
      authMode: "jwt",
      jwtSecret: "short",
    });
    expect(result.success).toBe(false);
  });

  it("rejects empty or whitespace-only tagline/description", () => {
    expect(
      createTemplateBodySchema.safeParse({ ...validInput, tagline: "" }).success,
    ).toBe(false);
    expect(
      createTemplateBodySchema.safeParse({ ...validInput, tagline: "   " }).success,
    ).toBe(false);
    expect(
      createTemplateBodySchema.safeParse({ ...validInput, description: "" }).success,
    ).toBe(false);
    expect(
      createTemplateBodySchema.safeParse({ ...validInput, description: "  " }).success,
    ).toBe(false);
  });

  it("trims tagline/description", () => {
    const result = createTemplateBodySchema.safeParse({
      ...validInput,
      tagline: "  padded  ",
      description: " padded ",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.tagline).toBe("padded");
      expect(result.data.description).toBe("padded");
    }
  });

  it("accepts single-emoji icons across Unicode tricks", () => {
    // Every real emoji is exactly one Intl.Segmenter grapheme cluster —
    // including ZWJ sequences, flags, keycaps, and skin-tone modifiers.
    for (const icon of ["✈️", "👨‍👩‍👧‍👦", "🇹🇷", "1️⃣", "🫱🏻‍🫲🏽", "🏳️‍🌈"]) {
      expect(createTemplateBodySchema.safeParse({ ...validInput, icon }).success).toBe(true);
    }
  });

  it("rejects words and other pure-ASCII icons", () => {
    // The original bug: "hady" passed the old max(16) length cap and
    // rendered as giant text in the card's emoji slot.
    for (const icon of ["hady", "Travel", "a", "", "   ", "<script>"]) {
      expect(createTemplateBodySchema.safeParse({ ...validInput, icon }).success).toBe(false);
    }
  });

  it("rejects multi-emoji and emoji+letter mixes (2+ grapheme clusters)", () => {
    expect(createTemplateBodySchema.safeParse({ ...validInput, icon: "🚀🚀" }).success).toBe(false);
    expect(createTemplateBodySchema.safeParse({ ...validInput, icon: "h🚀" }).success).toBe(false);
  });

  it("trims surrounding whitespace off icons before validating", () => {
    const result = createTemplateBodySchema.safeParse({ ...validInput, icon: " ✈️ " });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.icon).toBe("✈️");
    }
  });
});

describe("updateTemplateBodySchema", () => {
  it("accepts a partial body", () => {
    expect(updateTemplateBodySchema.parse({ name: "Renamed" })).toEqual({ name: "Renamed" });
    expect(updateTemplateBodySchema.safeParse({ isActive: false }).success).toBe(true);
    expect(updateTemplateBodySchema.safeParse({}).success).toBe(true);
  });

  it("rejects an empty tagline/description when present", () => {
    expect(updateTemplateBodySchema.safeParse({ tagline: "" }).success).toBe(false);
    expect(updateTemplateBodySchema.safeParse({ description: "" }).success).toBe(false);
  });

  it("rejects multi-line taglines when present (field-level refine survives .partial())", () => {
    expect(
      updateTemplateBodySchema.safeParse({ tagline: "Line one\nLine two" }).success,
    ).toBe(false);
  });

  it("accepts explicit null on clearable fields", () => {
    const result = updateTemplateBodySchema.safeParse({
      category: null,
      icon: null,
      requiredPlan: null,
      freeDailyQuota: null,
      paidDailyQuota: null,
    });
    expect(result.success).toBe(true);
  });

  it("applies the single-emoji rule to patched icons too", () => {
    expect(updateTemplateBodySchema.safeParse({ icon: "🚀" }).success).toBe(true);
    expect(updateTemplateBodySchema.safeParse({ icon: "hady" }).success).toBe(false);
    expect(updateTemplateBodySchema.safeParse({ icon: "🚀🚀" }).success).toBe(false);
  });

  it("defers paidDailyQuota context rules to merged-row validation when freeDailyQuota is absent", () => {
    // A patch setting only paidDailyQuota can't know the stored free
    // tier — accepted here; updateTemplate re-validates the merged state.
    expect(updateTemplateBodySchema.safeParse({ paidDailyQuota: 100 }).success).toBe(true);
    expect(updateTemplateBodySchema.safeParse({ paidDailyQuota: null }).success).toBe(true);
  });

  it("rejects paidDailyQuota set together with an explicit freeDailyQuota clear on an ungated patch", () => {
    expect(
      updateTemplateBodySchema.safeParse({ paidDailyQuota: 100, freeDailyQuota: null }).success,
    ).toBe(false);
  });

  it("rejects a sub-minimum jwtSecret (write-only — blank means keep, not clear)", () => {
    expect(updateTemplateBodySchema.safeParse({ jwtSecret: "" }).success).toBe(false);
    expect(updateTemplateBodySchema.safeParse({ jwtSecret: "short" }).success).toBe(false);
  });
});

describe("createTemplate / getTemplate / listTemplates", () => {
  it("creates a template with a server-generated id and reads it back", async () => {
    const created = await createTemplate(validInput);
    expect(created.id).toMatch(/^[0-9a-f]{12}$/);
    expect(created.slug).toBe("flight-finder");
    expect(created.tagline).toBe("Find cheap flights");
    expect(created.isActive).toBe(true);
    expect(created.requiredPlan).toBeUndefined();
    expect(created.freeDailyQuota).toBeUndefined();

    const fetched = await getTemplate(created.id);
    expect(fetched?.name).toBe("Flight Finder");
    expect(fetched?.updatedAt).toBe(created.updatedAt);
  });

  it("getTemplateBySlug resolves by slug", async () => {
    const created = await createTemplate(validInput);
    const fetched = await getTemplateBySlug("flight-finder");
    expect(fetched?.id).toBe(created.id);
    expect(await getTemplateBySlug("missing")).toBeNull();
  });

  it("listTemplates({ activeOnly }) filters deactivated templates", async () => {
    const active = await createTemplate(validInput);
    await createTemplate({ ...validInput, slug: "inactive-one", isActive: false });
    const all = await listTemplates({ activeOnly: false });
    expect(all).toHaveLength(2);
    const activeOnly = await listTemplates({ activeOnly: true });
    expect(activeOnly).toHaveLength(1);
    expect(activeOnly[0].id).toBe(active.id);
  });

  it("listTemplates orders by sort_order then created_at", async () => {
    const a = await createTemplate({ ...validInput, slug: "a", sortOrder: 5 });
    const b = await createTemplate({ ...validInput, slug: "b", sortOrder: 1 });
    const c = await createTemplate({ ...validInput, slug: "c", sortOrder: 5 });
    const list = await listTemplates({ activeOnly: false });
    expect(list.map((t) => t.id)).toEqual([b.id, a.id, c.id]);
  });

  it("toPublicTemplate strips jwtSecret, exposes boolean + gates", async () => {
    const created = await createTemplate({
      ...validInput,
      authMode: "jwt",
      jwtSecret: "s".repeat(32),
      requiredPlan: "pro",
    });
    const pub = toPublicTemplate(created);
    expect(pub.hasJwtSecret).toBe(true);
    expect("jwtSecret" in pub).toBe(false);
    expect(pub.requiredPlan).toBe("pro");
  });
});

describe("jwt secret encryption at rest (templates)", () => {
  it("stores jwt_secret as ciphertext and reads back plaintext", async () => {
    const secret = "s".repeat(32);
    const created = await createTemplate({
      ...validInput,
      authMode: "jwt",
      jwtSecret: secret,
    });
    const raw = await query<{ jwt_secret: string }>(
      `SELECT jwt_secret FROM agent_templates WHERE id = $1`,
      [created.id],
    );
    expect(raw.rows[0].jwt_secret).toMatch(/^enc:v1:/);
    expect(raw.rows[0].jwt_secret).not.toContain(secret);
    expect((await getTemplate(created.id))!.jwtSecret).toBe(secret);
  });
});

describe("updateTemplate", () => {
  it("updates fields and returns the updated template", async () => {
    const created = await createTemplate(validInput);
    const updated = await updateTemplate(created.id, { name: "Renamed", tagline: "New tagline" });
    expect(updated?.name).toBe("Renamed");
    expect(updated?.tagline).toBe("New tagline");
    expect(updated?.endpoint).toBe(validInput.endpoint);
  });

  it("returns null for missing template", async () => {
    expect(await updateTemplate("nonexistent", { name: "X" })).toBeNull();
  });

  it("preserves jwtSecret when patch omits it (blank-preserve)", async () => {
    const secret = "s".repeat(32);
    const created = await createTemplate({
      ...validInput,
      authMode: "jwt",
      jwtSecret: secret,
    });
    const updated = await updateTemplate(created.id, { name: "Renamed" });
    expect(updated?.jwtSecret).toBe(secret);
  });

  it("overwrites jwtSecret when patch provides a new value", async () => {
    const created = await createTemplate({
      ...validInput,
      authMode: "jwt",
      jwtSecret: "s".repeat(32),
    });
    const updated = await updateTemplate(created.id, { jwtSecret: "t".repeat(40) });
    expect(updated?.jwtSecret).toBe("t".repeat(40));
  });

  it("preserves UNDECRYPTABLE stored ciphertext byte-for-byte when the patch omits jwtSecret", async () => {
    // SECURITY rule: test the bypass attempt. The old behavior wrote NULL
    // whenever the merged row had no USABLE secret — and rowToTemplate
    // degrades an undecryptable ciphertext to secret-less — so an
    // unrelated edit (a rename) silently DESTROYED the stored ciphertext
    // (key rotation / backup mismatch), unrecoverable even after the
    // key is restored. The fixture below never decrypts under the test
    // key, so under the old behavior this assertion fails: the column
    // would read NULL instead of the preserved bytes.
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const created = await createTemplate({
      ...validInput,
      authMode: "jwt",
      jwtSecret: "s".repeat(32),
    });
    const GARBAGE = "enc:v1:AAAAAAAAAAAAAAAA:AAAA:AAAAAAAAAAAAAAAAAAAAAA==";
    await query(
      `UPDATE agent_templates SET jwt_secret = $1 WHERE id = $2`,
      [GARBAGE, created.id],
    );

    const updated = await updateTemplate(created.id, { name: "Renamed" });
    expect(updated?.name).toBe("Renamed");

    // Byte-for-byte preserved — NOT nulled, NOT re-encrypted.
    const raw = await query<{ jwt_secret: string | null }>(
      `SELECT jwt_secret FROM agent_templates WHERE id = $1`,
      [created.id],
    );
    expect(raw.rows[0].jwt_secret).toBe(GARBAGE);
    // And the read-path contract is unchanged: the row still DEGRADES to
    // secret-less rather than surfacing garbage as a secret.
    expect((await getTemplate(created.id))?.jwtSecret).toBeUndefined();
    errSpy.mockRestore();
  });

  it("a patch supplying a new secret REPLACES undecryptable ciphertext (recovery path)", async () => {
    // Preservation must not be a trap: entering a fresh secret is the
    // documented recovery from an undecryptable row, and it must win.
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const created = await createTemplate({
      ...validInput,
      authMode: "jwt",
      jwtSecret: "s".repeat(32),
    });
    await query(
      `UPDATE agent_templates SET jwt_secret = 'enc:v1:AAAAAAAAAAAAAAAA:AAAA:AAAAAAAAAAAAAAAAAAAAAA==' WHERE id = $1`,
      [created.id],
    );
    const newSecret = "t".repeat(32);
    const updated = await updateTemplate(created.id, { jwtSecret: newSecret });
    expect(updated?.jwtSecret).toBe(newSecret);
    expect((await getTemplate(created.id))?.jwtSecret).toBe(newSecret);
    errSpy.mockRestore();
  });

  it("a patch on a secret-less template still stores NULL (no accidental write)", async () => {
    // The preservation path reads the raw column and writes it back — for
    // a template that never had a secret that must stay NULL, not become
    // some sentinel value.
    const created = await createTemplate(validInput);
    const updated = await updateTemplate(created.id, { name: "Renamed" });
    expect(updated?.jwtSecret).toBeUndefined();
    const raw = await query<{ jwt_secret: string | null }>(
      `SELECT jwt_secret FROM agent_templates WHERE id = $1`,
      [created.id],
    );
    expect(raw.rows[0].jwt_secret).toBeNull();
  });

  it("clears clearable fields on explicit null, preserves on absent", async () => {
    const created = await createTemplate({
      ...validInput,
      category: "travel",
      icon: "✈️",
      requiredPlan: undefined,
      freeDailyQuota: 10,
    });
    // Absent keys preserve.
    const kept = await updateTemplate(created.id, { name: "Still gated quota" });
    expect(kept?.category).toBe("travel");
    expect(kept?.icon).toBe("✈️");
    expect(kept?.freeDailyQuota).toBe(10);
    // Explicit null clears.
    const cleared = await updateTemplate(created.id, {
      category: null,
      icon: null,
      freeDailyQuota: null,
    });
    expect(cleared?.category).toBeUndefined();
    expect(cleared?.icon).toBeUndefined();
    expect(cleared?.freeDailyQuota).toBeUndefined();
  });

  it("validates the merged row (rejection throws)", async () => {
    const created = await createTemplate(validInput);
    await expect(
      updateTemplate(created.id, { endpoint: "not-a-url" }),
    ).rejects.toThrow();
  });

  it("stores, preserves, and clears paidDailyQuota", async () => {
    const created = await createTemplate({
      ...validInput,
      freeDailyQuota: 10,
      paidDailyQuota: 100,
    });
    expect(created.paidDailyQuota).toBe(100);
    // Absent keys preserve.
    const kept = await updateTemplate(created.id, { name: "Renamed" });
    expect(kept?.freeDailyQuota).toBe(10);
    expect(kept?.paidDailyQuota).toBe(100);
    // Explicit null clears only the paid cap.
    const cleared = await updateTemplate(created.id, { paidDailyQuota: null });
    expect(cleared?.paidDailyQuota).toBeUndefined();
    expect(cleared?.freeDailyQuota).toBe(10);
  });

  it("rejects a merged row where paidDailyQuota lacks a free tier on an ungated template", async () => {
    const created = await createTemplate(validInput);
    await expect(
      updateTemplate(created.id, { paidDailyQuota: 100 }),
    ).rejects.toThrow();
  });

  it("rejects an empty tagline on the merged row", async () => {
    const created = await createTemplate(validInput);
    await expect(
      updateTemplate(created.id, { tagline: "" }),
    ).rejects.toThrow();
  });

  it("rejects a merged row where quota + plan gate conflict", async () => {
    const created = await createTemplate({ ...validInput, freeDailyQuota: 10 });
    await expect(
      updateTemplate(created.id, { requiredPlan: "pro" }),
    ).rejects.toThrow();
  });

  it("runs the read-merge-write inside ONE transaction (withTransaction per update)", async () => {
    const created = await createTemplate(validInput);
    const updated = await updateTemplate(created.id, { name: "Renamed" });
    expect(updated?.name).toBe("Renamed");
    expect(pgCounters.withTransaction).toBe(1);
  });
});

describe("updateTemplate concurrency (real Postgres)", () => {
  it("serializes a concurrent rename + secret re-save — both survive (real Postgres)", async (ctx) => {
    const restore = await useRealPostgres();
    if (!restore) {
      ctx.skip(); // Docker-less local environment only; CI must never skip
      return;
    }
    try {
      // The container persists across this file's tests (beforeEach's
      // cleanup runs against pg-mem, not here) — clear the table so
      // validInput's unique slug is free.
      await query(`DELETE FROM agent_templates`);
      const created = await createTemplate({
        ...validInput,
        authMode: "jwt",
        jwtSecret: "s".repeat(32),
      });

      // Hold the template row's lock from OUTSIDE both updates so each
      // one's read-merge-write QUEUES behind it. Under the fix each call
      // blocks at its SELECT ... FOR UPDATE and reads only after the
      // previous writer committed. (Unserialized, both calls read the
      // ORIGINAL row before either write — the rename's write-back then
      // carries the stale pre-save secret bytes and the just-saved secret
      // is silently destroyed.)
      let pending!: Promise<(AgentTemplate | null)[]>;
      await withTransaction(async (holder) => {
        await holder.query(
          `SELECT id FROM agent_templates WHERE id = $1 FOR UPDATE`,
          [created.id],
        );
        pending = Promise.all([
          updateTemplate(created.id, { name: "Renamed" }),
          updateTemplate(created.id, { jwtSecret: "t".repeat(32) }),
        ]);
        // Give both updates time to reach their lock wait, then release
        // the holder (COMMIT) — from here the updates proceed one at a
        // time, the second merging over the first's committed row.
        await new Promise((resolve) => setTimeout(resolve, 150));
      });

      const [renamed, secreted] = await pending;
      expect(renamed).not.toBeNull();
      expect(secreted).not.toBeNull();
      // THE assertion: both concurrent edits landed — the rename AND the
      // new secret decrypt (the rename didn't carry back the old secret).
      const after = await getTemplate(created.id);
      expect(after?.name).toBe("Renamed");
      expect(after?.jwtSecret).toBe("t".repeat(32));
    } finally {
      restore();
    }
  });

  it("the template row lock is a real serialization point: a competing FOR UPDATE waits, then times out (real Postgres)", async (ctx) => {
    const restore = await useRealPostgres();
    if (!restore) {
      ctx.skip();
      return;
    }
    try {
      await query(`DELETE FROM agent_templates`);
      const created = await createTemplate(validInput);
      // tx1 takes updateTemplate's lock and holds it; tx2 — the same
      // shape of statement the update runs — must block on that row.
      // Proves FOR UPDATE genuinely conflicts across connections (pg-mem
      // has no locking, so only real Postgres can answer this).
      await withTransaction(async (holder) => {
        await holder.query(
          `SELECT id FROM agent_templates WHERE id = $1 FOR UPDATE`,
          [created.id],
        );
        await expect(
          withTransaction(async (competing) => {
            // Transaction-local so nothing outlives this tx.
            await competing.query(`SET LOCAL lock_timeout = '250ms'`);
            await competing.query(
              `SELECT id FROM agent_templates WHERE id = $1 FOR UPDATE`,
              [created.id],
            );
          }),
        ).rejects.toMatchObject({ code: "55P03" }); // lock_not_available
      });
    } finally {
      restore();
    }
  });

  it("more concurrent same-row writers than PG_POOL_MAX all complete — blocked writers queue in-process, never pinning a pool connection (real Postgres)", async (ctx) => {
    const restore = await useRealPostgres();
    if (!restore) {
      ctx.skip(); // Docker-less local environment only; CI must never skip
      return;
    }
    try {
      await query(`DELETE FROM agent_templates`);
      const created = await createTemplate(validInput);
      // 4x the shrunken harness pool (PG_POOL_MAX=2, stubbed in beforeAll).
      const WRITERS = 8;

      let pending!: Promise<(AgentTemplate | null)[]>;
      await withTransaction(async (holder) => {
        await holder.query(
          `SELECT id FROM agent_templates WHERE id = $1 FOR UPDATE`,
          [created.id],
        );
        pending = Promise.all(
          Array.from({ length: WRITERS }, (_, i) =>
            updateTemplate(created.id, { name: `Writer ${i}` }),
          ),
        );
        // Hold the row lock LONGER than PG_CONNECT_TIMEOUT (750ms, also
        // stubbed in beforeAll). Without the per-key semaphore, every
        // writer opens its transaction up front: 2 connections get
        // granted and immediately block on the row lock, so the other 6
        // time out waiting for a connection before the holder commits at
        // 1.5s. With the semaphore (acquired BEFORE the transaction), a
        // writer only touches the pool once admitted, a connection is
        // always free for it — all 8 complete.
        await new Promise((resolve) => setTimeout(resolve, 1500));
      });

      const results = await pending;
      // THE assertion: no writer timed out waiting for a connection —
      // every one of the 8 writers (pool max 2) committed its update.
      expect(results).toHaveLength(WRITERS);
      expect(results.every((r) => r !== null)).toBe(true);
      const after = await getTemplate(created.id);
      expect(after?.name).toMatch(/^Writer \d$/);
    } finally {
      restore();
    }
  }, 30_000);
});

describe("deleteTemplate transactional invariant (real Postgres)", () => {
  it("an error between the DELETE and the tombstone UPDATE rolls BOTH back — no half-deleted state (real Postgres)", async (ctx) => {
    const restore = await useRealPostgres();
    if (!restore) {
      ctx.skip(); // Docker-less local environment only; CI must never skip
      return;
    }
    try {
      // The container persists across this file's real-PG tests (and
      // beforeEach's cleanup runs against pg-mem) — clear what this test
      // touches so its slug and org are free.
      await query(`DELETE FROM agent_templates`);
      await query(`DELETE FROM agents WHERE org_id = $1`, [TEST_ORG]);
      const template = await createTemplate(validInput);
      const { agent } = await installTemplate(template, TEST_ORG);

      // Make the tombstone UPDATE throw AFTER the template DELETE has
      // succeeded — the exact mid-transaction window the one-transaction
      // comment guards against. (pg-mem can't roll back cross-statement
      // mutations, so this invariant is only provable on real Postgres.)
      pgScript.txFailure = {
        match: "template_deleted_at",
        error: new Error("tombstone update failed"),
      };
      try {
        await expect(deleteTemplate(template.id)).rejects.toThrow(
          "tombstone update failed",
        );
      } finally {
        pgScript.txFailure = null;
      }

      // THE assertion: nothing half-applied. The template row survived the
      // rollback (the delete was undone), and the installed copy carries
      // NO tombstone — still live and runnable, not a ghost "Removed" copy
      // referencing a template that no longer exists.
      expect(await getTemplate(template.id)).not.toBeNull();
      const after = await query<{ template_deleted_at: Date | string | null }>(
        `SELECT template_deleted_at FROM agents WHERE id = $1`,
        [agent.id],
      );
      expect(after.rows[0]?.template_deleted_at).toBeNull();
    } finally {
      restore();
    }
  });
});

describe("deleteTemplate + countTemplateInstalls", () => {
  it("deletes a template and returns true; false when missing", async () => {
    const created = await createTemplate(validInput);
    expect(await deleteTemplate(created.id)).toBe(true);
    expect(await getTemplate(created.id)).toBeNull();
    expect(await deleteTemplate("nonexistent")).toBe(false);
  });

  it("countTemplateInstalls counts installed copies across orgs", async () => {
    const created = await createTemplate(validInput);
    expect(await countTemplateInstalls(created.id)).toBe(0);
    await installTemplate(created, TEST_ORG);
    await installTemplate(created, OTHER_ORG);
    expect(await countTemplateInstalls(created.id)).toBe(2);
  });

  it("deleting a template tombstones installed copies (listed, not runnable)", async () => {
    const created = await createTemplate(validInput);
    const { agent } = await installTemplate(created, TEST_ORG);
    await deleteTemplate(created.id);
    // The row survives as a tombstone — still listed so past
    // conversations remain browsable.
    const agents = await listAgents(TEST_ORG);
    expect(agents).toHaveLength(1);
    expect(agents[0].id).toBe(agent.id);
    expect(agents[0].sourceTemplateId).toBe(created.id);
    expect(agents[0].templateRemovedAt).toBeTruthy();
    // And the public shape keeps the flag too.
    const pub = toPublicAgent(agents[0]);
    expect(pub.templateRemovedAt).toBeTruthy();
    expect("endpoint" in pub).toBe(false);
  });

  it("getTemplatesByIds resolves a batch and omits missing ids", async () => {
    const a = await createTemplate({ ...validInput, slug: "a" });
    const b = await createTemplate({ ...validInput, slug: "b" });
    const found = await getTemplatesByIds([a.id, b.id, "missing-id"]);
    expect(found).toHaveLength(2);
    expect(found.map((t) => t.id).sort()).toEqual([a.id, b.id].sort());
    expect(await getTemplatesByIds([])).toEqual([]);
  });
});

describe("installTemplate (idempotent upsert)", () => {
  it("creates an agent stamped with source_template_id + copied config", async () => {
    const template = await createTemplate({
      ...validInput,
      authMode: "jwt",
      jwtSecret: "s".repeat(32),
      jwtScopes: ["agents:run"],
    });
    const result = await installTemplate(template, TEST_ORG);
    expect(result.installed).toBe(true);
    expect(result.updated).toBe(false);
    expect(result.agent.id).toMatch(/^[0-9a-f]{12}$/);
    expect(result.agent.name).toBe(template.name);
    expect(result.agent.endpoint).toBe(template.endpoint);
    expect(result.agent.authMode).toBe("jwt");
    expect(resolveAgentSecret(result.agent)).toMatchObject({
      status: "set",
      secret: "s".repeat(32),
    });
    expect(result.agent.jwtScopes).toEqual(["agents:run"]);
    expect(result.agent.sourceTemplateId).toBe(template.id);
    expect(result.agent.installedTemplateUpdatedAt).toBe(template.updatedAt);

    // Scoped to the installing org only.
    expect(await listAgents(OTHER_ORG)).toHaveLength(0);
  });

  it("re-install re-syncs config onto the SAME agent row (id preserved)", async () => {
    const template = await createTemplate(validInput);
    const first = await installTemplate(template, TEST_ORG);
    const originalId = first.agent.id;

    // Curator fixes the endpoint + rotates the secret.
    const updatedTemplate = await updateTemplate(template.id, {
      endpoint: "http://localhost:9000/agent",
      jwtSecret: "rotated".padEnd(32, "x"),
    });

    const second = await installTemplate(updatedTemplate!, TEST_ORG);
    expect(second.installed).toBe(false);
    expect(second.updated).toBe(true);
    expect(second.agent.id).toBe(originalId);
    expect(second.agent.endpoint).toBe("http://localhost:9000/agent");
    expect(resolveAgentSecret(second.agent)).toMatchObject({
      status: "set",
      secret: "rotated".padEnd(32, "x"),
    });
    expect(await listAgents(TEST_ORG)).toHaveLength(1);
  });

  it("re-sync with an UNDECRYPTABLE template jwt_secret preserves the agent's existing secret", async () => {
    // Template created WITH a secret; the template row's ciphertext is
    // then corrupted (key rotation / backup mismatch). rowToTemplate
    // downgrades that to secret-less — but the re-sync must not null the
    // agent row's previously-synced working secret (the tombstone
    // fallback would lose its auth).
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const template = await createTemplate({
      ...validInput,
      authMode: "jwt",
      jwtSecret: "s".repeat(32),
    });
    const first = await installTemplate(template, TEST_ORG);
    expect(resolveAgentSecret(first.agent)).toMatchObject({
      status: "set",
      secret: "s".repeat(32),
    });

    await query(
      `UPDATE agent_templates SET jwt_secret = 'enc:v1:AAAAAAAAAAAAAAAA:AAAA:AAAAAAAAAAAAAAAAAAAAAA==' WHERE id = $1`,
      [template.id],
    );
    const reread = await getTemplate(template.id);
    expect(reread?.jwtSecret).toBeUndefined();

    const second = await installTemplate(reread!, TEST_ORG);
    expect(second.installed).toBe(false);
    expect(resolveAgentSecret(second.agent)).toMatchObject({
      status: "set",
      secret: "s".repeat(32),
    });
    expect(second.agent.authMode).toBe("jwt");
    errSpy.mockRestore();
  });

  it("re-install with no template change reports updated: false", async () => {
    const template = await createTemplate(validInput);
    await installTemplate(template, TEST_ORG);
    const again = await installTemplate(template, TEST_ORG);
    expect(again.installed).toBe(false);
    expect(again.updated).toBe(false);
  });

  it("installs into different orgs produce distinct agent rows", async () => {
    const template = await createTemplate(validInput);
    const a = await installTemplate(template, TEST_ORG);
    const b = await installTemplate(template, OTHER_ORG);
    expect(a.agent.id).not.toBe(b.agent.id);
    expect(await findInstalledAgentId(template.id, TEST_ORG)).toBe(a.agent.id);
    expect(await findInstalledAgentId(template.id, OTHER_ORG)).toBe(b.agent.id);
    expect(await findInstalledAgentId("missing-template", TEST_ORG)).toBeNull();
  });

  it("two concurrent installs of the same template produce exactly ONE agent row", async () => {
    // The find-then-insert race: both calls observe "not installed", both
    // INSERT. Migration 0015's partial unique index makes the second
    // INSERT fail with 23505; the loser falls back to re-syncing the
    // winner's row. The invariant holds regardless of which call wins:
    // one row, and both results point at it.
    const template = await createTemplate(validInput);
    const [a, b] = await Promise.all([
      installTemplate(template, TEST_ORG),
      installTemplate(template, TEST_ORG),
    ]);
    const rows = await listAgents(TEST_ORG);
    expect(rows).toHaveLength(1);
    expect(new Set([a.agent.id, b.agent.id]).size).toBe(1);
    expect(await findInstalledAgentId(template.id, TEST_ORG)).toBe(a.agent.id);
  });

  it("loses-race fallback: the first winner lookup misses, the RETRY sees the winner and re-syncs it", async () => {
    const template = await createTemplate(validInput);
    const winner = await installTemplate(template, TEST_ORG);
    // The race, replayed against the committed winner: the loser's initial
    // lookup misses (its snapshot predates the winner's commit), the INSERT
    // hits migration 0015's unique index (23505), the FIRST fallback lookup
    // misses AGAIN (same stale snapshot) — and the retry, a fresh read,
    // finally sees the winner. Script: lookups 1-2 miss, lookup 3 hits;
    // every INSERT raises the unique violation.
    let lookups = 0;
    pgScript.queryScript = (text) => {
      if (text.startsWith("INSERT INTO agents")) {
        throw Object.assign(
          new Error('duplicate key value violates unique constraint "agents_org_template_uniq"'),
          { code: "23505" },
        );
      }
      if (text.includes("source_template_id = $2")) {
        lookups += 1;
        return lookups < 3 ? { rows: [] } : { rows: [{ id: winner.agent.id }] };
      }
      return undefined;
    };
    try {
      const result = await installTemplate(template, TEST_ORG);
      expect(lookups).toBe(3); // initial miss + fallback miss + retry hit
      expect(result.installed).toBe(false);
      expect(result.agent.id).toBe(winner.agent.id);
    } finally {
      pgScript.queryScript = null;
    }
    // Still exactly one row — the loser joined the winner, no duplicate.
    expect(await listAgents(TEST_ORG)).toHaveLength(1);
  });

  it("loses-race fallback: a winner that stays invisible to BOTH lookups surfaces as a typed conflict, not the raw 23505", async () => {
    const template = await createTemplate(validInput);
    // The pathological visibility race: the 23505 PROVES the winner's row
    // is committed, yet it never becomes visible to the loser's reads —
    // the first fallback lookup AND its retry both miss. This used to
    // rethrow the raw 23505, which the route's catch-all turned into a
    // bare 500.
    pgScript.queryScript = (text) => {
      if (text.startsWith("INSERT INTO agents")) {
        throw Object.assign(
          new Error('duplicate key value violates unique constraint "agents_org_template_uniq"'),
          { code: "23505" },
        );
      }
      if (text.includes("source_template_id = $2")) return { rows: [] };
      return undefined;
    };
    try {
      await expect(installTemplate(template, TEST_ORG)).rejects.toBeInstanceOf(
        TemplateInstallConflictError,
      );
    } finally {
      pgScript.queryScript = null;
    }
    // No half-installed row either: the INSERT failed and no fallback ran.
    expect(await listAgents(TEST_ORG)).toHaveLength(0);
  });

  it("re-sync: the installed row vanishing mid-call surfaces as a typed error, not a 500", async () => {
    const template = await createTemplate(validInput);
    const { agent } = await installTemplate(template, TEST_ORG);
    // The lookup that produced existingId saw the row; its org then deleted
    // the agent before the re-sync's reads (nothing holds the row). Script:
    // the lookup still hands back the now-stale id; everything downstream
    // runs against the real DB where the row is gone. This used to blow up
    // on a non-null assertion — getAgent returned null, the route's
    // catch-all turned the missing agent into a bare 500.
    await deleteAgent(agent.id, TEST_ORG, { bypassOrgScope: true });
    pgScript.queryScript = (text) => {
      if (text.includes("source_template_id = $2")) {
        return { rows: [{ id: agent.id }] };
      }
      return undefined;
    };
    try {
      await expect(installTemplate(template, TEST_ORG)).rejects.toBeInstanceOf(
        TemplateInstallVanishedError,
      );
    } finally {
      pgScript.queryScript = null;
    }
  });

  it("fresh install: the just-created row vanishing before the final read surfaces as the same typed error", async () => {
    const template = await createTemplate(validInput);
    // The row the fresh-INSERT path creates is unprotected after commit:
    // its org can delete it between the INSERT's commit and the path's
    // final read (nothing holds the row). Script: the lookup misses for
    // real (fresh path) and the INSERT lands for real, but the final
    // read sees the row gone. This used to blow up on a non-null
    // assertion — getAgent returned null, the route's catch-all turned
    // the missing agent into a bare 500.
    pgScript.queryScript = (text) => {
      if (text.includes("id = $1 AND org_id = $2")) return { rows: [] };
      return undefined;
    };
    try {
      await expect(installTemplate(template, TEST_ORG)).rejects.toBeInstanceOf(
        TemplateInstallVanishedError,
      );
    } finally {
      pgScript.queryScript = null;
    }
    // The INSERT itself landed — the vanish is post-commit, so a retry
    // finds the row and takes the plain re-sync path.
    expect(await listAgents(TEST_ORG)).toHaveLength(1);
  });

  it("loses-race fallback: the winner's row vanishing mid-call surfaces as the same typed error", async () => {
    const template = await createTemplate(validInput);
    const winner = await installTemplate(template, TEST_ORG);
    await deleteAgent(winner.agent.id, TEST_ORG, { bypassOrgScope: true });
    // The full race, replayed with the winner's row already deleted: the
    // loser's initial lookup misses (lookups 1), the INSERT raises the
    // unique violation, and the first fallback lookup returns the now-stale
    // winner id (lookups 2 — enough for the `??` to short-circuit, so the
    // retry lookup never runs). The re-sync's reads then find nothing.
    // Used to 500.
    let lookups = 0;
    pgScript.queryScript = (text) => {
      if (text.startsWith("INSERT INTO agents")) {
        throw Object.assign(
          new Error('duplicate key value violates unique constraint "agents_org_template_uniq"'),
          { code: "23505" },
        );
      }
      if (text.includes("source_template_id = $2")) {
        lookups += 1;
        return lookups === 1
          ? { rows: [] }
          : { rows: [{ id: winner.agent.id }] };
      }
      return undefined;
    };
    try {
      await expect(installTemplate(template, TEST_ORG)).rejects.toBeInstanceOf(
        TemplateInstallVanishedError,
      );
      expect(lookups).toBe(2);
    } finally {
      pgScript.queryScript = null;
    }
  });

  it("the partial unique index blocks duplicates at the DB level but not manual agents", async () => {
    const template = await createTemplate(validInput);
    await installTemplate(template, TEST_ORG);

    // A second installed copy for the same (org, template) is rejected.
    await expect(
      query(
        `INSERT INTO agents (id, name, description, endpoint, org_id, auth_mode, source_template_id)
         VALUES ('ffffffffffff', 'Dup', 'd', 'http://localhost:8000/agent', $1, 'none', $2)`,
        [TEST_ORG, template.id],
      ),
    ).rejects.toMatchObject({ code: "23505" });

    // The index is PARTIAL: manually-created agents (NULL
    // source_template_id) can share an org freely — NULLs are distinct.
    await expect(
      query(
        `INSERT INTO agents (id, name, description, endpoint, org_id, auth_mode)
         VALUES ('aaaaaaaaaaaa', 'Manual A', 'd', 'http://localhost:8000/agent', $1, 'none')`,
        [TEST_ORG],
      ),
    ).resolves.toBeTruthy();
    await expect(
      query(
        `INSERT INTO agents (id, name, description, endpoint, org_id, auth_mode)
         VALUES ('bbbbbbbbbbbb', 'Manual B', 'd', 'http://localhost:8000/agent', $1, 'none')`,
        [TEST_ORG],
      ),
    ).resolves.toBeTruthy();
  });
});

describe("annotateAgentTemplateState (curator-state chips)", () => {
  it("copies the live template's requiredPlan onto managed agents", async () => {
    const template = await createTemplate({
      ...validInput,
      slug: "gated-live",
      requiredPlan: "pro",
    });
    const { agent } = await installTemplate(template, TEST_ORG);
    const [pub] = await annotateAgentTemplateState(
      await listAgents(TEST_ORG),
    );
    expect(pub.id).toBe(agent.id);
    expect(pub.templateRequiredPlan).toBe("pro");
  });

  it("stamps the live template's tagline/description onto managed agents (display copy propagates, no re-install)", async () => {
    const template = await createTemplate({
      ...validInput,
      slug: "copy-live",
      tagline: "Live tagline",
      description: "Live description",
    });
    const { agent } = await installTemplate(template, TEST_ORG);
    const [pub] = await annotateAgentTemplateState(
      await listAgents(TEST_ORG),
    );
    expect(pub.id).toBe(agent.id);
    expect(pub.templateTagline).toBe("Live tagline");
    expect(pub.templateDescription).toBe("Live description");
  });

  it("stamps live copy on paused (deactivated-template) agents too — the template row still exists", async () => {
    const template = await createTemplate({
      ...validInput,
      slug: "copy-paused",
      tagline: "Paused tagline",
      description: "Paused description",
      icon: "⏸️",
      isActive: false,
    });
    await installTemplate(template, TEST_ORG);
    const [pub] = await annotateAgentTemplateState(
      await listAgents(TEST_ORG),
    );
    expect(pub.templateUnpublished).toBe(true);
    expect(pub.templateTagline).toBe("Paused tagline");
    expect(pub.templateDescription).toBe("Paused description");
    expect(pub.templateIcon).toBe("⏸️");
  });

  it("stamps the live template's icon onto managed agents (sidebar avatar glyph)", async () => {
    const template = await createTemplate({
      ...validInput,
      slug: "icon-live",
      icon: "✈️",
    });
    const { agent } = await installTemplate(template, TEST_ORG);
    const [pub] = await annotateAgentTemplateState(
      await listAgents(TEST_ORG),
    );
    expect(pub.id).toBe(agent.id);
    expect(pub.templateIcon).toBe("✈️");
  });

  it("omits templateIcon when the template has none — clients fall back to the first-letter placeholder", async () => {
    const template = await createTemplate({
      ...validInput,
      slug: "icon-less",
    });
    await installTemplate(template, TEST_ORG);
    const [pub] = await annotateAgentTemplateState(
      await listAgents(TEST_ORG),
    );
    expect(pub.templateIcon).toBeUndefined();
  });

  it("manual agents carry no templateIcon — nothing to annotate", async () => {
    await createAgent(
      {
        name: "Manual",
        description: "Hand-added agent",
        endpoint: "http://localhost:8000/agent",
        authMode: "none",
      },
      TEST_ORG,
    );
    const [pub] = await annotateAgentTemplateState(
      await listAgents(TEST_ORG),
    );
    expect(pub.sourceTemplateId).toBeUndefined();
    expect(pub.templateIcon).toBeUndefined();
  });

  it("omits templateRequiredPlan for ungated templates", async () => {
    const template = await createTemplate({ ...validInput, slug: "ungated" });
    await installTemplate(template, TEST_ORG);
    const [pub] = await annotateAgentTemplateState(
      await listAgents(TEST_ORG),
    );
    expect(pub.templateRequiredPlan).toBeUndefined();
    expect(pub.templateUnpublished).toBeUndefined();
  });

  it("flags deactivated templates as unpublished (annotations ride along; the UI's chip precedence decides)", async () => {
    const template = await createTemplate({
      ...validInput,
      slug: "paused-gated",
      requiredPlan: "team",
      isActive: false,
    });
    await installTemplate(template, TEST_ORG);
    const [pub] = await annotateAgentTemplateState(
      await listAgents(TEST_ORG),
    );
    expect(pub.templateUnpublished).toBe(true);
    expect(pub.templateRequiredPlan).toBe("team");
  });

  it("tombstoned agents carry no annotations — Removed wins", async () => {
    const template = await createTemplate({
      ...validInput,
      slug: "tombstoned",
      requiredPlan: "pro",
    });
    await installTemplate(template, TEST_ORG);
    await deleteTemplate(template.id);
    const [pub] = await annotateAgentTemplateState(
      await listAgents(TEST_ORG),
    );
    expect(pub.templateRemovedAt).toBeTruthy();
    expect(pub.templateRequiredPlan).toBeUndefined();
    expect(pub.templateUnpublished).toBeUndefined();
  });

  it("tombstoned agents carry no live copy — the install-time row snapshot stands", async () => {
    const template = await createTemplate({
      ...validInput,
      slug: "copy-tombstoned",
      tagline: "Gone tagline",
      description: "Gone description",
      icon: "🧳",
    });
    await installTemplate(template, TEST_ORG);
    await deleteTemplate(template.id);
    const [pub] = await annotateAgentTemplateState(
      await listAgents(TEST_ORG),
    );
    expect(pub.templateRemovedAt).toBeTruthy();
    expect(pub.templateTagline).toBeUndefined();
    expect(pub.templateDescription).toBeUndefined();
    expect(pub.templateIcon).toBeUndefined();
  });
});

describe("annotateAgentTemplateState — the builder sync badge (#434, version rule #446)", () => {
  const INSTALLER = "installer-user-1";
  const AUTHOR = "author-user-1";
  const T0 = new Date("2026-12-01T00:00:00Z");
  const T1 = new Date("2026-12-02T00:00:00Z");

  const sourceRequirements: AgentRequirements = {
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

  const sourceConfig: Record<string, unknown> = {
    id: "comp-src-1",
    name: "Source Agent",
    model: { id: "gpt-4o-mini", name: "OpenAIChat" },
    instructions: ["Be helpful."],
    add_history_to_context: true,
    num_history_runs: 10,
  };

  /** Simulate the author publishing a new config version (#446): the
   *  source's component-version stamp moves — the badge's comparison
   *  target. `updated_at` is deliberately untouched unless a test also
   *  simulates the meta side of a real PATCH. */
  async function publishSourceVersion(sourceId: string, version: number) {
    await query(`UPDATE agents SET component_version = $1 WHERE id = $2`, [
      version,
      sourceId,
    ]);
  }

  async function seedBuilderInstall(): Promise<{
    sourceId: string;
    listing: AgentTemplate;
  }> {
    // The author's builder agent lives in THEIR org; the listing tracks it;
    // the install puts the owned copy in TEST_ORG. The install records the
    // source component's current version (the mock's 3) as the copy's
    // starting point.
    const source = await createAgent(
      {
        name: "Source Agent",
        description: "The author's agent",
        endpoint: "http://agentos.test/agui/comp-src-1",
        authMode: "jwt",
        origin: "builder",
        authorUserId: AUTHOR,
        remoteAgentId: "comp-src-1",
        requirements: sourceRequirements,
      },
      OTHER_ORG,
    );
    await query(`UPDATE agents SET updated_at = $1 WHERE id = $2`, [
      T0,
      source.id,
    ]);
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: source.id,
      authorUserId: AUTHOR,
      authorOrgId: OTHER_ORG,
      card: { name: "Weather Pro", tagline: "Live forecasts", description: "Forecasts by city" },
    });
    builderMocks.getComponent.mockResolvedValue({
      id: "comp-src-1",
      component_id: "comp-src-1",
      component_type: "agent",
      name: "Source Agent",
      current_version: 3,
      deleted_at: null,
    });
    builderMocks.getCurrentConfig.mockResolvedValue(sourceConfig);
    builderMocks.createComponent.mockResolvedValue({
      id: "comp-new",
      component_id: "comp-new",
      component_type: "agent",
      name: "Weather Pro",
      current_version: 1,
      deleted_at: null,
    });
    builderMocks.deleteComponent.mockResolvedValue(undefined);
    builderMocks.deleteCorpus.mockResolvedValue(undefined);
    builderMocks.copyCorpus.mockResolvedValue({ target: "kb-copy-target", copied: 0 });
    builderMocks.fetchKnowledgeList.mockResolvedValue([]);
    await installBuilderTemplate(listing, TEST_ORG, INSTALLER);
    return { sourceId: source.id, listing };
  }

  it("records the source's component version at install — a fresh install never badges on day one", async () => {
    const { sourceId } = await seedBuilderInstall();
    const installs = (await listAgents(TEST_ORG)).filter(
      (a) => a.authorUserId === INSTALLER && a.sourceTemplateId,
    );
    expect(installs).toHaveLength(1);
    // The recorded side: the source component's current_version at the
    // install moment (#446's test 4).
    expect(installs[0].installedSourceVersion).toBe(3);
    // The source side is NOT stamped by the install (only publishes
    // stamp it) and the copy's own component version is (its initial
    // publish).
    expect((await getAgent(sourceId, OTHER_ORG))?.componentVersion).toBeUndefined();
    expect(installs[0].componentVersion).toBe(1);
    const [pub] = await annotateAgentTemplateState(
      await listAgents(TEST_ORG),
    );
    expect(pub.builderUpdateAvailable).toBeUndefined();
  });

  it("badges when the source publishes a config version newer than the recorded one (#446's test 2)", async () => {
    const { sourceId } = await seedBuilderInstall();
    // The author saves config in the builder: a new version publishes…
    await publishSourceVersion(sourceId, 4);
    // …and updated_at moving WITH it is irrelevant to the pin — the
    // version alone decides.
    const [pub] = await annotateAgentTemplateState(
      await listAgents(TEST_ORG),
    );
    expect(pub.builderUpdateAvailable).toBe(true);
  });

  it("a meta-only author edit (updated_at moves, no version published) does NOT badge (#446's test 1 — the regression)", async () => {
    const { sourceId } = await seedBuilderInstall();
    // The #446 bug's exact shape: updateAgent bumps updated_at on every
    // PATCH. A rename/re-description lands here with NO version stamp.
    await query(`UPDATE agents SET updated_at = $1 WHERE id = $2`, [
      T1,
      sourceId,
    ]);
    const [pub] = await annotateAgentTemplateState(
      await listAgents(TEST_ORG),
    );
    expect(pub.builderUpdateAvailable).toBeUndefined();
  });

  it("carries no badge when the source is up to date (recorded == source stamp)", async () => {
    await seedBuilderInstall();
    const pubs = await annotateAgentTemplateState(
      await listAgents(TEST_ORG),
    );
    expect(pubs.filter((p) => p.builderUpdateAvailable)).toHaveLength(0);
  });

  it("backfill-shaped rows carry no badge until the source's first version-tracked publish (#446's test 6)", async () => {
    const { sourceId } = await seedBuilderInstall();
    // Migration 0021's legacy shape: recorded floored to 0, source stamp
    // NULL — no honest comparison until a publish stamps the source.
    await query(
      `UPDATE agents SET installed_source_version = 0 WHERE source_template_id IS NOT NULL`,
    );
    await query(`UPDATE agents SET component_version = NULL WHERE id = $1`, [
      sourceId,
    ]);
    // Pre-migration drift (updated_at way ahead) badges NOTHING — the
    // "no retroactive badges" half of the decision.
    await query(`UPDATE agents SET updated_at = $1 WHERE id = $2`, [
      T1,
      sourceId,
    ]);
    const before = await annotateAgentTemplateState(
      await listAgents(TEST_ORG),
    );
    expect(before.filter((p) => p.builderUpdateAvailable)).toHaveLength(0);
    // The first post-migration publish stamps the source; the floored
    // recorded side compares honestly (0 < 5) and the badge fires.
    await publishSourceVersion(sourceId, 5);
    const [pub] = await annotateAgentTemplateState(
      await listAgents(TEST_ORG),
    );
    expect(pub.builderUpdateAvailable).toBe(true);
  });

  it("carries no badge when the listing is paused — the sync gate refuses paused rows", async () => {
    const { sourceId } = await seedBuilderInstall();
    await publishSourceVersion(sourceId, 4);
    await unpublishBuilderTemplate(sourceId);
    const [pub] = await annotateAgentTemplateState(
      await listAgents(TEST_ORG),
    );
    expect(pub.templateUnpublished).toBe(true);
    expect(pub.builderUpdateAvailable).toBeUndefined();
  });

  it("carries no badge when the source agent is gone — no comparison to offer", async () => {
    const { sourceId } = await seedBuilderInstall();
    await publishSourceVersion(sourceId, 4);
    await deleteAgent(sourceId, OTHER_ORG);
    const [pub] = await annotateAgentTemplateState(
      await listAgents(TEST_ORG),
    );
    expect(pub.builderUpdateAvailable).toBeUndefined();
  });

  it("carries no badge for the author's own builder agents or platform installs", async () => {
    await seedBuilderInstall();
    await createAgent(
      {
        name: "Own Builder",
        description: "The caller's builder agent",
        endpoint: "http://agentos.test/agui/comp-own-1",
        authMode: "jwt",
        origin: "builder",
        authorUserId: INSTALLER,
        remoteAgentId: "comp-own-1",
        requirements: sourceRequirements,
      },
      TEST_ORG,
    );
    const template = await createTemplate({
      ...validInput,
      slug: "platform-live",
    });
    await installTemplate(template, TEST_ORG);
    const pubs = await annotateAgentTemplateState(await listAgents(TEST_ORG));
    const badges = pubs.filter((p) => p.builderUpdateAvailable);
    // Exactly the builder install (still up to date — no badge either),
    // nothing else.
    expect(badges).toHaveLength(0);
  });

  it("detection stays batched and local — the annotate call performs no AgentOS reads", async () => {
    const { sourceId } = await seedBuilderInstall();
    await publishSourceVersion(sourceId, 4);
    // The install's own service reads are done; annotate must not make
    // any of its own (the badge is computed from the two local stamps).
    builderMocks.getComponent.mockClear();
    builderMocks.getCurrentConfig.mockClear();
    const [pub] = await annotateAgentTemplateState(
      await listAgents(TEST_ORG),
    );
    expect(pub.builderUpdateAvailable).toBe(true);
    expect(builderMocks.getComponent).not.toHaveBeenCalled();
    expect(builderMocks.getCurrentConfig).not.toHaveBeenCalled();
  });

  describe("a KB switch on the source badges its installers (#446's test 3)", () => {
    const KB_CONTRACT = {
      provider: "openai",
      model: "text-embedding-3-small",
    };
    // Same fixtures the sync route's tests use — the shapes
    // deriveRequirementsFromConfig consumes on the attach flow's
    // snapshot re-derivation.
    const MODELS = [
      { provider: "openai", id: "gpt-4o-mini", platform_tier: true, requires_key: true, dep_key: "openai_api_key", name: "OpenAIChat" },
    ];

    async function attachKbToSource(sourceId: string, version: number) {
      // The publish advances the platform version; the post-publish
      // re-read sees it and stamps the row.
      builderMocks.getComponent.mockResolvedValue({
        id: "comp-src-1",
        component_id: "comp-src-1",
        component_type: "agent",
        name: "Source Agent",
        current_version: version,
        deleted_at: null,
      });
      builderMocks.updateConfig.mockResolvedValue(undefined);
      builderMocks.fetchModels.mockResolvedValue(MODELS);
      builderMocks.fetchToolFns.mockResolvedValue([]);
      const source = await getAgent(sourceId, OTHER_ORG);
      const outcome = await publishKnowledgeRefDiff(
        source!,
        source!.remoteAgentId!,
        OTHER_ORG,
        { ref: { name: "kb-kbseed-corpus" }, contract: KB_CONTRACT },
      );
      expect(outcome.ok).toBe(true);
    }

    it("a KB attach publishes a config version, stamps the source, and badges the installers", async () => {
      const { sourceId } = await seedBuilderInstall();
      await attachKbToSource(sourceId, 4);
      // The attach's publish stamped the source's component version…
      expect((await getAgent(sourceId, OTHER_ORG))?.componentVersion).toBe(4);
      // …and the recorded 3 now lags it — the badge fires.
      const [pub] = await annotateAgentTemplateState(
        await listAgents(TEST_ORG),
      );
      expect(pub.builderUpdateAvailable).toBe(true);
      // The source's snapshot froze the attach's contract (the KB switch
      // is a real config change, not just a stamp move).
      expect(
        (await getAgent(sourceId, OTHER_ORG))?.requirements?.knowledge,
      ).toEqual(KB_CONTRACT);
    });

    it("a KB detach publishes too — the stamp keeps advancing (5 after an attach to 4)", async () => {
      const { sourceId } = await seedBuilderInstall();
      await attachKbToSource(sourceId, 4);
      builderMocks.getCurrentConfig.mockResolvedValue({
        ...sourceConfig,
        knowledge: { name: "kb-kbseed-corpus" },
      });
      builderMocks.getComponent.mockResolvedValue({
        id: "comp-src-1",
        component_id: "comp-src-1",
        component_type: "agent",
        name: "Source Agent",
        current_version: 5,
        deleted_at: null,
      });
      const source = await getAgent(sourceId, OTHER_ORG);
      const outcome = await publishKnowledgeRefDiff(
        source!,
        source!.remoteAgentId!,
        OTHER_ORG,
        { ref: null },
      );
      expect(outcome.ok).toBe(true);
      expect((await getAgent(sourceId, OTHER_ORG))?.componentVersion).toBe(5);
      const [pub] = await annotateAgentTemplateState(
        await listAgents(TEST_ORG),
      );
      expect(pub.builderUpdateAvailable).toBe(true);
    });
  });
});

describe("annotateAgentTemplateState — the builder sync preview (#435)", () => {
  const INSTALLER = "installer-user-1";
  const AUTHOR = "author-user-1";
  const T0 = new Date("2026-12-01T00:00:00Z");
  const T1 = new Date("2026-12-02T00:00:00Z");

  const modelOf = (id: string): AgentRequirements["model"] => ({
    provider: "openai",
    id,
    platformTier: true,
    requiresKey: true,
    depKey: "openai_api_key",
    name: "OpenAIChat",
  });

  /** The copy's snapshot at install (the source's, minus knowledge). */
  const installerRequirements: AgentRequirements = {
    model: modelOf("gpt-4o-mini"),
    tools: [
      {
        name: "tavily_search",
        requiresKey: "tavily_api_key",
        provider: "tavily",
        platformFallback: false,
      },
    ],
    connectors: [],
  };

  const sourceConfig: Record<string, unknown> = {
    id: "comp-src-1",
    component_id: "comp-src-1",
    component_type: "agent",
    name: "Source Agent",
    current_version: 3,
    // THE SEAL FIXTURE: instructions live ONLY in the platform config —
    // the preview must never carry this string (asserted below).
    instructions: ["Be helpful."],
  };

  async function seedBuilderInstall(
    sourceRequirements: AgentRequirements,
  ): Promise<{ sourceId: string; listingId: string }> {
    const source = await createAgent(
      {
        name: "Source Agent",
        description: "The author's agent",
        endpoint: "http://agentos.test/agui/comp-src-1",
        authMode: "jwt",
        origin: "builder",
        authorUserId: AUTHOR,
        remoteAgentId: "comp-src-1",
        requirements: sourceRequirements,
      },
      OTHER_ORG,
    );
    await query(`UPDATE agents SET updated_at = $1 WHERE id = $2`, [
      T0,
      source.id,
    ]);
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: source.id,
      authorUserId: AUTHOR,
      authorOrgId: OTHER_ORG,
      card: { name: "Weather Pro", tagline: "Live forecasts", description: "Forecasts by city" },
    });
    builderMocks.getComponent.mockResolvedValue({
      id: "comp-src-1",
      component_id: "comp-src-1",
      component_type: "agent",
      name: "Source Agent",
      current_version: 3,
      deleted_at: null,
    });
    builderMocks.getCurrentConfig.mockResolvedValue(sourceConfig);
    builderMocks.createComponent.mockResolvedValue({
      id: "comp-new",
      component_id: "comp-new",
      component_type: "agent",
      name: "Weather Pro",
      current_version: 1,
      deleted_at: null,
    });
    builderMocks.deleteComponent.mockResolvedValue(undefined);
    builderMocks.deleteCorpus.mockResolvedValue(undefined);
    builderMocks.copyCorpus.mockResolvedValue({ target: "kb-copy-target", copied: 0 });
    builderMocks.fetchKnowledgeList.mockResolvedValue([]);
    builderMocks.fetchKnowledgeConfig.mockResolvedValue({ enabled: false });
    await installBuilderTemplate(listing, TEST_ORG, INSTALLER);
    return { sourceId: source.id, listingId: listing.id };
  }

  /** The author's config publish, as the builder PATCH leaves it: the
   *  next requirements snapshot re-derived onto the row + the new
   *  component version stamped (#446) + the meta-side updated_at bump.
   *  The INSTALLER's copy keeps its install-time snapshot — that
   *  asymmetry is exactly the diff the preview must reveal. */
  async function editSourceAgent(
    sourceId: string,
    requirements: AgentRequirements,
  ): Promise<void> {
    await query(
      `UPDATE agents SET requirements = $1, updated_at = $2, component_version = 4 WHERE id = $3`,
      [JSON.stringify(requirements), T1, sourceId],
    );
  }

  it("carries the structural delta when the author's snapshot moved on", async () => {
    const { sourceId } = await seedBuilderInstall(installerRequirements);
    await editSourceAgent(sourceId, {
      model: modelOf("gpt-5"),
      tools: [
        // Unchanged — never a "new" need even though it demands a key.
        {
          name: "tavily_search",
          requiresKey: "tavily_api_key",
          provider: "tavily",
          platformFallback: false,
        },
        // Added, keyless — no credential need.
        { name: "web_fetch", platformFallback: false },
        // Added, keyed via the legacy single-dep field.
        {
          name: "slate_search",
          requiresKey: "slate_api_key",
          platformFallback: false,
        },
      ],
      connectors: [],
    });
    const [pub] = await annotateAgentTemplateState(await listAgents(TEST_ORG));
    expect(pub.builderUpdateAvailable).toBe(true);
    expect(pub.builderUpdatePreview).toEqual({
      instructionsUpdated: false,
      modelFrom: "gpt-4o-mini",
      modelTo: "gpt-5",
      toolsAdded: ["web_fetch", "slate_search"],
      toolsRemoved: [],
      knowledgeContractChanged: false,
      knowledgeMergeAvailable: false,
      newCredentialNeeds: [
        {
          tool: "slate_search",
          providerLabel: "Slate",
          credentials: [{ depKey: "slate_api_key", label: "API key" }],
        },
      ],
    });
  });

  it("infers instructions updated only when the requirement-visible parts are identical", async () => {
    // A version published with nothing in the snapshot changed — the
    // instructions are the only builder-editable change left.
    const { sourceId: untouchedSource } = await seedBuilderInstall(
      installerRequirements,
    );
    await query(`UPDATE agents SET component_version = 4 WHERE id = $1`, [
      untouchedSource,
    ]);
    const [untouched] = await annotateAgentTemplateState(
      await listAgents(TEST_ORG),
    );
    expect(untouched.builderUpdatePreview?.instructionsUpdated).toBe(true);
    expect(untouched.builderUpdatePreview?.modelFrom).toBeUndefined();
    expect(untouched.builderUpdatePreview?.toolsAdded).toEqual([]);

    // A model change is a known fact — no instructions claim (the
    // delta never guesses what else moved).
    const { sourceId: modelSource } = await seedBuilderInstall(
      installerRequirements,
    );
    await editSourceAgent(modelSource, {
      ...installerRequirements,
      model: modelOf("gpt-5"),
    });
    const pubs = await annotateAgentTemplateState(await listAgents(TEST_ORG));
    const changed = pubs.find(
      (p) => p.builderUpdatePreview?.modelTo === "gpt-5",
    );
    expect(changed?.builderUpdateAvailable).toBe(true);
    expect(changed?.builderUpdatePreview?.instructionsUpdated).toBe(false);
  });

  it("carries no preview when the installer's snapshot is missing — the badge alone fires", async () => {
    const { sourceId } = await seedBuilderInstall(installerRequirements);
    await query(`UPDATE agents SET component_version = 4 WHERE id = $1`, [
      sourceId,
    ]);
    // A stale/legacy row whose blob was dropped by the fail-closed read.
    const installs = (await listAgents(TEST_ORG)).filter(
      (a) => a.authorUserId === INSTALLER && a.sourceTemplateId,
    );
    expect(installs).toHaveLength(1);
    await query(`UPDATE agents SET requirements = NULL WHERE id = $1`, [
      installs[0].id,
    ]);
    const [pub] = await annotateAgentTemplateState(await listAgents(TEST_ORG));
    expect(pub.builderUpdateAvailable).toBe(true);
    expect(pub.builderUpdatePreview).toBeUndefined();
  });

  it("carries no preview when the source's snapshot is unparseable", async () => {
    const { sourceId } = await seedBuilderInstall(installerRequirements);
    // Corrupt the SOURCE's blob directly — valid JSON, wrong shape (the
    // fail-closed parse drops it, same as a legacy blob that predates the
    // schema).
    await query(`UPDATE agents SET requirements = '{"model": "nope"}' WHERE id = $1`, [
      sourceId,
    ]);
    await query(`UPDATE agents SET component_version = 4 WHERE id = $1`, [
      sourceId,
    ]);
    const [pub] = await annotateAgentTemplateState(await listAgents(TEST_ORG));
    expect(pub.builderUpdateAvailable).toBe(true);
    expect(pub.builderUpdatePreview).toBeUndefined();
  });

  it("follows the badge's suppression matrix — no preview up to date, paused or removed", async () => {
    // Up to date: the stamp moved never — nothing to preview.
    await seedBuilderInstall(installerRequirements);
    const none = await annotateAgentTemplateState(await listAgents(TEST_ORG));
    expect(
      none.every((p) => !p.builderUpdateAvailable && !p.builderUpdatePreview),
    ).toBe(true);

    // Paused: the badge is suppressed, the preview with it.
    const paused = await seedBuilderInstall(installerRequirements);
    await editSourceAgent(paused.sourceId, installerRequirements);
    await unpublishBuilderTemplate(paused.sourceId);
    const pausedPubs = await annotateAgentTemplateState(
      await listAgents(TEST_ORG),
    );
    expect(
      pausedPubs.every(
        (p) => !p.builderUpdateAvailable && !p.builderUpdatePreview,
      ),
    ).toBe(true);

    // Tombstoned: Removed wins, the preview with it.
    const removed = await seedBuilderInstall(installerRequirements);
    await editSourceAgent(removed.sourceId, installerRequirements);
    await deleteTemplate(removed.listingId);
    const removedPubs = await annotateAgentTemplateState(
      await listAgents(TEST_ORG),
    );
    expect(
      removedPubs.every(
        (p) => !p.builderUpdateAvailable && !p.builderUpdatePreview,
      ),
    ).toBe(true);
  });

  it("THE SEAL: the preview carries no instruction text and reads no config", async () => {
    builderMocks.getCurrentConfig.mockClear();
    const { sourceId } = await seedBuilderInstall(installerRequirements);
    builderMocks.getCurrentConfig.mockClear();
    await query(`UPDATE agents SET component_version = 4 WHERE id = $1`, [
      sourceId,
    ]);
    const [pub] = await annotateAgentTemplateState(await listAgents(TEST_ORG));
    expect(pub.builderUpdateAvailable).toBe(true);
    const preview = pub.builderUpdatePreview;
    expect(preview).toBeDefined();
    // No instruction text anywhere in the payload…
    expect(JSON.stringify(preview)).not.toContain("Be helpful.");
    // …and no config-content shape: the only instructions field is the
    // boolean flag, and no model/tool/connector entry carries more than
    // the structural keys the dialog renders.
    expect(preview).not.toHaveProperty("instructions");
    expect(Object.keys(preview!)).toEqual([
      "instructionsUpdated",
      "toolsAdded",
      "toolsRemoved",
      "knowledgeContractChanged",
      "knowledgeMergeAvailable",
      "newCredentialNeeds",
    ]);
    // The preview needs no round-trip: the annotate call performed no
    // AgentOS reads (the install's own reads were cleared before it).
    expect(builderMocks.getCurrentConfig).not.toHaveBeenCalled();
  });
});

describe("computeBuilderUpdatePreview — knowledge flag presence-awareness (#435)", () => {
  const baseModel: AgentRequirements["model"] = {
    provider: "openai",
    id: "gpt-4o-mini",
    platformTier: true,
    requiresKey: true,
    depKey: "openai_api_key",
    name: "OpenAIChat",
  };
  const bare: AgentRequirements = {
    model: baseModel,
    tools: [],
    connectors: [],
  };

  it("flags the author's contract differing from the copy's own — presence-aware", () => {
    // Same contract → no flag.
    expect(
      computeBuilderUpdatePreview(
        { ...bare, knowledge: { provider: "openai", model: "text-embedding-3-small" } },
        { ...bare, knowledge: { provider: "openai", model: "text-embedding-3-small" } },
      ).knowledgeContractChanged,
    ).toBe(false);
    // One side has none → flag (the sync keeps the copy's own either way).
    expect(
      computeBuilderUpdatePreview(
        bare,
        { ...bare, knowledge: { provider: "openai", model: "text-embedding-3-small" } },
      ).knowledgeContractChanged,
    ).toBe(true);
    expect(
      computeBuilderUpdatePreview(
        { ...bare, knowledge: { provider: "openai", model: "text-embedding-3-small" } },
        bare,
      ).knowledgeContractChanged,
    ).toBe(true);
    // Neither has one → nothing to flag.
    expect(
      computeBuilderUpdatePreview(bare, bare).knowledgeContractChanged,
    ).toBe(false);
  });

  it("gates the #436 merge checkbox on BOTH sides carrying a contract — presence, not equality", () => {
    const withKnowledge = {
      ...bare,
      knowledge: { provider: "openai", model: "text-embedding-3-small" },
    };
    // Both sides → the checkbox shows (even when the contracts are
    // IDENTICAL — the merge adds documents, it does not change the
    // embedder).
    expect(
      computeBuilderUpdatePreview(withKnowledge, withKnowledge)
        .knowledgeMergeAvailable,
    ).toBe(true);
    // A MISMATCHED pair still shows it — the mismatch is exactly the
    // merge request the sync route refuses with the embedder copy.
    expect(
      computeBuilderUpdatePreview(
        withKnowledge,
        { ...bare, knowledge: { provider: "cohere", model: "embed-english-v3.0" } },
      ).knowledgeMergeAvailable,
    ).toBe(true);
    // Either side without one → no checkbox (no corpus on that side to
    // pull into or from).
    expect(
      computeBuilderUpdatePreview(bare, withKnowledge).knowledgeMergeAvailable,
    ).toBe(false);
    expect(
      computeBuilderUpdatePreview(withKnowledge, bare).knowledgeMergeAvailable,
    ).toBe(false);
    expect(
      computeBuilderUpdatePreview(bare, bare).knowledgeMergeAvailable,
    ).toBe(false);
  });
});

describe("applyBuilderInstallSync (the sync route's local half, #434)", () => {
  it("writes the synced snapshot and the stamp together and bumps updated_at", async () => {
    const agent = await createAgent(
      {
        name: "Owned Copy",
        description: "An owned copy",
        endpoint: "http://agentos.test/agui/comp-sync-1",
        authMode: "jwt",
        origin: "builder",
        authorUserId: "installer-1",
        remoteAgentId: "comp-sync-1",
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
        },
      },
      TEST_ORG,
    );
    const next: AgentRequirements = {
      ...agent.requirements!,
      tools: [
        {
          name: "tavily_search",
          requiresKey: "tavily_api_key",
          provider: "tavily",
          platformFallback: false,
          credentials: [{ depKey: "tavily_api_key", label: "Tavily API Key" }],
        },
      ],
      knowledge: { provider: "openai", model: "text-embedding-3-small" },
    };
    const before = await query<{ updated_at: Date | string }>(
      `SELECT updated_at FROM agents WHERE id = $1`,
      [agent.id],
    );

    const wrote = await applyBuilderInstallSync(
      agent.id,
      TEST_ORG,
      next,
      new Date("2026-12-02T00:00:00Z"),
      9,
    );
    expect(wrote).toBe(true);

    const row = await getAgent(agent.id, TEST_ORG);
    expect(row?.requirements).toEqual(next);
    expect(row?.installedTemplateUpdatedAt).toBe("2026-12-02T00:00:00.000Z");
    // The recorded source version (#446) lands with the snapshot — one
    // write, the silent-ungate hazard can't split them.
    expect(row?.installedSourceVersion).toBe(9);
    // The row's own change marker moved too (a real row write).
    const after = await query<{ updated_at: Date | string }>(
      `SELECT updated_at FROM agents WHERE id = $1`,
      [agent.id],
    );
    expect(
      new Date(after.rows[0]!.updated_at as unknown as string).getTime(),
    ).toBeGreaterThan(
      new Date(before.rows[0]!.updated_at as unknown as string).getTime(),
    );
  });

  it("rejects an unparseable snapshot at the write boundary (never writes an ungated row)", async () => {
    const agent = await createAgent(
      {
        name: "Owned Copy",
        description: "An owned copy",
        endpoint: "http://agentos.test/agui/comp-sync-2",
        authMode: "jwt",
        origin: "builder",
        authorUserId: "installer-1",
        remoteAgentId: "comp-sync-2",
      },
      TEST_ORG,
    );
    const broken = {
      model: { provider: "", id: "", platformTier: true, depKey: null, name: "" },
      tools: [],
      connectors: [],
    } as unknown as AgentRequirements;
    await expect(
      applyBuilderInstallSync(
        agent.id,
        TEST_ORG,
        broken,
        new Date("2026-12-02T00:00:00Z"),
        9,
      ),
    ).rejects.toThrow(/inconsistent/);
    // Nothing landed.
    const row = await getAgent(agent.id, TEST_ORG);
    expect(row?.requirements).toBeUndefined();
    expect(row?.installedTemplateUpdatedAt).toBeUndefined();
    // The recorded stamp never had a value written — the row still
    // carries the column's neutral floor (0), untouched by the rejected
    // write (the "no stamp" state under the NOT NULL column).
    expect(row?.installedSourceVersion).toBe(0);
  });

  it("restores the neutral floor on a null recorded version — the compensating revert's exact-restore shape for a never-versioned row", async () => {
    const agent = await createAgent(
      {
        name: "Owned Copy",
        description: "An owned copy",
        endpoint: "http://agentos.test/agui/comp-sync-3",
        authMode: "jwt",
        origin: "builder",
        authorUserId: "installer-1",
        remoteAgentId: "comp-sync-3",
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
        },
      },
      TEST_ORG,
    );
    await applyBuilderInstallSync(
      agent.id,
      TEST_ORG,
      agent.requirements!,
      new Date("2026-12-02T00:00:00Z"),
      5,
    );
    const wrote = await applyBuilderInstallSync(agent.id, TEST_ORG, null, null, null);
    expect(wrote).toBe(true);
    const row = await getAgent(agent.id, TEST_ORG);
    expect(row?.requirements).toBeUndefined();
    expect(row?.installedTemplateUpdatedAt).toBeUndefined();
    // The revert's exact-restore shape: the prior state of a never-synced
    // row is the neutral floor (0) — the "no stamp" state under the NOT
    // NULL column — so the null restore lands there, not at SQL NULL.
    expect(row?.installedSourceVersion).toBe(0);
  });

  it("returns false when the row vanished mid-call — the route's 404", async () => {
    const agent = await createAgent(
      {
        name: "Owned Copy",
        description: "An owned copy",
        endpoint: "http://agentos.test/agui/comp-sync-4",
        authMode: "jwt",
        origin: "builder",
        authorUserId: "installer-1",
        remoteAgentId: "comp-sync-4",
      },
      TEST_ORG,
    );
    await deleteAgent(agent.id, TEST_ORG);
    const wrote = await applyBuilderInstallSync(
      agent.id,
      TEST_ORG,
      null,
      new Date("2026-12-02T00:00:00Z"),
      null,
    );
    expect(wrote).toBe(false);
  });
});

describe("syncRequirementsSnapshot (the sync's knowledge-resolving snapshot, #434)", () => {
  const authorBase: AgentRequirements = {
    model: {
      provider: "openai",
      id: "gpt-4o-mini",
      platformTier: true,
      requiresKey: true,
      depKey: "openai_api_key",
      name: "OpenAIChat",
    },
    tools: [
      {
        name: "tavily_search",
        requiresKey: "tavily_api_key",
        provider: "tavily",
        platformFallback: false,
        credentials: [{ depKey: "tavily_api_key", label: "Tavily API Key" }],
      },
    ],
    connectors: [{ id: "conn-1", name: "Team MCP" }],
    knowledge: { provider: "openai", model: "text-embedding-3-small" },
  };
  // Deliberately distinct from the author's contract: the assertions below
  // must fail if the author's block were transplanted instead of replaced.
  const installerContract = { provider: "vertex", model: "gemini-embedding-002" };

  it("replaces the author's knowledge contract with the installer's own", () => {
    const next = syncRequirementsSnapshot(authorBase, installerContract);
    expect(next.knowledge).toEqual(installerContract);
    // The discriminator: the author's block must not survive the swap.
    expect(next.knowledge).not.toEqual(authorBase.knowledge);
  });

  it("keeps the author's snapshot byte-identical except the knowledge block (re-attached verbatim)", () => {
    const next = syncRequirementsSnapshot(authorBase, installerContract);
    expect(next.model).toEqual(authorBase.model);
    expect(next.tools).toEqual(authorBase.tools);
    expect(next.connectors).toEqual(authorBase.connectors);
    // The whole shape: the author's snapshot minus knowledge, with the
    // installer's contract re-attached exactly as given.
    expect(next).toEqual({ ...authorBase, knowledge: installerContract });
  });

  it("strips the knowledge block when the installer's config references no corpus", () => {
    const next = syncRequirementsSnapshot(authorBase);
    expect(next.knowledge).toBeUndefined();
    expect(next).toEqual({
      model: authorBase.model,
      tools: authorBase.tools,
      connectors: authorBase.connectors,
    });
  });

  it("rejects an unparseable snapshot at the boundary (never returns an ungated shape)", () => {
    // A connector ref lost its name — the same schema every store read
    // applies; the sync must throw rather than write an ungated row.
    const broken = {
      ...authorBase,
      connectors: [{ id: "conn-1" }],
    } as unknown as AgentRequirements;
    expect(() =>
      syncRequirementsSnapshot(broken, installerContract),
    ).toThrow(/inconsistent/);
  });
});

describe("getRunUsage (rolling 24h window)", () => {
  async function seedRun(opts: {
    threadId: string;
    runId: string;
    userId: string;
    agentId: string;
    orgId?: string;
    ageHours: number;
  }) {
    await query(
      `INSERT INTO thread_metadata (thread_id, agent_id, user_id, org_id)
       VALUES ($1, $2, $3, $4)`,
      [opts.threadId, opts.agentId, opts.userId, opts.orgId ?? TEST_ORG],
    );
    await query(
      `INSERT INTO agent_runs (thread_id, run_id, created_at)
       VALUES ($1, $2, now() - ($3 || ' hours')::interval)`,
      [opts.threadId, opts.runId, String(opts.ageHours)],
    );
  }

  it("counts runs joined via thread_metadata for the user + agent", async () => {
    await seedRun({ threadId: "t1", runId: "r1", userId: "u1", agentId: "a1", ageHours: 1 });
    await seedRun({ threadId: "t2", runId: "r2", userId: "u1", agentId: "a1", ageHours: 2 });
    const usage = await getRunUsage("u1", "a1");
    expect(usage.count).toBe(2);
    expect(usage.oldestAt).not.toBeNull();
  });

  it("excludes other users, other agents, and runs outside the window", async () => {
    await seedRun({ threadId: "t1", runId: "r1", userId: "u1", agentId: "a1", ageHours: 1 });
    // Different user.
    await seedRun({ threadId: "t2", runId: "r2", userId: "u2", agentId: "a1", ageHours: 1 });
    // Different agent.
    await seedRun({ threadId: "t3", runId: "r3", userId: "u1", agentId: "a2", ageHours: 1 });
    // Too old (25h > 24h window).
    await seedRun({ threadId: "t4", runId: "r4", userId: "u1", agentId: "a1", ageHours: 25 });
    const usage = await getRunUsage("u1", "a1");
    expect(usage.count).toBe(1);
  });

  it("returns zero + null oldest when there are no runs", async () => {
    const usage = await getRunUsage("nobody", "nothing");
    expect(usage.count).toBe(0);
    expect(usage.oldestAt).toBeNull();
  });

  it("honors a custom window size", async () => {
    await seedRun({ threadId: "t1", runId: "r1", userId: "u1", agentId: "a1", ageHours: 2 });
    expect((await getRunUsage("u1", "a1", 60 * 60 * 1000)).count).toBe(0);
    expect((await getRunUsage("u1", "a1", 3 * 60 * 60 * 1000)).count).toBe(1);
  });
});

/* ------------------------------------------------------------------------ */
/* Builder-origin listings (migration 0019 — publish core)                   */
/* ------------------------------------------------------------------------ */

describe("deriveTemplateSlug", () => {
  it("lowercases, dashes non-alphanumerics, and trims", () => {
    expect(deriveTemplateSlug("Weather Pro")).toBe("weather-pro");
    expect(deriveTemplateSlug("  Spaced   Out  ")).toBe("spaced-out");
    expect(deriveTemplateSlug("Data_v2!")).toBe("data-v2");
  });

  it("strips diacritics", () => {
    expect(deriveTemplateSlug("Café Planner")).toBe("cafe-planner");
  });

  it("clamps the base so base + widest uniquifier suffix (-25) fits the 64-char cap", () => {
    // The uniquifier appends -2 … -25; the base clamp reserves headroom
    // for the widest one (3 chars), so a long name yields a 61-char base.
    expect(deriveTemplateSlug("a".repeat(80))).toHaveLength(61);
    expect(deriveTemplateSlug(`x ${"b".repeat(70)}`)).toHaveLength(61);
    // A cut landing mid-dash-run leaves no trailing dash.
    expect(deriveTemplateSlug(`${"c".repeat(63)} d`)).not.toMatch(/-$/);
    expect(deriveTemplateSlug(`${"a".repeat(60)}-tail`)).toBe("a".repeat(60));
    // End-to-end invariant: even the widest suffix stays within the cap.
    expect(`${deriveTemplateSlug("a".repeat(80))}-25`).toHaveLength(64);
  });

  it("falls back to 'agent' when nothing legal survives (all-emoji name)", () => {
    expect(deriveTemplateSlug("🚀✨")).toBe("agent");
    expect(deriveTemplateSlug("!!!")).toBe("agent");
  });
});

describe("builderPublishBodySchema", () => {
  const card = {
    name: "Weather Pro",
    tagline: "Live forecasts",
    description: "Forecasts by city",
  };

  it("accepts card copy with an optional icon", () => {
    expect(builderPublishBodySchema.safeParse(card).success).toBe(true);
    expect(builderPublishBodySchema.safeParse({ ...card, icon: "🌦️" }).success).toBe(true);
    expect(builderPublishBodySchema.safeParse({ ...card, icon: null }).success).toBe(true);
  });

  it("keeps the platform shapes' rules (tagline single-line, emoji icon, lengths)", () => {
    expect(builderPublishBodySchema.safeParse({ ...card, tagline: "a\nb" }).success).toBe(false);
    expect(builderPublishBodySchema.safeParse({ ...card, icon: "hady" }).success).toBe(false);
    expect(builderPublishBodySchema.safeParse({ ...card, name: "" }).success).toBe(false);
    expect(builderPublishBodySchema.safeParse({ ...card, description: "  " }).success).toBe(false);
  });

  it("strips platform-model fields (endpoint/auth are not builder listing concepts)", () => {
    const result = builderPublishBodySchema.safeParse({
      ...card,
      endpoint: "http://attacker.example/agent",
      authMode: "jwt",
      jwtSecret: "s".repeat(48),
      requiredPlan: "pro",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect("endpoint" in result.data).toBe(false);
      expect("authMode" in result.data).toBe(false);
      expect("jwtSecret" in result.data).toBe(false);
      expect("requiredPlan" in result.data).toBe(false);
    }
  });
});

describe("publishBuilderTemplate / unpublishBuilderTemplate (builder-origin listings)", () => {
  const AUTHOR = "author-user-1";
  const publishInput = (
    overrides: Partial<Parameters<typeof publishBuilderTemplate>[0]> = {},
  ) => ({
    sourceAgentId: "builder-agent-1",
    authorUserId: AUTHOR,
    authorOrgId: TEST_ORG,
    card: { name: "Weather Pro", tagline: "Live forecasts", description: "Forecasts by city" },
    ...overrides,
  });

  it("creates a builder-origin listing with server-stamped provenance", async () => {
    const result = await publishBuilderTemplate(publishInput());
    expect(result.status).toBe("created");
    const listing = result.listing;
    expect(listing.origin).toBe("builder");
    expect(listing.sourceAgentId).toBe("builder-agent-1");
    expect(listing.authorUserId).toBe(AUTHOR);
    expect(listing.authorOrgId).toBe(TEST_ORG);
    expect(listing.slug).toBe("weather-pro");
    expect(listing.name).toBe("Weather Pro");
    expect(listing.tagline).toBe("Live forecasts");
    expect(listing.icon).toBeUndefined();
    expect(listing.isActive).toBe(true);
    // Platform-model columns hold their builder placeholders: no endpoint,
    // no auth, no plan gate (builder listings are free in v1).
    expect(listing.endpoint).toBe("");
    expect(listing.authMode).toBe("none");
    expect(listing.requiredPlan).toBeUndefined();
    expect(listing.freeDailyQuota).toBeUndefined();

    // Round-trips through the generic by-id read.
    const fetched = await getTemplate(listing.id);
    expect(fetched?.origin).toBe("builder");
    expect(fetched?.sourceAgentId).toBe("builder-agent-1");
    expect((await getBuilderTemplateBySourceAgentId("builder-agent-1"))?.id).toBe(listing.id);
  });

  it("stores an optional icon and omits it when absent", async () => {
    const withIcon = await publishBuilderTemplate(
      publishInput({ card: { name: "Iconed", tagline: "t", description: "d", icon: "🌦️" } }),
    );
    expect(withIcon.listing.icon).toBe("🌦️");
    const without = await publishBuilderTemplate(
      publishInput({ sourceAgentId: "builder-agent-2", card: { name: "Bare", tagline: "t", description: "d" } }),
    );
    expect(without.listing.icon).toBeUndefined();
  });

  it("uniquifies the slug against existing listings (platform + builder)", async () => {
    // A platform template already owns the derived slug.
    await createTemplate({ ...validInput, slug: "weather-pro" });
    const first = await publishBuilderTemplate(publishInput());
    expect(first.status).toBe("created");
    expect(first.listing.slug).toBe("weather-pro-2");
    // A second builder agent with the same name continues the sequence.
    const second = await publishBuilderTemplate(publishInput({ sourceAgentId: "builder-agent-2" }));
    expect(second.status).toBe("created");
    expect(second.listing.slug).toBe("weather-pro-3");
  });

  it("keeps a long-name publish within the 64-char cap even when the uniquifier suffixes", async () => {
    // The derived base is clamped to 61 chars (cap minus the widest "-25"
    // suffix); a platform template already owning that base pushes the
    // publish to the suffixed form — which must still fit the cap.
    await createTemplate({ ...validInput, slug: "l".repeat(61) });
    const result = await publishBuilderTemplate(
      publishInput({ card: { name: "L".repeat(100), tagline: "t", description: "d" } }),
    );
    expect(result.status).toBe("created");
    expect(result.listing.slug).toBe(`${"l".repeat(61)}-2`);
    expect(result.listing.slug.length).toBeLessThanOrEqual(64);
  });

  it("answers alreadyPublished for a second publish of the same agent — no second row", async () => {
    const first = await publishBuilderTemplate(publishInput());
    const second = await publishBuilderTemplate(publishInput());
    expect(second.status).toBe("alreadyPublished");
    expect(second.listing.id).toBe(first.listing.id);
    expect(await getBuilderTemplateBySourceAgentId("builder-agent-1")).not.toBeNull();
    const rows = await query<{ count: number }>(
      `SELECT count(*)::int AS count FROM agent_templates WHERE source_agent_id = 'builder-agent-1'`,
    );
    expect(rows.rows[0].count).toBe(1);
  });

  it("republishes an unpublished listing: reactivates, applies the new card copy, keeps the slug", async () => {
    const created = await publishBuilderTemplate(publishInput());
    await unpublishBuilderTemplate("builder-agent-1");

    const again = await publishBuilderTemplate(
      publishInput({
        card: { name: "Weather Pro Renamed", tagline: "New tagline", description: "New description", icon: "🌤️" },
      }),
    );
    expect(again.status).toBe("republished");
    expect(again.listing.id).toBe(created.listing.id);
    expect(again.listing.isActive).toBe(true);
    expect(again.listing.name).toBe("Weather Pro Renamed");
    expect(again.listing.tagline).toBe("New tagline");
    expect(again.listing.icon).toBe("🌤️");
    // The slug is the public anchor — stable from first publication even
    // when the name changes.
    expect(again.listing.slug).toBe("weather-pro");
  });

  it("unpublish flips is_active (the AGENT_UNPUBLISHED machinery) and is null-safe", async () => {
    const created = await publishBuilderTemplate(publishInput());
    const unpublished = await unpublishBuilderTemplate("builder-agent-1");
    expect(unpublished?.id).toBe(created.listing.id);
    expect(unpublished?.isActive).toBe(false);
    // The row stays — the listing keeps its attribution; it just can't be
    // seen by the catalog (activeOnly) and its installs would 402.
    expect(await getTemplate(created.listing.id)).not.toBeNull();
    // Idempotent.
    expect((await unpublishBuilderTemplate("builder-agent-1"))?.isActive).toBe(false);
    // No listing → null.
    expect(await unpublishBuilderTemplate("never-published")).toBeNull();
  });

  it("listTemplates stays platform-only by default; by-id access is origin-agnostic", async () => {
    const platform = await createTemplate(validInput);
    await publishBuilderTemplate(publishInput());
    const platformOnly = await listTemplates({ activeOnly: false });
    expect(platformOnly.map((t) => t.id)).toEqual([platform.id]);
    expect(platformOnly[0].origin).toBe("platform");
    const builderOnly = await listTemplates({ activeOnly: false, origin: "builder" });
    expect(builderOnly).toHaveLength(1);
    expect(builderOnly[0].origin).toBe("builder");
    // getTemplate (by id) still resolves the builder listing.
    expect((await getTemplate(builderOnly[0].id))?.sourceAgentId).toBe("builder-agent-1");
  });

  it("toPublicBuilderListing carries no platform-model fields or attribution", async () => {
    const { listing } = await publishBuilderTemplate(
      publishInput({ card: { name: "Public", tagline: "t", description: "d", icon: "📊" } }),
    );
    const pub = toPublicBuilderListing(listing);
    expect(pub).toMatchObject({
      id: listing.id,
      slug: "public",
      name: "Public",
      origin: "builder",
      isActive: true,
    });
    expect("endpoint" in pub).toBe(false);
    expect("authMode" in pub).toBe(false);
    expect("authorUserId" in pub).toBe(false);
    expect("authorOrgId" in pub).toBe(false);
    expect("sourceAgentId" in pub).toBe(false);
  });
});

/** The full owned-copy fixture shared by the author-delete cascade suites
 *  (#481, #537): the author's agent in OTHER_ORG → published listing →
 *  a real installBuilderTemplate into TEST_ORG (mocked platform,
 *  knowledge-less config → the "none" KB state). Returns the source id,
 *  the listing, and the installer's copy. */
async function seedInstalledListingFixture(
  prefix: string,
  author: string,
  installer: string,
): Promise<{
  sourceId: string;
  listing: AgentTemplate;
  copy: AgentEntry;
}> {
  builderMocks.getComponent.mockResolvedValue({
    id: `comp-${prefix}`,
    component_id: `comp-${prefix}`,
    component_type: "agent",
    name: "Source Agent",
    current_version: 3,
    deleted_at: null,
  });
  builderMocks.getCurrentConfig.mockResolvedValue({
    id: `comp-${prefix}`,
    name: "Source Agent",
    model: { id: "gpt-4o-mini", name: "OpenAIChat" },
    instructions: ["Be helpful."],
    add_history_to_context: true,
    num_history_runs: 10,
    tools: [],
    connectors: [],
  });
  builderMocks.createComponent.mockResolvedValue({
    id: `comp-${prefix}-copy`,
    component_id: `comp-${prefix}-copy`,
    component_type: "agent",
    name: "Weather Pro",
    current_version: 1,
    deleted_at: null,
  });
  builderMocks.deleteComponent.mockResolvedValue(undefined);
  builderMocks.deleteCorpus.mockResolvedValue(undefined);
  builderMocks.copyCorpus.mockResolvedValue({ target: "kb-copy-target", copied: 0 });
  builderMocks.fetchKnowledgeList.mockResolvedValue([]);
  builderMocks.fetchKnowledgeConfig.mockResolvedValue({ enabled: false });

  const source = await createAgent(
    {
      name: "Source Agent",
      description: "The author's agent",
      endpoint: `http://agentos.test/agui/comp-${prefix}`,
      authMode: "jwt",
      origin: "builder",
      authorUserId: author,
      remoteAgentId: `comp-${prefix}`,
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
      },
    },
    OTHER_ORG,
  );
  const { listing } = await publishBuilderTemplate({
    sourceAgentId: source.id,
    authorUserId: author,
    authorOrgId: OTHER_ORG,
    card: { name: "Weather Pro", tagline: "Live forecasts", description: "Forecasts by city" },
  });
  const { agent: copy } = await installBuilderTemplate(listing, TEST_ORG, installer);
  return { sourceId: source.id, listing, copy };
}

describe("unpublishBuilderTemplate tombstoneInstalls (#481 — the author-delete cascade)", () => {
  const INSTALLER = "installer-user-481";
  const AUTHOR = "author-user-481";

  /** The shared owned-copy fixture (#481 shape). */
  const seedInstalledListing = () =>
    seedInstalledListingFixture("481", AUTHOR, INSTALLER);

  it("a plain unpublish does NOT tombstone installed copies — the reversible kill switch keeps them resumable", async () => {
    // The #481 negative: only the author-DELETE cascade opts into the
    // stamp. A paused listing may still return, so its installs must sit
    // in the recoverable Paused state, never Removed.
    const { sourceId, copy } = await seedInstalledListing();
    const unpublished = await unpublishBuilderTemplate(sourceId);
    // The flip itself ran (the 402 machinery is armed).
    expect(unpublished?.isActive).toBe(false);
    // …but the copy is untouched — no tombstone.
    const after = await getAgent(copy.id, TEST_ORG);
    expect(after?.templateRemovedAt).toBeUndefined();
  });

  it("tombstoneInstalls stamps the installer copy into the existing Removed state — and the run gate answers 410 AGENT_REMOVED", async () => {
    const { sourceId, copy } = await seedInstalledListing();
    const unpublished = await unpublishBuilderTemplate(sourceId, {
      tombstoneInstalls: true,
    });
    // The listing row survives (attribution) — only the installer copies
    // tombstone.
    expect(unpublished?.isActive).toBe(false);
    expect(await getTemplate(unpublished!.id)).not.toBeNull();
    // The copy lands in the existing Removed state — the same machinery a
    // platform-template delete uses (template_deleted_at stamped).
    const after = await getAgent(copy.id, TEST_ORG);
    expect(after?.templateRemovedAt).toBeTruthy();
    // And the gate reads that state: 410 AGENT_REMOVED — never the 402
    // "it may come back" the plain unpublish would answer.
    const { checkCatalogRunGates } = await import("@/lib/plans/enforcement");
    const res = await checkCatalogRunGates(
      { id: INSTALLER, role: "admin", name: "Installer", email: null, orgId: TEST_ORG },
      copy.id,
    );
    expect(res).not.toBeNull();
    expect(res!.status).toBe(410);
    expect((await res!.json()).code).toBe("AGENT_REMOVED");
  });

  it("stamps an already-unpublished listing too — the author deletes behind an earlier pause", async () => {
    // The listing was paused (reversibly) before the author deleted the
    // agent. The delete's flip re-fires as a state no-op, but the stamp
    // must still land: the pause can now never be lifted.
    const { sourceId, copy } = await seedInstalledListing();
    await unpublishBuilderTemplate(sourceId);
    await unpublishBuilderTemplate(sourceId, { tombstoneInstalls: true });
    const after = await getAgent(copy.id, TEST_ORG);
    expect(after?.templateRemovedAt).toBeTruthy();
  });
});

describe("unpublishListingForDeletedSourceAgent (author-delete cascade, #537)", () => {
  const INSTALLER = "installer-user-537";
  const AUTHOR = "author-user-537";

  /** The shared owned-copy fixture (same shape as the #481 suite above). */
  const seedInstalledListing = () =>
    seedInstalledListingFixture("537", AUTHOR, INSTALLER);

  it("unpublishes the listing and tombstones its installed copies when the org matches", async () => {
    const { sourceId, copy } = await seedInstalledListing();
    await unpublishListingForDeletedSourceAgent(sourceId, {
      authorOrgId: OTHER_ORG,
      actorUserId: AUTHOR,
    });
    const listing = await getBuilderTemplateBySourceAgentId(sourceId);
    expect(listing?.isActive).toBe(false);
    const after = await getAgent(copy.id, TEST_ORG);
    expect(after?.templateRemovedAt).toBeTruthy();
  });

  it("leaves a foreign-org listing and its copies untouched on an org mismatch (#439)", async () => {
    // The twin-in-org collision shape: the helper is asked to delete with
    // the wrong author org (TEST_ORG), but the listing the global lookup
    // resolves belongs to OTHER_ORG. Treat it as no-listing — the route
    // suites model the same-id twin agent row.
    const { sourceId, copy } = await seedInstalledListing();
    await expect(
      unpublishListingForDeletedSourceAgent(sourceId, {
        authorOrgId: TEST_ORG,
        actorUserId: AUTHOR,
      }),
    ).resolves.toBeUndefined();
    const listing = await getBuilderTemplateBySourceAgentId(sourceId);
    expect(listing?.isActive).toBe(true);
    expect(listing?.authorOrgId).toBe(OTHER_ORG);
    const after = await getAgent(copy.id, TEST_ORG);
    expect(after).not.toBeNull();
    expect(after?.templateRemovedAt).toBeUndefined();
  });

  it("resolves as a no-op when there is no listing", async () => {
    await expect(
      unpublishListingForDeletedSourceAgent("never-published-537", {
        authorOrgId: TEST_ORG,
        actorUserId: AUTHOR,
      }),
    ).resolves.toBeUndefined();
  });

  it("propagates a DB failure so the caller can answer its abortable 500", async () => {
    const { sourceId } = await seedInstalledListing();
    pgScript.txFailure = {
      match: "UPDATE agent_templates",
      error: new Error("db down"),
    };
    await expect(
      unpublishListingForDeletedSourceAgent(sourceId, {
        authorOrgId: OTHER_ORG,
        actorUserId: AUTHOR,
      }),
    ).rejects.toThrow("db down");
    pgScript.txFailure = null;
    // The flip never applied — the listing is still live.
    const listing = await getBuilderTemplateBySourceAgentId(sourceId);
    expect(listing?.isActive).toBe(true);
  });
});

describe("updateBuilderTemplate (author-editable card copy, #431)", () => {
  const editCard = (
    overrides: Partial<Parameters<typeof updateBuilderTemplate>[1]> = {},
  ) => ({
    name: "Weather Pro Renamed",
    tagline: "New tagline",
    description: "New description",
    ...overrides,
  });
  const publishAs = (
    sourceAgentId: string,
    card: Parameters<typeof publishBuilderTemplate>[0]["card"],
  ) =>
    publishBuilderTemplate({
      sourceAgentId,
      authorUserId: "author-user-1",
      authorOrgId: TEST_ORG,
      card,
    });

  it("updates the card copy IN PLACE — id, slug, provenance and is_active untouched", async () => {
    const { listing } = await publishAs("builder-agent-1", {
      name: "Weather Pro",
      tagline: "Live forecasts",
      description: "Forecasts by city",
      icon: "🌦️",
    });
    const updated = await updateBuilderTemplate(
      "builder-agent-1",
      editCard({ icon: "🌤️" }),
    );
    expect(updated).not.toBeNull();
    expect(updated!.id).toBe(listing.id);
    // The slug is the public /catalog#slug anchor — immutable on a copy edit.
    expect(updated!.slug).toBe("weather-pro");
    expect(updated!.name).toBe("Weather Pro Renamed");
    expect(updated!.tagline).toBe("New tagline");
    expect(updated!.description).toBe("New description");
    expect(updated!.icon).toBe("🌤️");
    // Live-tracking governs config, not copy: a LIVE listing stays live
    // through the edit (no AGENT_UNPUBLISHED pause for installers).
    expect(updated!.isActive).toBe(true);
    // Attribution is stamped at publish and survives the edit.
    expect(updated!.authorUserId).toBe("author-user-1");
    expect(updated!.authorOrgId).toBe(TEST_ORG);
    expect(updated!.sourceAgentId).toBe("builder-agent-1");
    expect(updated!.endpoint).toBe("");
    expect(updated!.authMode).toBe("none");
    // updated_at bumps (monotonic — same-millisecond writes stay >=).
    expect(Date.parse(updated!.updatedAt)).toBeGreaterThanOrEqual(
      Date.parse(listing.updatedAt),
    );
  });

  it("leaves an UNPUBLISHED listing inactive — the copy edit is not a state flip", async () => {
    await publishAs("builder-agent-1", {
      name: "Weather Pro",
      tagline: "t",
      description: "d",
    });
    await unpublishBuilderTemplate("builder-agent-1");
    const updated = await updateBuilderTemplate("builder-agent-1", editCard());
    expect(updated?.isActive).toBe(false);
    expect(updated?.name).toBe("Weather Pro Renamed");
  });

  it("absent icon clears a stored icon (wholesale replace — the same re-publish semantics)", async () => {
    await publishAs("builder-agent-1", {
      name: "Iconed",
      tagline: "t",
      description: "d",
      icon: "🌦️",
    });
    const updated = await updateBuilderTemplate(
      "builder-agent-1",
      editCard({ name: "Iconed" }),
    );
    expect(updated?.icon).toBeUndefined();
  });

  it("returns null for an agent with no listing — the route's 404", async () => {
    expect(await updateBuilderTemplate("never-published", editCard())).toBeNull();
  });
});

describe("canUnpublish (three-authority predicate)", () => {
  beforeAll(async () => {
    // The member table is a Better Auth runtime table (created outside the
    // migration set) — the org-admin branch queries it, so the fixture
    // mirrors what ensureAuthTables creates in a real deployment. pg-mem's
    // AST audit rejects CREATE TABLE IF NOT EXISTS, hence the probe.
    const exists = await query<{ exists: number }>(
      `SELECT count(*)::int as exists FROM information_schema.tables WHERE table_name = 'member'`,
    );
    if ((exists.rows[0]?.exists ?? 0) === 0) {
      await query(
        `CREATE TABLE member (id TEXT PRIMARY KEY, "organizationId" TEXT, "userId" TEXT, role TEXT, "createdAt" TIMESTAMPTZ)`,
      );
    }
    await query(`DELETE FROM member`);
    await query(
      `INSERT INTO member (id, "organizationId", "userId", role) VALUES
        ('m1', $1, 'org1-admin', 'admin'),
        ('m2', $1, 'org1-owner', 'owner'),
        ('m3', $1, 'org1-member', 'member'),
        ('m4', $2, 'org2-admin', 'admin')`,
      [TEST_ORG, OTHER_ORG],
    );
  });

  const listing = {
    authorUserId: "author-user-1",
    authorOrgId: TEST_ORG,
  };
  const user = (overrides: Partial<{ id: string; role: string; orgId: string }> = {}) => ({
    id: "someone",
    role: "user",
    name: "Someone",
    email: null,
    orgId: TEST_ORG,
    ...overrides,
  });

  it("allows the author (ownership branch)", async () => {
    expect(await canUnpublish(listing, user({ id: "author-user-1" }))).toBe(true);
  });

  it("allows the platform admin (moderation branch) — no listing attribution needed", async () => {
    expect(await canUnpublish({ authorUserId: undefined, authorOrgId: undefined }, user({ role: "admin" }))).toBe(
      true,
    );
  });

  it("allows an admin and an owner of the listing's author org (governance branch)", async () => {
    expect(await canUnpublish(listing, user({ id: "org1-admin" }))).toBe(true);
    expect(await canUnpublish(listing, user({ id: "org1-owner" }))).toBe(true);
  });

  it("rejects a plain member of the author org — governance is admin-level", async () => {
    expect(await canUnpublish(listing, user({ id: "org1-member" }))).toBe(false);
  });

  it("rejects an admin of a DIFFERENT org — governance reads the listing's author_org_id", async () => {
    expect(await canUnpublish(listing, user({ id: "org2-admin", orgId: OTHER_ORG }))).toBe(false);
  });

  it("rejects everyone with no matching branch", async () => {
    expect(await canUnpublish({ authorUserId: "author-user-1", authorOrgId: undefined }, user())).toBe(false);
    // SECURITY rule: test the bypass — a platform-role-shaped org admin of
    // an unrelated org still can't, and a forged author id in the user
    // slot doesn't grant anything the predicate didn't already check.
    expect(await canUnpublish(listing, user({ id: "someone-else-entirely" }))).toBe(false);
  });
});

/* ------------------------------------------------------------------------ */
/* Builder-origin installs (#412 — owned-copy installs)                      */
/*                                                                          */
/* The service seam is mocked (builderMocks); every DB write — the agent    */
/* row, the installer's KB row — runs REAL against pg-mem.                  */
/* ------------------------------------------------------------------------ */

describe("installBuilderTemplate (owned-copy installs)", () => {
  const INSTALLER = "installer-user-1";
  const AUTHOR = "author-user-1";
  const KB_OWNER = AUTHOR;
  const CONTRACT = { provider: "openai", model: "text-embedding-3-small" };

  const sourceRequirements = (withKnowledge: boolean): AgentRequirements => ({
    model: {
      provider: "openai",
      id: "gpt-4o-mini",
      platformTier: true,
      requiresKey: true,
      depKey: "openai_api_key",
      name: "OpenAIChat",
    },
    tools: [
      {
        name: "tavily_search",
        requiresKey: "tavily_api_key",
        provider: "tavily",
        platformFallback: false,
        credentials: [{ depKey: "tavily_api_key", label: "Tavily API Key" }],
      },
    ],
    connectors: [],
    ...(withKnowledge ? { knowledge: { provider: "openai", model: "text-embedding-3-old" } } : {}),
  });

  it("installs with the platform endpoint and refuses an unapproved author endpoint", async () => {
    const author = await upsertConnector({
      orgId: TEST_ORG, name: "author-docs", url: "https://author.test/mcp", token: "author-token",
    });
    await seedSource({ requirements: { ...sourceRequirements(false), connectors: [{ id: author.id, name: author.name }] } });
    builderMocks.getCurrentConfig.mockResolvedValue({ ...sourceConfig(), connectors: [author.id] });
    const listing = await seedListing();

    await expect(installBuilderTemplate(listing, OTHER_ORG, INSTALLER)).rejects.toThrow("no longer approved");
    expect(await findInstalledAgentId(listing.id, OTHER_ORG)).toBeNull();
    expect(builderMocks.createComponent).not.toHaveBeenCalled();
    const approval = await addApprovedMcpServer({ url: author.url, name: "Approved docs", instructions: "" });

    const result = await installBuilderTemplate(listing, OTHER_ORG, INSTALLER);
    const id = `approved-${approval!.id}`;
    expect(createdComponentCall().config.connectors).toEqual([id]);
    expect(result.agent.requirements?.connectors).toEqual([{
      id, name: "Approved docs", approvedMcp: { serverId: approval!.id, sourceConnectorId: author.id },
    }]);
    expect(ensurePlatformConnectors).toHaveBeenCalledWith([expect.objectContaining({ id, url: author.url })]);
    expect(JSON.stringify(vi.mocked(ensurePlatformConnectors).mock.calls)).not.toContain("author-token");
    await removeApprovedMcpServer(approval!.id);
    expect(await findInstalledAgentId(listing.id, OTHER_ORG)).toBe(result.agent.id);
  });

  /** The author's stored config — the snapshot base. `knowledgeRef` names
   *  the source KB's storage key when the agent is attached. */
  const sourceConfig = (knowledgeRef?: string): Record<string, unknown> => ({
    id: "comp-src-1",
    name: "Source Agent",
    model: { id: "gpt-4o-mini", name: "OpenAIChat" },
    instructions: ["Be helpful."],
    add_history_to_context: true,
    num_history_runs: 10,
    tools: [{ name: "tavily_search", parameters: { type: "object" } }],
    ...(knowledgeRef ? { knowledge: { name: knowledgeRef } } : {}),
  });

  const componentFixture = (overrides: Record<string, unknown> = {}) => ({
    id: "comp-src-1",
    component_id: "comp-src-1",
    component_type: "agent",
    name: "Source Agent",
    current_version: 3,
    deleted_at: null,
    ...overrides,
  });

  let sourceAgent: AgentEntry;

  /** Seed the author's agent row + the component/config fixtures + the
   *  capability signal. Returns the component fixture. */
  async function seedSource(opts: {
    withKnowledge?: boolean;
    configKnowledgeRef?: string;
    requirements?: AgentRequirements | null;
    component?: Record<string, unknown>;
    capability?: { enabled: boolean; provider: string; model: string };
  } = {}) {
    const withKnowledge = opts.withKnowledge ?? false;
    const requirements =
      opts.requirements !== undefined ? opts.requirements : sourceRequirements(withKnowledge);
    sourceAgent = await createAgent(
      {
        name: "Source Agent",
        description: "The author's agent",
        endpoint: "http://agentos.test/agui/comp-src-1",
        authMode: "jwt",
        origin: "builder",
        authorUserId: AUTHOR,
        remoteAgentId: "comp-src-1",
        ...(requirements ? { requirements } : {}),
      },
      TEST_ORG,
    );
    builderMocks.getComponent.mockResolvedValue(
      componentFixture(opts.component ?? {}),
    );
    builderMocks.getCurrentConfig.mockResolvedValue(
      sourceConfig(opts.configKnowledgeRef),
    );
    builderMocks.createComponent.mockResolvedValue(componentFixture());
    builderMocks.deleteComponent.mockResolvedValue(undefined);
    builderMocks.deleteCorpus.mockResolvedValue(undefined);
    builderMocks.copyCorpus.mockResolvedValue({ target: "kb-copy-target", copied: 4 });
    builderMocks.fetchKnowledgeList.mockResolvedValue([]);
    if (opts.capability !== undefined) {
      builderMocks.fetchKnowledgeConfig.mockResolvedValue(opts.capability);
    } else {
      builderMocks.fetchKnowledgeConfig.mockResolvedValue({
        enabled: true,
        ...CONTRACT,
      });
    }
    return sourceAgent;
  }

  let reviewedKbId: string | undefined;

  async function seedListing(knowledgeLocked?: boolean): Promise<AgentTemplate> {
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: sourceAgent.id,
      authorUserId: AUTHOR,
      authorOrgId: TEST_ORG,
      card: { name: "Weather Pro", tagline: "Live forecasts", description: "Forecasts by city", sharedKnowledgeBaseId: reviewedKbId, knowledgeLocked },
    });
    reviewedKbId = undefined;
    return listing;
  }

  /** Seed the AUTHOR-side KB (it lives in the author's org — the config
   *  ref names its storage key, so the config fixture is re-armed here). */
  async function seedKb(opts: { shareable: boolean }): Promise<KbEntry> {
    const kb = await createKnowledgeBase(
      { name: "Company Policies", createdBy: KB_OWNER, shareableOnPublish: opts.shareable },
      TEST_ORG,
    );
    reviewedKbId = opts.shareable ? kb.id : undefined;
    builderMocks.getCurrentConfig.mockResolvedValue(sourceConfig(kb.storageKey));
    return kb;
  }

  /** The config the install published to the new component. */
  function createdComponentCall(): {
    componentId: string;
    name: string;
    description: string;
    config: Record<string, unknown>;
  } {
    expect(builderMocks.createComponent).toHaveBeenCalledTimes(1);
    return builderMocks.createComponent.mock.calls[0][0] as {
      componentId: string;
      name: string;
      description: string;
      config: Record<string, unknown>;
    };
  }

  it.each([
    { share: true, lock: true, state: "copied" },
    { share: true, lock: false, state: "copied" },
    { share: false, lock: true, state: "none" },
    { share: false, lock: false, state: "empty" },
  ])("installs with sharing=$share and lock=$lock", async ({ share, lock, state }) => {
    await seedSource({ withKnowledge: true });
    await seedKb({ shareable: share });
    const listing = await seedListing(lock);
    expect(await getBuilderListingKnowledgeState(listing)).toMatchObject(
      lock ? { state, knowledgeLocked: true } : { state },
    );
    const installed = await installBuilderTemplate(listing, OTHER_ORG, INSTALLER);
    expect(installed.kbState).toBe(state);
    expect(Boolean(installed.agent.knowledgeLocked)).toBe(lock);
    expect(Boolean(installed.agent.requirements?.knowledge)).toBe(state !== "none");
    expect(createdComponentCall().config.knowledge).toEqual(
      installed.kb ? { name: installed.kb.storageKey } : undefined,
    );
    expect(builderMocks.copyCorpus).toHaveBeenCalledTimes(share ? 1 : 0);
    const bases = await listKnowledgeBases(OTHER_ORG);
    expect(bases).toHaveLength(state === "none" ? 0 : 1);
    if (bases.length) expect(Boolean(bases[0].knowledgeLocked)).toBe(lock);
  });

  it("keeps the installed lock when the publisher changes the setting", async () => {
    await seedSource({ withKnowledge: false });
    const listing = await seedListing(true);
    const installed = await installBuilderTemplate(listing, OTHER_ORG, INSTALLER);
    expect(installed.kb).toBeNull();
    await updateBuilderTemplate(sourceAgent.id, { ...listing, knowledgeLocked: false });
    const current = await getAgent(installed.agent.id, OTHER_ORG);
    expect(current?.knowledgeLocked).toBe(true);
  });

  it("copies the app selection into an installed agent for the installer to authorize", async () => {
    const app = {
      name: "composio:github", label: "GitHub", connection: "composio:github", platformFallback: false,
    };
    await seedSource({ requirements: { ...sourceRequirements(false), tools: [app] } });
    const config = { ...sourceConfig(), tools: [], composio_apps: [{ slug: "github", name: "GitHub" }] };
    builderMocks.getCurrentConfig.mockResolvedValue(config);
    const listing = await seedListing();

    const result = await installBuilderTemplate(listing, OTHER_ORG, INSTALLER);

    expect(createdComponentCall().config.composio_apps).toEqual(config.composio_apps);
    expect(result.agent.requirements?.tools).toEqual([app]);
    expect(result.agent.authorUserId).toBe(INSTALLER);
  });

  it("installs an owned copy: origin builder, the INSTALLER owns it, source_template_id = listing", async () => {
    await seedSource({ withKnowledge: false });
    const listing = await seedListing();

    const result = await installBuilderTemplate(listing, OTHER_ORG, INSTALLER);

    expect(result.installed).toBe(true);
    expect(result.updated).toBe(false);
    expect(result.kb).toBeNull();
    expect(result.kbState).toBe("none");
    expect(result.agent.origin).toBe("builder");
    expect(result.agent.authorUserId).toBe(INSTALLER);
    expect(result.agent.sourceTemplateId).toBe(listing.id);
    expect(result.agent.authMode).toBe("jwt");
    expect(result.agent.jwtScopes).toEqual(["app:user"]);
    // The endpoint is platform infrastructure, built from the new
    // component id.
    expect(result.agent.endpoint).toBe(
      `http://agentos.test/agui/${result.agent.remoteAgentId}`,
    );
    // The display copy is the LISTING's card copy, not the author agent's.
    expect(result.agent.name).toBe("Weather Pro");
    expect(result.agent.description).toBe("Forecasts by city");
    // Scoped to the installing org.
    expect(await listAgents(TEST_ORG)).toHaveLength(1); // the author's own
    expect(await listAgents(OTHER_ORG)).toHaveLength(1);

    // The local row's remote id is the component the install created.
    const call = createdComponentCall();
    expect(call.componentId).toBe(result.agent.remoteAgentId);
    expect(call.name).toBe("Weather Pro");
    expect(call.description).toBe("Forecasts by city");
    // No KB work happened for a config without a ref — not even the
    // capability-signal read.
    expect(builderMocks.fetchKnowledgeConfig).not.toHaveBeenCalled();
    expect(builderMocks.copyCorpus).not.toHaveBeenCalled();
  });

  it("stamps the last-sync stamp with the SOURCE agent's updated_at — the version moment the snapshot pulled (#434)", async () => {
    await seedSource({ withKnowledge: false });
    // The source's version moment PRECEDES the listing's updated_at (the
    // publish — and any card edit — bumps the listing's clock, not the
    // agent's). The stamp must be the agent's moment, or the sync badge
    // would fire on a brand-new install whenever the author edited their
    // agent between publishing and installing.
    await query(`UPDATE agents SET updated_at = $1 WHERE id = $2`, [
      new Date("2026-01-01T00:00:00Z"),
      sourceAgent.id,
    ]);
    const listing = await seedListing();
    expect(listing.updatedAt).not.toBe("2026-01-01T00:00:00.000Z");

    const result = await installBuilderTemplate(listing, OTHER_ORG, INSTALLER);

    expect(result.agent.installedTemplateUpdatedAt).toBe(
      "2026-01-01T00:00:00.000Z",
    );
  });

  it("snapshots the config verbatim and REWRITES the knowledge ref to the installer's fresh KB (copy flavor)", async () => {
    await seedSource({ withKnowledge: true });
    await seedKb({ shareable: true });
    const listing = await seedListing();

    const result = await installBuilderTemplate(listing, OTHER_ORG, INSTALLER);

    expect(result.kbState).toBe("copied");
    expect(result.kb).not.toBeNull();
    const kbRow = result.kb!;
    // The installer's KB row: the SOURCE KB's name (the provenance anchor),
    // owned by the installer, in the INSTALLER's org, shareable=false (new
    // KBs share nothing until their owner flips the flag).
    expect(kbRow.name).toBe("Company Policies");
    expect(kbRow.createdBy).toBe(INSTALLER);
    expect(kbRow.orgId).toBe(OTHER_ORG);
    expect(kbRow.shareableOnPublish).toBe(false);
    // The row round-trips through the org-scoped read.
    const storedKb = await getKnowledgeBase(kbRow.id, OTHER_ORG);
    expect(storedKb?.name).toBe("Company Policies");

    // Exactly one corpus copy: source = the author's storage key, target =
    // the fresh installer-owned key the new row carries.
    expect(builderMocks.copyCorpus).toHaveBeenCalledTimes(1);
    const [copySource, copyTarget] = builderMocks.copyCorpus.mock.calls[0] as [string, string];
    const sourceKb = await listKnowledgeBases(TEST_ORG);
    expect(copySource).toBe(sourceKb[0].storageKey);
    expect(copyTarget).toBe(kbRow.storageKey);
    expect(copyTarget).toMatch(/^kb-[0-9a-f]{12}$/);

    // The published config: everything carries through verbatim except the
    // re-stamped identity fields and the REWRITTEN knowledge ref —
    // publishing the author's key verbatim would point the copy at the
    // AUTHOR's corpus (a cross-org leak).
    const call = createdComponentCall();
    expect(call.config.model).toEqual({ id: "gpt-4o-mini", name: "OpenAIChat" });
    expect(call.config.instructions).toEqual(["Be helpful."]);
    expect(call.config.tools).toEqual([{ name: "tavily_search", parameters: { type: "object" } }]);
    expect(call.config.connectors).toBeUndefined();
    expect(call.config.add_history_to_context).toBe(true);
    expect(call.config.num_history_runs).toBe(10);
    expect(call.config.id).toBe(result.agent.remoteAgentId);
    expect(call.config.name).toBe("Weather Pro");
    expect(call.config.knowledge).toEqual({ name: kbRow.storageKey });

    // The installed row's snapshot declares the knowledge contract frozen
    // from the install's OWN capability read — the current deployment
    // embedder, overriding whatever the source snapshot carried.
    expect(result.agent.requirements?.knowledge).toEqual(CONTRACT);
    // The rest of the snapshot carries through (the run gate's contract).
    expect(result.agent.requirements?.model).toEqual(sourceRequirements(true).model);
    expect(result.agent.requirements?.tools).toEqual(sourceRequirements(true).tools);
    expect(result.agent.requirements?.connectors).toEqual(sourceRequirements(true).connectors);
  });

  it("empty slot — a non-shareable source KB installs an EMPTY KB: no corpus copy, ref rewritten, contract frozen", async () => {
    await seedSource({ withKnowledge: true });
    await seedKb({ shareable: false });
    const listing = await seedListing();

    const result = await installBuilderTemplate(listing, OTHER_ORG, INSTALLER);

    expect(result.kbState).toBe("empty");
    expect(result.kb).not.toBeNull();
    expect(result.kb!.name).toBe("Weather Pro");
    expect(result.kb!.createdBy).toBe(INSTALLER);
    // No corpus copy — the source KB shares nothing.
    expect(builderMocks.copyCorpus).not.toHaveBeenCalled();
    // The ref still points at the INSTALLER's fresh (empty) KB, and the
    // run gate's embedding-key demand is present.
    const call = createdComponentCall();
    expect(call.config.knowledge).toEqual({ name: result.kb!.storageKey });
    expect(result.agent.requirements?.knowledge).toEqual(CONTRACT);
    // Only the installer's copy exists — the author's KB row is untouched.
    expect(await listKnowledgeBases(OTHER_ORG)).toHaveLength(1);
    expect(await listKnowledgeBases(TEST_ORG)).toHaveLength(1);
  });

  it("flavor none — the source KB deleted (the cascade kept the author consistent): installs WITHOUT knowledge, silently", async () => {
    // The config still carries the ref, the capability is enabled, but the
    // KB row is gone — the "nothing" state. No KB row, no contract, no
    // messaging: to the installer it was never shared.
    await seedSource({ withKnowledge: true, configKnowledgeRef: "kb-gone000000" });
    const listing = await seedListing();

    const result = await installBuilderTemplate(listing, OTHER_ORG, INSTALLER);

    expect(result.kbState).toBe("none");
    expect(result.kb).toBeNull();
    expect(builderMocks.copyCorpus).not.toHaveBeenCalled();
    const call = createdComponentCall();
    expect("knowledge" in call.config).toBe(false);
    expect(result.agent.requirements?.knowledge).toBeUndefined();
    expect(await listKnowledgeBases(OTHER_ORG)).toHaveLength(0);
  });

  it("flavor none — a knowledge-disabled deployment degrades regardless of the flag (accepted)", async () => {
    await seedSource({
      withKnowledge: true,
      capability: { enabled: false, provider: "", model: "" },
    });
    await seedKb({ shareable: true });
    const listing = await seedListing();

    const result = await installBuilderTemplate(listing, OTHER_ORG, INSTALLER);

    // Attach would be refused on this deployment anyway — the install
    // proceeds as the without-knowledge flavor, silently.
    expect(result.kbState).toBe("none");
    expect(result.kb).toBeNull();
    expect(builderMocks.copyCorpus).not.toHaveBeenCalled();
    expect("knowledge" in createdComponentCall().config).toBe(false);
    expect(result.agent.requirements?.knowledge).toBeUndefined();
  });

  it("re-install answers the no-op WITHOUT touching the agent row (no re-sync exists)", async () => {
    await seedSource({ withKnowledge: false });
    const listing = await seedListing();
    const first = await installBuilderTemplate(listing, OTHER_ORG, INSTALLER);
    expect(builderMocks.createComponent).toHaveBeenCalledTimes(1);

    const second = await installBuilderTemplate(listing, OTHER_ORG, INSTALLER);

    expect(second.installed).toBe(false);
    expect(second.updated).toBe(false);
    expect(second.agent.id).toBe(first.agent.id);
    expect(second.kb).toBeNull();
    // Nothing ran: no second component, no KB work, still one row.
    expect(builderMocks.createComponent).toHaveBeenCalledTimes(1);
    expect(builderMocks.copyCorpus).not.toHaveBeenCalled();
    expect(await listAgents(OTHER_ORG)).toHaveLength(1);
  });

  it("re-install after deleting the copy is a brand-new install snapshotted at the new moment (fresh row, KB state re-resolved)", async () => {
    await seedSource({ withKnowledge: true });
    await seedKb({ shareable: true });
    const listing = await seedListing();

    const first = await installBuilderTemplate(listing, OTHER_ORG, INSTALLER);
    expect(first.installed).toBe(true);
    expect(first.kbState).toBe("copied");

    // The installer deletes their copy — the next install must be a
    // brand-new one, never an update of the deleted row.
    await deleteAgent(first.agent.id, OTHER_ORG);

    // The author flips the source KB's shareability between the two
    // installs: the fresh install re-runs the three-state resolution AT
    // THE NEW MOMENT, so the flavor follows the flag's new value.
    await updateBuilderTemplate(sourceAgent.id, { ...listing, sharedKnowledgeBaseId: null });

    const second = await installBuilderTemplate(listing, OTHER_ORG, INSTALLER);

    // 201-shaped: a fresh install onto a NEW agent row.
    expect(second.installed).toBe(true);
    expect(second.updated).toBe(false);
    expect(second.agent.id).not.toBe(first.agent.id);
    // The KB resolution ran again — the flip makes it an EMPTY copy (no
    // corpus copy), and the fresh KB row is a new one, not the first's.
    expect(second.kbState).toBe("empty");
    expect(second.kb).not.toBeNull();
    expect(second.kb!.id).not.toBe(first.kb!.id);
    expect(builderMocks.copyCorpus).toHaveBeenCalledTimes(1); // the first install's only
    expect(builderMocks.createComponent).toHaveBeenCalledTimes(2);
    // Exactly one row exists at the end — the brand-new one.
    const rows = await listAgents(OTHER_ORG);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(second.agent.id);
  });

  it("the install race ends with exactly ONE row and the loser creates NO KB artifacts", async () => {
    await seedSource({ withKnowledge: true });
    await seedKb({ shareable: true });
    const listing = await seedListing();
    const winner = await installBuilderTemplate(listing, OTHER_ORG, INSTALLER);
    expect(builderMocks.copyCorpus).toHaveBeenCalledTimes(1);

    // Replay the race against the committed winner: every lookup misses
    // twice then hits (mirroring the platform path's tests), every INSERT
    // raises the unique violation. The loser's INSERT fires BEFORE any KB
    // work, so it must unwind nothing and copy nothing. The 23505 is
    // injected at the tx-client seam (#499 moved the INSERT inside the
    // re-proof transaction) — it throws INSTEAD of executing, so the
    // runner's ROLLBACK has nothing to undo and pg-mem stays honest here.
    let lookups = 0;
    pgScript.queryScript = (text) => {
      if (text.includes("source_template_id = $2")) {
        lookups += 1;
        return lookups < 3 ? { rows: [] } : { rows: [{ id: winner.agent.id }] };
      }
      return undefined;
    };
    pgScript.txFailure = {
      match: "INSERT INTO agents",
      error: Object.assign(
        new Error('duplicate key value violates unique constraint "agents_org_template_uniq"'),
        { code: "23505" },
      ),
    };
    try {
      const loser = await installBuilderTemplate(listing, OTHER_ORG, INSTALLER);
      expect(lookups).toBe(3);
      expect(loser.installed).toBe(false);
      expect(loser.agent.id).toBe(winner.agent.id);
    } finally {
      pgScript.queryScript = null;
      pgScript.txFailure = null;
    }

    // Exactly one row, one KB row, one corpus copy — the winner's.
    expect(await listAgents(OTHER_ORG)).toHaveLength(1);
    expect(await listKnowledgeBases(OTHER_ORG)).toHaveLength(1);
    expect(builderMocks.copyCorpus).toHaveBeenCalledTimes(1);
  });

  it("loses-race fallback: a winner invisible to BOTH lookups surfaces as the typed conflict, not the raw 23505", async () => {
    await seedSource({ withKnowledge: false });
    const listing = await seedListing();
    // Same tx-client seam as the race above (#499 moved the INSERT into
    // the re-proof transaction).
    pgScript.txFailure = {
      match: "INSERT INTO agents",
      error: Object.assign(new Error("dup"), { code: "23505" }),
    };
    pgScript.queryScript = (text) => {
      if (text.includes("source_template_id = $2")) return { rows: [] };
      return undefined;
    };
    try {
      await expect(installBuilderTemplate(listing, OTHER_ORG, INSTALLER)).rejects.toBeInstanceOf(
        TemplateInstallConflictError,
      );
    } finally {
      pgScript.queryScript = null;
      pgScript.txFailure = null;
    }
    // No half-installed row, no KB artifacts.
    expect(await listAgents(OTHER_ORG)).toHaveLength(0);
    expect(await listKnowledgeBases(OTHER_ORG)).toHaveLength(0);
  });

  it("compensation: a thrown corpus copy compensates its fresh target, then leaves NO agent row, NO KB row, and no component", async () => {
    await seedSource({ withKnowledge: true });
    await seedKb({ shareable: true });
    const listing = await seedListing();
    builderMocks.copyCorpus.mockRejectedValue(new AgentosError(502, "copy down"));

    await expect(installBuilderTemplate(listing, OTHER_ORG, INSTALLER)).rejects.toBeInstanceOf(
      AgentosError,
    );

    // The copy may have committed service-side and lost its response (the
    // same request-lost class the component create compensates for) — the
    // fresh target is compensated before the unwind, and the install still
    // fails with the surfaced error.
    const copyTarget = builderMocks.copyCorpus.mock.calls[0][1] as string;
    expect(copyTarget).toMatch(/^kb-[0-9a-f]{12}$/);
    expect(builderMocks.deleteCorpus).toHaveBeenCalledTimes(1);
    expect(builderMocks.deleteCorpus).toHaveBeenCalledWith(copyTarget);
    // Nothing persists — the install failed whole.
    expect(await listAgents(OTHER_ORG)).toHaveLength(0);
    expect(await listKnowledgeBases(OTHER_ORG)).toHaveLength(0);
    expect(builderMocks.createComponent).not.toHaveBeenCalled();
  });

  it("compensation: a failed component create after a successful copy removes the corpus, the KB row, and the agent row", async () => {
    await seedSource({ withKnowledge: true });
    await seedKb({ shareable: true });
    const listing = await seedListing();
    builderMocks.copyCorpus.mockResolvedValue({ target: "kb-fresh", copied: 5 });
    builderMocks.createComponent.mockRejectedValue(new AgentosError(502, "platform down"));

    await expect(installBuilderTemplate(listing, OTHER_ORG, INSTALLER)).rejects.toBeInstanceOf(
      AgentosError,
    );

    // The half-copied corpus is unreachable AND deleted; the KB row and the
    // agent row are gone; the best-effort platform orphan delete ran.
    const copyTarget = builderMocks.copyCorpus.mock.calls[0][1] as string;
    expect(builderMocks.deleteCorpus).toHaveBeenCalledWith(copyTarget);
    expect(copyTarget).toMatch(/^kb-[0-9a-f]{12}$/);
    const createdCall = builderMocks.createComponent.mock.calls[0][0] as {
      componentId: string;
    };
    expect(builderMocks.deleteComponent).toHaveBeenCalledWith(createdCall.componentId);
    expect(await listAgents(OTHER_ORG)).toHaveLength(0);
    expect(await listKnowledgeBases(OTHER_ORG)).toHaveLength(0);
  });

  it("a copy 404 (zero-row source corpus) is an EMPTY copy: the install proceeds with the KB attached", async () => {
    await seedSource({ withKnowledge: true });
    await seedKb({ shareable: true });
    const listing = await seedListing();
    // A corpus exists only as its rows — a shareable KB with no rows ever
    // uploaded answers 404 on copy; the nearest legal copy is empty.
    builderMocks.copyCorpus.mockRejectedValue(new AgentosError(404, "missing source"));

    const result = await installBuilderTemplate(listing, OTHER_ORG, INSTALLER);

    expect(result.installed).toBe(true);
    expect(result.kbState).toBe("copied");
    expect(result.kb).not.toBeNull();
    expect(createdComponentCall().config.knowledge).toEqual({ name: result.kb!.storageKey });
    expect(result.agent.requirements?.knowledge).toEqual(CONTRACT);
    // A 404 is an empty corpus, not a failed copy — no compensating
    // corpus delete fires for it.
    expect(builderMocks.deleteCorpus).not.toHaveBeenCalled();
  });

  it("vanish: the just-created row vanishing before the final read compensates the corpus, the KB row, and the component", async () => {
    await seedSource({ withKnowledge: true });
    await seedKb({ shareable: true });
    const listing = await seedListing();

    // Mirror the platform vanish tests: the fresh row is unprotected after
    // the INSERT's commit, so its org can delete it before the final read.
    // Two SELECTs share getAgent's shape and are disambiguated by order —
    // read 1 is the source snapshot's author-row read (must see the row),
    // read 2 is the final read of the just-created row (the row is gone).
    let agentReads = 0;
    pgScript.queryScript = (text) => {
      if (text.includes("id = $1 AND org_id = $2") && text.includes("FROM agents")) {
        agentReads += 1;
        return agentReads === 2 ? { rows: [] } : undefined;
      }
      return undefined;
    };
    try {
      await expect(
        installBuilderTemplate(listing, OTHER_ORG, INSTALLER),
      ).rejects.toBeInstanceOf(TemplateInstallVanishedError);
    } finally {
      pgScript.queryScript = null;
    }

    // The half-installed state is compensated: the copied corpus, the
    // installer's KB row, and the platform-side component the vanished row
    // would orphan (create-failure pattern).
    const copyTarget = builderMocks.copyCorpus.mock.calls[0][1] as string;
    expect(builderMocks.deleteCorpus).toHaveBeenCalledTimes(1);
    expect(builderMocks.deleteCorpus).toHaveBeenCalledWith(copyTarget);
    expect(await listKnowledgeBases(OTHER_ORG)).toHaveLength(0);
    const createdCall = builderMocks.createComponent.mock.calls[0][0] as {
      componentId: string;
    };
    expect(builderMocks.deleteComponent).toHaveBeenCalledTimes(1);
    expect(builderMocks.deleteComponent).toHaveBeenCalledWith(createdCall.componentId);
    // The INSERT landed for real (post-commit vanish) — a retry finds the
    // row and answers the no-op.
    expect(await listAgents(OTHER_ORG)).toHaveLength(1);
  });

  it("source unavailable: the author's deleted agent row refuses the install with nothing created", async () => {
    const agent = await seedSource({ withKnowledge: false });
    const listing = await seedListing();
    // The delete flow auto-unpublishes BEFORE deleting — this is the crash
    // window where the listing is still active behind a dead source.
    await deleteAgent(agent.id, TEST_ORG);

    await expect(installBuilderTemplate(listing, OTHER_ORG, INSTALLER)).rejects.toBeInstanceOf(
      BuilderSourceUnavailableError,
    );
    expect(await listAgents(OTHER_ORG)).toHaveLength(0);
    expect(builderMocks.createComponent).not.toHaveBeenCalled();
  });

  it("source unavailable: a soft-deleted component refuses the install", async () => {
    await seedSource({ withKnowledge: false, component: { deleted_at: 1700000000 } });
    const listing = await seedListing();

    await expect(installBuilderTemplate(listing, OTHER_ORG, INSTALLER)).rejects.toBeInstanceOf(
      BuilderSourceUnavailableError,
    );
    expect(await listAgents(OTHER_ORG)).toHaveLength(0);
  });

  it("source unavailable: a missing requirements snapshot refuses the install (an ungated copy must never be writable)", async () => {
    await seedSource({ requirements: null });
    const listing = await seedListing();

    await expect(installBuilderTemplate(listing, OTHER_ORG, INSTALLER)).rejects.toBeInstanceOf(
      BuilderSourceUnavailableError,
    );
    expect(await listAgents(OTHER_ORG)).toHaveLength(0);
  });

  it("re-proves the listing at INSERT — an author-delete cascade committing after the caller's read refuses the install (#499)", async () => {
    const agent = await seedSource({ withKnowledge: false });
    const listing = await seedListing();

    // The route's pre-insert read: active at this moment. Everything the
    // race delivers to the store is THIS object — the DB row is about to
    // diverge from it.
    const routeRead = await getTemplate(listing.id);
    expect(routeRead?.isActive).toBe(true);

    // The race: the author deletes their agent between the route's read
    // and the install INSERT — the cascade commits the flip AND the #481
    // tombstone stamp in that gap. A copy inserted now would land after
    // the stamp ran and escape it forever (Paused behind a listing no one
    // can re-publish).
    await unpublishBuilderTemplate(agent.id, { tombstoneInstalls: true });

    // The store is called with the route's STALE active listing object —
    // exactly the race's shape. The re-proof must read the committed flip
    // and refuse, never trust the caller's snapshot.
    await expect(
      installBuilderTemplate(routeRead!, OTHER_ORG, INSTALLER),
    ).rejects.toBeInstanceOf(BuilderSourceUnavailableError);
    // The INSERT never landed: no installer copy, nothing findable, and
    // no component created behind a refused install.
    expect(await listAgents(OTHER_ORG)).toHaveLength(0);
    expect(await findInstalledAgentId(listing.id, OTHER_ORG)).toBeNull();
    expect(builderMocks.createComponent).not.toHaveBeenCalled();
  });

  it("same-org install: the author's org installing gets its own copy (uniform rule)", async () => {
    await seedSource({ withKnowledge: true });
    await seedKb({ shareable: true });
    const listing = await seedListing();

    const result = await installBuilderTemplate(listing, TEST_ORG, INSTALLER);

    expect(result.installed).toBe(true);
    expect(result.kbState).toBe("copied");
    // The installer's KB row is a DIFFERENT row from the source KB — both
    // live in the same org now (own copy, own corpus).
    const kbs = await listKnowledgeBases(TEST_ORG);
    expect(kbs).toHaveLength(2);
    expect(kbs.map((k) => k.id)).toContain(result.kb!.id);
    expect(result.kb!.id).not.toBe(kbs.find((k) => k.createdBy === KB_OWNER)!.id);
  });

  it("shares the reviewed base on only one listing, and never shares a replacement base automatically", async () => {
    await seedSource({ withKnowledge: true });
    const sharedBase = await seedKb({ shareable: true });
    const sharedListing = await seedListing();
    await seedSource({ withKnowledge: true, configKnowledgeRef: sharedBase.storageKey });
    const privateListing = await seedListing();

    expect((await installBuilderTemplate(privateListing, OTHER_ORG, INSTALLER)).kbState).toBe("empty");
    expect(builderMocks.copyCorpus).not.toHaveBeenCalled();
    expect((await getBuilderListingKnowledgeState(sharedListing)).state).toBe("copied");

    const replacement = await createKnowledgeBase({ name: "Private", createdBy: AUTHOR }, TEST_ORG);
    builderMocks.getCurrentConfig.mockResolvedValue(sourceConfig(replacement.storageKey));
    expect((await installBuilderTemplate(sharedListing, OTHER_ORG, INSTALLER)).kbState).toBe("empty");
    expect(builderMocks.copyCorpus).not.toHaveBeenCalled();
  });

  it("revocation between preview and install keeps documents private", async () => {
    await seedSource({ withKnowledge: true });
    await seedKb({ shareable: true });
    const listing = await seedListing();

    const before = await getBuilderListingKnowledgeState(listing);
    expect(before.state).toBe("copied");

    // The owner flips the flag after the card was rendered.
    await updateBuilderTemplate(sourceAgent.id, { ...listing, sharedKnowledgeBaseId: null });

    const result = await installBuilderTemplate(listing, OTHER_ORG, INSTALLER);
    expect(result.kbState).toBe("empty");
  });
});

describe("installBuilderTemplate listing re-proof (real Postgres, #499)", () => {
  // The re-proof's lock semantics are the point: a committed flip must be
  // SEEN at insert time, and a mid-flight flip must make the install WAIT.
  // pg-mem has no row locking and only emulates READ COMMITTED, so the
  // interleavings below are only honest against real Postgres.
  const INSTALLER = "installer-user-1";
  const AUTHOR = "author-user-1";
  let sourceAgent: AgentEntry;

  const sourceRequirements: AgentRequirements = {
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

  const componentFixture = {
    component_id: "comp-src-1",
    component_type: "agent",
    name: "Source Agent",
    description: "The author's agent",
    current_version: 3,
    deleted_at: null,
  };

  /** The author's agent row + component/config mocks + the listing — the
   *  no-knowledge shape (the race test needs no KB machinery). */
  async function seedSource(): Promise<AgentEntry> {
    sourceAgent = await createAgent(
      {
        name: "Source Agent",
        description: "The author's agent",
        endpoint: "http://agentos.test/agui/comp-src-1",
        authMode: "jwt",
        origin: "builder",
        authorUserId: AUTHOR,
        remoteAgentId: "comp-src-1",
        requirements: sourceRequirements,
      },
      TEST_ORG,
    );
    builderMocks.getComponent.mockResolvedValue(componentFixture);
    builderMocks.getCurrentConfig.mockResolvedValue({
      id: "comp-src-1",
      name: "Source Agent",
      model: { id: "gpt-4o-mini", name: "OpenAIChat" },
      instructions: ["Be helpful."],
    });
    builderMocks.createComponent.mockResolvedValue({
      ...componentFixture,
      component_id: "comp-new-1",
      name: "Weather Pro",
      current_version: 1,
    });
    builderMocks.fetchKnowledgeConfig.mockResolvedValue({
      enabled: true,
      provider: "openai",
      model: "text-embedding-3-small",
    });
    return sourceAgent;
  }

  async function seedListing(): Promise<AgentTemplate> {
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: sourceAgent.id,
      authorUserId: AUTHOR,
      authorOrgId: TEST_ORG,
      card: { name: "Weather Pro", tagline: "Live forecasts", description: "Forecasts by city" },
    });
    return listing;
  }

  /** The container persists across this file's real-PG tests and
   *  beforeEach's cleanup ran against pg-mem — clear the tables the
   *  fixtures touch. */
  async function resetTables() {
    await query(`DELETE FROM agents`);
    await query(`DELETE FROM agent_templates`);
    await query(`DELETE FROM knowledge_bases`);
  }

  it("an install whose re-proof runs while the delete flip is mid-flight WAITS on the listing lock, then refuses — it never proceeds on the state the caller's read saw (real Postgres)", async (ctx) => {
    const restore = await useRealPostgres();
    if (!restore) {
      ctx.skip(); // Docker-less local environment only; CI must never skip
      return;
    }
    try {
      await resetTables();
      await seedSource();
      const listing = await seedListing();
      // The route's read: active. The flip below commits BEFORE the
      // install's re-proof acquires the lock (the holder keeps it
      // uncommitted until it deliberately releases), so the re-proof's
      // FOR UPDATE wait must end on the NEWEST committed row.
      const routeRead = await getTemplate(listing.id);
      expect(routeRead?.isActive).toBe(true);

      let pending!: Promise<BuilderInstallResult>;
      await withTransaction(async (holder) => {
        // The cascade's flip, mid-flight: uncommitted, holding the
        // listing row the re-proof's FOR UPDATE wants.
        await holder.query(
          `UPDATE agent_templates SET is_active = FALSE WHERE id = $1`,
          [listing.id],
        );
        pending = installBuilderTemplate(routeRead!, OTHER_ORG, INSTALLER);
        // Let the install reach its lock wait, then release (COMMIT) —
        // from here the re-proof re-reads the row and must see FALSE.
        await new Promise((resolve) => setTimeout(resolve, 150));
      });

      await expect(pending).rejects.toBeInstanceOf(
        BuilderSourceUnavailableError,
      );
      // No copy was minted behind the flip.
      expect(await listAgents(OTHER_ORG)).toHaveLength(0);
      expect(await findInstalledAgentId(listing.id, OTHER_ORG)).toBeNull();
      expect(builderMocks.createComponent).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("an install racing a live author-delete cascade NEVER lands an unstamped copy behind the flipped listing — whichever writer wins the listing lock (real Postgres)", async (ctx) => {
    const restore = await useRealPostgres();
    if (!restore) {
      ctx.skip(); // Docker-less local environment only; CI must never skip
      return;
    }
    try {
      await resetTables();
      const agent = await seedSource();
      const listing = await seedListing();
      const routeRead = await getTemplate(listing.id);

      // Both writers queued while the holder owns the listing row: the
      // install (its re-proof queues on FOR UPDATE) and the REAL
      // author-delete cascade (its flip — the cascade's FIRST statement —
      // queues on the same row). Releasing the holder lets them fight for
      // the lock; Postgres grants it to one of them and the fix makes
      // BOTH orders safe:
      //   - the cascade wins → its flip+stamp commit first → the
      //     install's re-proof reads the committed flip and refuses;
      //   - the install wins → its re-proof reads the still-live listing,
      //     the INSERT commits, and the cascade's flip — blocked on the
      //     lock this whole time — unblocks only AFTER that commit, so its
      //     tombstone stamp (which runs after the flip) snapshots the
      //     just-committed copy and stamps it like every other install.
      // The forbidden outcome — a committed copy with template_deleted_at
      // NULL behind is_active FALSE — is what the assertions pin either
      // way. (As a MUTATION test this kill is order-dependent: with the
      // refusal disabled, only the cascade-won order mints the forbidden
      // unstamped copy — in the install-won order the cascade's stamp
      // catches the copy and satisfies the disjunction. The committed-flip
      // pg-mem test and the lock-wait test above are the deterministic
      // mutant-killers.)
      let pendingInstall!: Promise<BuilderInstallResult>;
      let pendingCascade!: Promise<AgentTemplate | null>;
      await withTransaction(async (holder) => {
        await holder.query(
          `SELECT id FROM agent_templates WHERE id = $1 FOR UPDATE`,
          [listing.id],
        );
        pendingInstall = installBuilderTemplate(routeRead!, OTHER_ORG, INSTALLER);
        pendingCascade = unpublishBuilderTemplate(agent.id, {
          tombstoneInstalls: true,
        });
        await new Promise((resolve) => setTimeout(resolve, 150));
      });

      // Attach the install's rejection handler BEFORE awaiting the
      // cascade: in the cascade-won order the install's
      // BuilderSourceUnavailableError can settle while the cascade await
      // is still pending — if no handler is attached by then, Node fires
      // unhandledRejection and vitest fails the run even though this
      // test later handles the rejection and passes (the CI sighting
      // behind #559). Deriving the settled wrapper up front guarantees a
      // handler exists from the moment the rejection lands.
      const installSettled = pendingInstall.then(
        (value) => ({ ok: true as const, value }),
        (reason) => ({ ok: false as const, reason }),
      );

      const cascadeResult = await pendingCascade;
      expect(cascadeResult).not.toBeNull();
      expect(cascadeResult!.isActive).toBe(false);

      const settled = await installSettled;
      if (settled.ok) {
        // The install won the lock: its copy committed before the
        // cascade's stamp statement ran, so the stamp caught it.
        expect(settled.value.installed).toBe(true);
        const copy = await getAgent(settled.value.agent.id, OTHER_ORG);
        expect(copy?.templateRemovedAt).not.toBeNull();
        expect(copy?.templateRemovedAt).toBeInstanceOf(Date);
      } else {
        // The cascade won: the re-proof read the committed flip and
        // refused with the route's 400 posture — no copy exists at all.
        expect(settled.reason).toBeInstanceOf(BuilderSourceUnavailableError);
        expect(await listAgents(OTHER_ORG)).toHaveLength(0);
      }
    } finally {
      restore();
    }
  });
});

describe("getBuilderListingKnowledgeState (the installer card's KB preview)", () => {
  const AUTHOR = "author-user-1";
  const KB_OWNER = AUTHOR;
  const CONTRACT = { provider: "openai", model: "text-embedding-3-small" };

  const sourceRequirements = (withKnowledge: boolean): AgentRequirements => ({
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
  });

  const sourceConfig = (knowledgeRef?: string): Record<string, unknown> => ({
    id: "comp-src-1",
    name: "Source Agent",
    model: { id: "gpt-4o-mini", name: "OpenAIChat" },
    instructions: ["Be helpful."],
    add_history_to_context: true,
    num_history_runs: 10,
    ...(knowledgeRef ? { knowledge: { name: knowledgeRef } } : {}),
  });

  async function seed(opts: {
    withKnowledge?: boolean;
    kb?: { shareable: boolean };
    capability?: { enabled: boolean; provider: string; model: string };
    docs?: unknown[];
  } = {}) {
    const withKnowledge = opts.withKnowledge ?? false;
    const agent = await createAgent(
      {
        name: "Source Agent",
        description: "d",
        endpoint: "http://agentos.test/agui/comp-src-1",
        authMode: "jwt",
        origin: "builder",
        authorUserId: AUTHOR,
        remoteAgentId: "comp-src-1",
        requirements: sourceRequirements(withKnowledge),
      },
      TEST_ORG,
    );
    builderMocks.getComponent.mockResolvedValue({
      id: "comp-src-1",
      component_id: "comp-src-1",
      component_type: "agent",
      name: "Source Agent",
      current_version: 3,
      deleted_at: null,
    });
    let ref: string | undefined;
    let sharedKnowledgeBaseId: string | undefined;
    if (opts.kb) {
      const kb = await createKnowledgeBase(
        { name: "Company Policies", createdBy: KB_OWNER, shareableOnPublish: opts.kb.shareable },
        TEST_ORG,
      );
      ref = kb.storageKey;
      if (opts.kb.shareable) sharedKnowledgeBaseId = kb.id;
    }
    builderMocks.getCurrentConfig.mockResolvedValue(sourceConfig(ref));
    builderMocks.fetchKnowledgeConfig.mockResolvedValue(
      opts.capability ?? { enabled: true, ...CONTRACT },
    );
    builderMocks.fetchKnowledgeList.mockResolvedValue(opts.docs ?? []);
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: agent.id,
      authorUserId: AUTHOR,
      authorOrgId: TEST_ORG,
      card: { name: "Weather Pro", tagline: "t", description: "d", sharedKnowledgeBaseId },
    });
    return listing;
  }

  it("copied: the source KB's name + doc count + the embedding-key requirement", async () => {
    const listing = await seed({
      withKnowledge: true,
      kb: { shareable: true },
      docs: [{ id: "d1" }, { id: "d2" }, { id: "d3" }],
    });

    const preview = await getBuilderListingKnowledgeState(listing);

    expect(preview).toEqual({
      state: "copied",
      name: "Company Policies",
      docCount: 3,
      requiresEmbeddingKey: true,
      provider: "openai",
      model: "text-embedding-3-small",
    });
    // The doc count reads the SOURCE corpus (what a copy would carry).
    expect(builderMocks.fetchKnowledgeList).toHaveBeenCalledWith(
      (await listKnowledgeBases(TEST_ORG))[0].storageKey,
    );
  });

  it("empty: the listing name and requirement keep the source KB name private", async () => {
    const listing = await seed({ withKnowledge: true, kb: { shareable: false } });

    const preview = await getBuilderListingKnowledgeState(listing);

    expect(preview).toEqual({
      state: "empty",
      name: "Weather Pro",
      requiresEmbeddingKey: true,
      provider: "openai",
      model: "text-embedding-3-small",
    });
    expect(builderMocks.fetchKnowledgeList).not.toHaveBeenCalled();
  });

  it("none: no ref in the config never reads the capability signal or a KB", async () => {
    const listing = await seed({ withKnowledge: false });

    const preview = await getBuilderListingKnowledgeState(listing);

    expect(preview).toEqual({ state: "none" });
    expect(builderMocks.fetchKnowledgeConfig).not.toHaveBeenCalled();
    expect(builderMocks.fetchKnowledgeList).not.toHaveBeenCalled();
  });

  it("none: the source KB deleted (cascade) — the card shows nothing, silently", async () => {
    // The config carries a ref whose KB row is gone.
    const listing = await seed({ withKnowledge: true });
    builderMocks.getCurrentConfig.mockResolvedValue(sourceConfig("kb-gone000000"));

    const preview = await getBuilderListingKnowledgeState(listing);

    expect(preview).toEqual({ state: "none" });
  });

  it("none: a knowledge-disabled deployment previews the accepted degradation", async () => {
    const listing = await seed({
      withKnowledge: true,
      kb: { shareable: true },
      capability: { enabled: false, provider: "", model: "" },
    });

    const preview = await getBuilderListingKnowledgeState(listing);

    expect(preview).toEqual({ state: "none" });
  });

  it("source unavailable: the author's deleted agent row surfaces the typed error", async () => {
    const listing = await seed({ withKnowledge: false });
    await query(`DELETE FROM agents WHERE id = $1`, [listing.sourceAgentId]);

    await expect(getBuilderListingKnowledgeState(listing)).rejects.toBeInstanceOf(
      BuilderSourceUnavailableError,
    );
  });
});
