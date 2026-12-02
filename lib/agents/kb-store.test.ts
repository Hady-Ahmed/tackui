import { describe, it, expect, beforeEach } from "vitest";
import {
  createKnowledgeBase,
  getKnowledgeBase,
  getKnowledgeBaseByStorageKey,
  getKnowledgeBaseByStorageKeyCrossOrg,
  listKnowledgeBases,
  renameKnowledgeBase,
  deleteKnowledgeBase,
  createKnowledgeBaseInputSchema,
  createKnowledgeBaseBodySchema,
  renameKnowledgeBaseInputSchema,
  generateKbId,
  kbStorageKeyFor,
} from "./kb-store";
import type { KbEntry } from "./kb-store";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import { useRealPostgres } from "@/lib/db/test-postgres";

const TEST_ORG = "kb-test-org";
const OTHER_ORG = "kb-other-org";
const OWNER = "kb-user-1";

beforeEach(async () => {
  // pg-mem is fresh per file (vitest isolate:true); the deletes are
  // belt-and-braces, mirroring agent-store.test.ts's cleanup discipline.
  await runMigrations();
  await query(`DELETE FROM knowledge_bases`);
});

describe("generateKbId / kbStorageKeyFor", () => {
  it("generates 12-char lowercase hex ids, distinct across calls", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const id = generateKbId();
      expect(id).toMatch(/^[0-9a-f]{12}$/);
      ids.add(id);
    }
    expect(ids.size).toBe(100);
  });

  it("derives the storage_key convention for new KBs: kb-<id>", () => {
    expect(kbStorageKeyFor("abc123def456")).toBe("kb-abc123def456");
  });
});

describe("createKnowledgeBaseInputSchema", () => {
  it("accepts a valid input (no id / orgId / storageKey)", () => {
    const result = createKnowledgeBaseInputSchema.safeParse({
      name: "Docs",
      createdBy: OWNER,
    });
    expect(result.success).toBe(true);
  });

  it("strips client-forged id / orgId / storageKey (defense-in-depth)", () => {
    // The server generates id + storage_key and stamps orgId from the
    // session — none of them are acceptable from a client body (zod's
    // default .strip() drops the unknown keys).
    const hostile: unknown = JSON.parse(
      JSON.stringify({
        name: "Docs",
        createdBy: OWNER,
        id: "attacker-id",
        orgId: "attacker-org",
        storageKey: "kb-attacker",
      }),
    );
    const result = createKnowledgeBaseInputSchema.safeParse(hostile);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect("id" in result.data).toBe(false);
    expect("orgId" in result.data).toBe(false);
    expect("storageKey" in result.data).toBe(false);
  });

  it("rejects an empty or whitespace-only name", () => {
    expect(createKnowledgeBaseInputSchema.safeParse({ name: "", createdBy: OWNER }).success).toBe(false);
    expect(createKnowledgeBaseInputSchema.safeParse({ name: "   ", createdBy: OWNER }).success).toBe(false);
  });

  it("rejects a name over 100 chars", () => {
    expect(
      createKnowledgeBaseInputSchema.safeParse({ name: "x".repeat(101), createdBy: OWNER }).success,
    ).toBe(false);
  });

  it("rejects a missing or empty createdBy", () => {
    expect(createKnowledgeBaseInputSchema.safeParse({ name: "Docs" }).success).toBe(false);
    expect(createKnowledgeBaseInputSchema.safeParse({ name: "Docs", createdBy: "" }).success).toBe(false);
  });
});

describe("renameKnowledgeBaseInputSchema", () => {
  it("rejects an empty or too-long name", () => {
    expect(renameKnowledgeBaseInputSchema.safeParse({ name: "" }).success).toBe(false);
    expect(renameKnowledgeBaseInputSchema.safeParse({ name: "   " }).success).toBe(false);
    expect(renameKnowledgeBaseInputSchema.safeParse({ name: "x".repeat(101) }).success).toBe(false);
    expect(renameKnowledgeBaseInputSchema.safeParse({ name: "Renamed" }).success).toBe(true);
  });
});

describe("createKnowledgeBaseBodySchema", () => {
  it("accepts a name-only body (createdBy is server-stamped, not client-supplied)", () => {
    const result = createKnowledgeBaseBodySchema.safeParse({ name: "Docs" });
    expect(result.success).toBe(true);
  });

  it("strips client-forged id / orgId / storageKey / createdBy", () => {
    const hostile: unknown = JSON.parse(
      JSON.stringify({ name: "Docs", createdBy: "someone", id: "x", orgId: "y", storageKey: "kb-z" }),
    );
    const result = createKnowledgeBaseBodySchema.safeParse(hostile);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toEqual({ name: "Docs" });
  });

  it("rejects the same bad names the store input rejects", () => {
    expect(createKnowledgeBaseBodySchema.safeParse({ name: "" }).success).toBe(false);
    expect(createKnowledgeBaseBodySchema.safeParse({ name: "   " }).success).toBe(false);
    expect(createKnowledgeBaseBodySchema.safeParse({ name: "x".repeat(101) }).success).toBe(false);
    expect(createKnowledgeBaseBodySchema.safeParse({}).success).toBe(false);
  });
});

describe("createKnowledgeBase", () => {
  it("creates a KB with a server-generated id and kb-<id> storage_key", async () => {
    const created = await createKnowledgeBase(
      { name: "Team Docs", createdBy: OWNER },
      TEST_ORG,
    );
    expect(created.id).toMatch(/^[0-9a-f]{12}$/);
    expect(created.storageKey).toBe(kbStorageKeyFor(created.id));
    expect(created.name).toBe("Team Docs");
    expect(created.orgId).toBe(TEST_ORG);
    expect(created.createdBy).toBe(OWNER);
    expect(created.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(created.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const loaded = await getKnowledgeBase(created.id, TEST_ORG);
    expect(loaded).not.toBeNull();
    expect(loaded?.storageKey).toBe(created.storageKey);
  });

  it("lands the row with a pre-allocated opts.id, deriving its storage_key from it", async () => {
    const id = generateKbId();
    const created = await createKnowledgeBase(
      { name: "Pre-allocated Docs", createdBy: OWNER },
      TEST_ORG,
      { id },
    );
    expect(created.id).toBe(id);
    expect(created.storageKey).toBe(kbStorageKeyFor(id));
    // The pre-allocated id is what the org-scoped read resolves.
    const loaded = await getKnowledgeBase(id, TEST_ORG);
    expect(loaded?.name).toBe("Pre-allocated Docs");
  });

  it("throws loudly on a malformed opts.id (a programming error — the only legit source is generateKbId)", async () => {
    await expect(
      createKnowledgeBase(
        { name: "Bad Docs", createdBy: OWNER },
        TEST_ORG,
        { id: "not-a-kb-id" },
      ),
    ).rejects.toThrow(/12-char lowercase hex/);
    // Uppercase hex is off-convention too.
    await expect(
      createKnowledgeBase(
        { name: "Bad Docs", createdBy: OWNER },
        TEST_ORG,
        { id: "ABC123DEF456" },
      ),
    ).rejects.toThrow(/12-char lowercase hex/);
    // The rejection is pre-write: nothing was created.
    expect(await listKnowledgeBases(TEST_ORG)).toHaveLength(0);
  });

  it("trims the name", async () => {
    const created = await createKnowledgeBase(
      { name: "  Padded Docs  ", createdBy: OWNER },
      TEST_ORG,
    );
    expect(created.name).toBe("Padded Docs");
  });

  it("rejects invalid input through the store (zod throws)", async () => {
    await expect(
      createKnowledgeBase({ name: "", createdBy: OWNER }, TEST_ORG),
    ).rejects.toThrow();
    await expect(
      createKnowledgeBase({ name: "Docs", createdBy: "" }, TEST_ORG),
    ).rejects.toThrow();
  });

  it("gives two KBs distinct ids and distinct storage keys", async () => {
    const one = await createKnowledgeBase({ name: "One", createdBy: OWNER }, TEST_ORG);
    const two = await createKnowledgeBase({ name: "Two", createdBy: OWNER }, TEST_ORG);
    expect(one.id).not.toBe(two.id);
    expect(one.storageKey).not.toBe(two.storageKey);
  });

  it("enforces the storage_key UNIQUE constraint at the DB level", async () => {
    const created = await createKnowledgeBase({ name: "One", createdBy: OWNER }, TEST_ORG);
    // The corpus namespace is service-wide (one shared AgentOS), so the
    // unique index spans orgs — even a different org cannot claim the
    // same vector-store name.
    await expect(
      query(
        `INSERT INTO knowledge_bases (id, org_id, name, storage_key)
         VALUES ('other-id', $1, 'Clash', $2)`,
        [OTHER_ORG, created.storageKey],
      ),
    ).rejects.toThrow();
  });
});

describe("getKnowledgeBase", () => {
  it("returns null for an unknown id", async () => {
    expect(await getKnowledgeBase("nonexistent", TEST_ORG)).toBeNull();
  });

  it("is org-scoped — another org cannot read the row", async () => {
    const created = await createKnowledgeBase({ name: "Docs", createdBy: OWNER }, TEST_ORG);
    expect(await getKnowledgeBase(created.id, OTHER_ORG)).toBeNull();
    expect(await getKnowledgeBase(created.id, TEST_ORG)).not.toBeNull();
  });
});

describe("listKnowledgeBases", () => {
  it("lists only the org's KBs", async () => {
    const one = await createKnowledgeBase({ name: "One", createdBy: OWNER }, TEST_ORG);
    await createKnowledgeBase({ name: "Other org's", createdBy: OWNER }, OTHER_ORG);
    const two = await createKnowledgeBase({ name: "Two", createdBy: OWNER }, TEST_ORG);

    const list = await listKnowledgeBases(TEST_ORG);
    expect(list).toHaveLength(2);
    expect(new Set(list.map((k: KbEntry) => k.id))).toEqual(new Set([one.id, two.id]));
  });

  it("returns an empty list for an org with no KBs", async () => {
    expect(await listKnowledgeBases(TEST_ORG)).toEqual([]);
  });
});

describe("renameKnowledgeBase", () => {
  it("renames without touching the storage_key", async () => {
    const created = await createKnowledgeBase({ name: "Before", createdBy: OWNER }, TEST_ORG);
    const renamed = await renameKnowledgeBase(created.id, { name: "After" }, TEST_ORG);
    expect(renamed?.name).toBe("After");
    expect(renamed?.storageKey).toBe(created.storageKey);
    expect(renamed?.id).toBe(created.id);
    // updated_at moves forward (never backwards); created_at is stable.
    expect(new Date(renamed!.updatedAt).getTime()).toBeGreaterThanOrEqual(
      new Date(created.createdAt).getTime(),
    );
    const loaded = await getKnowledgeBase(created.id, TEST_ORG);
    expect(loaded?.name).toBe("After");
  });

  it("returns null for an unknown id", async () => {
    expect(await renameKnowledgeBase("nonexistent", { name: "X" }, TEST_ORG)).toBeNull();
  });

  it("is org-scoped — another org cannot rename the row", async () => {
    const created = await createKnowledgeBase({ name: "Before", createdBy: OWNER }, TEST_ORG);
    expect(await renameKnowledgeBase(created.id, { name: "Hijacked" }, OTHER_ORG)).toBeNull();
    expect((await getKnowledgeBase(created.id, TEST_ORG))?.name).toBe("Before");
  });

  it("rejects an invalid name through the store (zod throws)", async () => {
    const created = await createKnowledgeBase({ name: "Docs", createdBy: OWNER }, TEST_ORG);
    await expect(renameKnowledgeBase(created.id, { name: "" }, TEST_ORG)).rejects.toThrow();
    await expect(renameKnowledgeBase(created.id, { name: "   " }, TEST_ORG)).rejects.toThrow();
  });
});

describe("shareable_on_publish (publish core #416)", () => {
  it("defaults to false — new KBs share nothing until the owner flips the flag", async () => {
    const created = await createKnowledgeBase({ name: "Docs", createdBy: OWNER }, TEST_ORG);
    expect(created.shareableOnPublish).toBe(false);
    const loaded = await getKnowledgeBase(created.id, TEST_ORG);
    expect(loaded?.shareableOnPublish).toBe(false);
  });

  it("persists an explicit shareable=true create-time value (store-level input)", async () => {
    // The WIRE schema strips this field (server-stamped, like createdBy);
    // the store's full input schema accepts it — e.g. a future backfill
    // or an internal flow that copies a KB.
    const created = await createKnowledgeBase(
      { name: "Open Docs", createdBy: OWNER, shareableOnPublish: true },
      TEST_ORG,
    );
    expect(created.shareableOnPublish).toBe(true);
  });

  it("toggles the flag without touching the name", async () => {
    const created = await createKnowledgeBase({ name: "Docs", createdBy: OWNER }, TEST_ORG);
    const on = await renameKnowledgeBase(created.id, { shareableOnPublish: true }, TEST_ORG);
    expect(on?.name).toBe("Docs");
    expect(on?.shareableOnPublish).toBe(true);
    // An explicit false must land (COALESCE preserves the stored value for
    // ABSENT keys, not for explicit values).
    const off = await renameKnowledgeBase(created.id, { shareableOnPublish: false }, TEST_ORG);
    expect(off?.shareableOnPublish).toBe(false);
  });

  it("renames without resetting the flag (absent keys preserve stored values)", async () => {
    const created = await createKnowledgeBase(
      { name: "Docs", createdBy: OWNER, shareableOnPublish: true },
      TEST_ORG,
    );
    const renamed = await renameKnowledgeBase(created.id, { name: "Renamed" }, TEST_ORG);
    expect(renamed?.name).toBe("Renamed");
    expect(renamed?.shareableOnPublish).toBe(true);
  });

  it("rejects a patch with no fields (at least one required)", async () => {
    const created = await createKnowledgeBase({ name: "Docs", createdBy: OWNER }, TEST_ORG);
    await expect(renameKnowledgeBase(created.id, {}, TEST_ORG)).rejects.toThrow();
  });
});

describe("deleteKnowledgeBase", () => {
  it("deletes the row and reports it", async () => {
    const created = await createKnowledgeBase({ name: "Docs", createdBy: OWNER }, TEST_ORG);
    expect(await deleteKnowledgeBase(created.id, TEST_ORG)).toBe(true);
    expect(await getKnowledgeBase(created.id, TEST_ORG)).toBeNull();
  });

  it("reports false for an unknown id", async () => {
    expect(await deleteKnowledgeBase("nonexistent", TEST_ORG)).toBe(false);
  });

  it("is org-scoped — another org cannot delete the row", async () => {
    const created = await createKnowledgeBase({ name: "Docs", createdBy: OWNER }, TEST_ORG);
    expect(await deleteKnowledgeBase(created.id, OTHER_ORG)).toBe(false);
    expect(await getKnowledgeBase(created.id, TEST_ORG)).not.toBeNull();
  });
});

describe("getKnowledgeBaseByStorageKey", () => {
  it("finds the row by its storage_key", async () => {
    const created = await createKnowledgeBase({ name: "ByKey", createdBy: OWNER }, TEST_ORG);
    const found = await getKnowledgeBaseByStorageKey(created.storageKey, TEST_ORG);
    expect(found?.id).toBe(created.id);
    expect(found?.name).toBe("ByKey");
  });

  it("is org-scoped — a foreign org's row does not resolve", async () => {
    // storage_key is globally UNIQUE, but the lookup is org-scoped: the
    // corpus namespace is service-wide while the registry row is not.
    const created = await createKnowledgeBase({ name: "Mine", createdBy: OWNER }, TEST_ORG);
    expect(await getKnowledgeBaseByStorageKey(created.storageKey, OTHER_ORG)).toBeNull();
  });

  it("returns null for an unknown storage key (a never-registered corpus)", async () => {
    expect(await getKnowledgeBaseByStorageKey("kb-nothing", TEST_ORG)).toBeNull();
  });
});

describe("getKnowledgeBaseByStorageKeyCrossOrg", () => {
  it("resolves the row across orgs — the builder install's source-KB lookup", async () => {
    // The listing's config names a corpus whose KB row lives in the
    // AUTHOR's org (unknown to the installer); storage_key is globally
    // UNIQUE, so the lookup is safe by construction and returns exactly
    // the row the ref means.
    const created = await createKnowledgeBase({ name: "Shared", createdBy: OWNER }, TEST_ORG);
    const found = await getKnowledgeBaseByStorageKeyCrossOrg(created.storageKey);
    expect(found?.id).toBe(created.id);
    expect(found?.orgId).toBe(TEST_ORG);
    expect(found?.shareableOnPublish).toBe(false);
  });

  it("returns null when the source KB row is gone (the delete cascade)", async () => {
    expect(await getKnowledgeBaseByStorageKeyCrossOrg("kb-gone000000")).toBeNull();
  });
});

describe("kb-store (real Postgres)", () => {
  it("create / get / rename / delete round-trip through real Postgres", async (ctx) => {
    const restore = await useRealPostgres();
    if (!restore) {
      ctx.skip(); // Docker-less local environment only; CI must never skip
      return;
    }
    try {
      await query(`DELETE FROM knowledge_bases`);
      const created = await createKnowledgeBase(
        { name: "Real Docs", createdBy: OWNER },
        TEST_ORG,
      );
      expect(created.storageKey).toBe(kbStorageKeyFor(created.id));

      const loaded = await getKnowledgeBase(created.id, TEST_ORG);
      expect(loaded?.name).toBe("Real Docs");
      expect(loaded?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

      const renamed = await renameKnowledgeBase(created.id, { name: "Renamed" }, TEST_ORG);
      expect(renamed?.name).toBe("Renamed");
      expect(renamed?.storageKey).toBe(created.storageKey);

      expect(await deleteKnowledgeBase(created.id, TEST_ORG)).toBe(true);
      expect(await getKnowledgeBase(created.id, TEST_ORG)).toBeNull();
    } finally {
      await query(`DELETE FROM knowledge_bases`);
      restore();
    }
  });
});
