import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { newDb, type IMemoryDb } from "pg-mem";
import {
  runMigrations,
  listAppliedMigrations,
} from "./migrate";
import { setTestDb, query, closePool, withTransaction, type PgClient } from "./pg";
import { registerPgMemShims } from "./pg-test-shim";
import { useRealPostgres } from "./test-postgres";

let db: IMemoryDb;

beforeEach(() => {
  db = newDb();
  registerPgMemShims(db);
  const { Pool } = db.adapters.createPg();
  const pool = new Pool();
  const client = Object.assign(pool, { release: () => {} }) as unknown as PgClient;
  setTestDb(client);
});

afterEach(async () => {
  setTestDb(null);
  await closePool();
});

describe("runMigrations", () => {
  it("applies 0001–0037 migrations, creates all expected tables", async () => {
    const result = await runMigrations();
    expect(result.applied).toEqual(["0001", "0002", "0003", "0004", "0006", "0007", "0008", "0009", "0010", "0011", "0012", "0013", "0014", "0015", "0016", "0017", "0018", "0019", "0020", "0021", "0022", "0023", "0024", "0025", "0026", "0027", "0028", "0029", "0030", "0031", "0032", "0033", "0034", "0035", "0036", "0037"]);
    expect(result.skipped).toEqual([]);

    const tables = await query<{ table_name: string }>(`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
      ORDER BY table_name
    `);
    const names = tables.rows.map((r) => r.table_name);
    expect(names).toContain("schema_migrations");
    expect(names).toContain("agents");
    expect(names).toContain("agent_templates");
    expect(names).toContain("agent_runs");
    expect(names).toContain("run_state");
    expect(names).toContain("thread_messages");
    expect(names).toContain("thread_metadata");
    expect(names).toContain("deleted_threads");
    expect(names).toContain("subscriptions");
    expect(names).toContain("credentials");
    expect(names).toContain("connectors");
    expect(names).toContain("knowledge_bases");
    expect(names).toContain("catalog_reports");
    expect(names).toContain("missions");
    expect(names).toContain("mission_cycles");
    expect(names).toContain("mission_memory");
    expect(names).toContain("mission_spending");
    expect(names).toContain("mission_triggers");
    expect(names).toContain("mission_trigger_deliveries");
    expect(names).toContain("mission_events");
    expect(names).toContain("mission_messages");
    expect(names).toContain("mission_blockers");
    expect(names).toContain("artifacts");
    expect(names).toContain("mission_commands");
    expect(names).toContain("oauth_connections");
    expect(names).toContain("oauth_states");
  });

  it("records each applied migration in schema_migrations", async () => {
    await runMigrations();
    const applied = await listAppliedMigrations();
    expect(applied).toHaveLength(36);
    expect(applied[0].id).toBe("0001");
    expect(applied[0].filename).toBe("0001_init.sql");
    expect(applied[1].id).toBe("0002");
    expect(applied[1].filename).toBe("0002_org_id_not_null.sql");
    expect(applied[2].id).toBe("0003");
    expect(applied[2].filename).toBe("0003_agent_id_org_scoped.sql");
    expect(applied[3].id).toBe("0004");
    expect(applied[3].filename).toBe("0004_subscriptions.sql");
    expect(applied[4].id).toBe("0006");
    expect(applied[4].filename).toBe("0006_agent_auth.sql");
    expect(applied[5].id).toBe("0007");
    expect(applied[5].filename).toBe("0007_agent_jwt_scopes.sql");
    expect(applied[6].id).toBe("0008");
    expect(applied[6].filename).toBe("0008_drop_langgraph_kind.sql");
    expect(applied[7].id).toBe("0009");
    expect(applied[7].filename).toBe("0009_drop_agent_kind.sql");
    expect(applied[8].id).toBe("0010");
    expect(applied[8].filename).toBe("0010_agent_catalog.sql");
    expect(applied[9].id).toBe("0011");
    expect(applied[9].filename).toBe("0011_template_tombstones.sql");
    expect(applied[10].id).toBe("0012");
    expect(applied[10].filename).toBe("0012_paid_daily_quota.sql");
    expect(applied[11].id).toBe("0013");
    expect(applied[11].filename).toBe("0013_agent_builder.sql");
    expect(applied[13].id).toBe("0015");
    expect(applied[13].filename).toBe("0015_template_install_unique.sql");
    expect(applied[14].id).toBe("0016");
    expect(applied[14].filename).toBe("0016_run_id_unique_per_thread.sql");
    expect(applied[15].id).toBe("0017");
    expect(applied[15].filename).toBe("0017_deleted_threads_tombstones.sql");
    expect(applied[16].id).toBe("0018");
    expect(applied[16].filename).toBe("0018_knowledge_bases.sql");
    expect(applied[17].id).toBe("0019");
    expect(applied[17].filename).toBe("0019_builder_publish.sql");
    expect(applied[18].id).toBe("0020");
    expect(applied[18].filename).toBe("0020_catalog_reports.sql");
    expect(applied[19].id).toBe("0021");
    expect(applied[19].filename).toBe("0021_component_version_stamps.sql");
    expect(applied[20].id).toBe("0022");
    expect(applied[20].filename).toBe("0022_missions.sql");
    expect(applied[21].id).toBe("0023");
    expect(applied[21].filename).toBe("0023_artifacts.sql");
    expect(applied[22].id).toBe("0024");
    expect(applied[22].filename).toBe("0024_oauth_connections.sql");
    expect(applied[23].id).toBe("0025");
    expect(applied[23].filename).toBe(
      "0025_mission_notification_dedupe.sql",
    );
    // applied_at is returned as a Date by pg-mem and as an ISO string by real
    // pg (depending on driver parsing). Accept both.
    const appliedAt = applied[0].applied_at;
    const iso = appliedAt instanceof Date ? appliedAt.toISOString() : String(appliedAt);
    expect(iso).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
  it("is idempotent — second run reports skipped, no new inserts", async () => {
    const first = await runMigrations();
    const second = await runMigrations();
    expect(first.applied).toEqual(["0001", "0002", "0003", "0004", "0006", "0007", "0008", "0009", "0010", "0011", "0012", "0013", "0014", "0015", "0016", "0017", "0018", "0019", "0020", "0021", "0022", "0023", "0024", "0025", "0026", "0027", "0028", "0029", "0030", "0031", "0032", "0033", "0034", "0035", "0036", "0037"]);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(["0001", "0002", "0003", "0004", "0006", "0007", "0008", "0009", "0010", "0011", "0012", "0013", "0014", "0015", "0016", "0017", "0018", "0019", "0020", "0021", "0022", "0023", "0024", "0025", "0026", "0027", "0028", "0029", "0030", "0031", "0032", "0033", "0034", "0035", "0036", "0037"]);

    const applied = await listAppliedMigrations();
    expect(applied).toHaveLength(36);
  });

  it("creates the agents table with the documented columns", async () => {
    await runMigrations();
    const cols = await query<{ column_name: string; data_type: string }>(`
      SELECT column_name, data_type
      FROM information_schema.columns
      WHERE table_name = 'agents'
      ORDER BY ordinal_position
    `);
    const colMap = new Map(cols.rows.map((r) => [r.column_name, r.data_type]));
    expect(colMap.get("id")).toBe("text");
    expect(colMap.get("name")).toBe("text");
    expect(colMap.get("endpoint")).toBe("text");
    // `kind` was dropped by migration 0009 (single-kind agents).
    expect(colMap.has("kind")).toBe(false);
    // pg-mem returns "timestamptz"; real PG normalizes to "timestamp with time zone".
    // Both refer to the same type.
    expect(["timestamptz", "timestamp with time zone"]).toContain(colMap.get("created_at"));
    expect(["timestamptz", "timestamp with time zone"]).toContain(colMap.get("updated_at"));
    expect(colMap.get("org_id")).toBe("text");
    // Catalog provenance (0010): which template the agent was installed
    // from + the template's updated_at snapshot at install/last-sync.
    expect(colMap.get("source_template_id")).toBe("text");
    expect(["timestamptz", "timestamp with time zone"]).toContain(
      colMap.get("installed_template_updated_at"),
    );
    // The #446 version stamps (0021): the source-side component-version
    // stamp and the installed row's recorded copy. Integer, NULL-able —
    // NULL is the "never stamped" state the comparison rules null-guard.
    expect(colMap.get("component_version")).toBe("integer");
    expect(colMap.get("installed_source_version")).toBe("integer");
  });

  it("renames the OAuth connection columns to provider-neutral names", async () => {
    await runMigrations();
    const columns = await query<{ column_name: string }>(`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_name = 'oauth_connections'
    `);
    const names = columns.rows.map((row) => row.column_name);
    expect(names).toContain("app_key_encrypted");
    expect(names).toContain("account_id");
    expect(names).toContain("account_name");
    expect(names).not.toContain("keystring_encrypted");
    expect(names).not.toContain("shop_id");
    expect(names).not.toContain("shop_name");
  });

  it("stores JSONB in agent_runs.events", async () => {
    await runMigrations();
    // node-postgres stringifies JSON params for JSONB columns, but pg-mem
    // handles them differently. Stringify explicitly for portability.
    const events = JSON.stringify([{ type: "RUN_STARTED" }]);
    const input = JSON.stringify({ hello: "world" });
    await query(
      `INSERT INTO agent_runs (thread_id, run_id, events, input)
       VALUES ($1, $2, $3::jsonb, $4::jsonb)`,
      ["t1", "r1", events, input],
    );
    const result = await query<{ events: unknown[]; input: { hello: string } }>(
      "SELECT events, input FROM agent_runs WHERE run_id = $1",
      ["r1"],
    );
    expect(result.rows[0].events).toEqual([{ type: "RUN_STARTED" }]);
    expect(result.rows[0].input.hello).toBe("world");
  });

  // pg-mem doesn't expose index metadata via the pg_catalog tables (it
  // tracks indexes internally but doesn't surface them through the standard
  // views). The migration SQL parsing itself is covered by the other tests
  // in this file; actual index presence is asserted against a real
  // Postgres via testcontainers (skips with a note when Docker is down).
  it("creates the thread_metadata indexes for user_id and org_id", async (ctx) => {
    const restore = await useRealPostgres();
    if (!restore) {
      ctx.skip();
      return;
    }
    try {
      await runMigrations();
      const indexes = await query<{ indexname: string }>(`
        SELECT i.relname as indexname
        FROM pg_index x
        JOIN pg_class c ON c.oid = x.indrelid
        JOIN pg_class i ON i.oid = x.indexrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relname = 'thread_metadata'
          AND n.nspname = 'public'
        ORDER BY indexname
      `);
      const names = indexes.rows.map((r) => r.indexname);
      expect(names).toContain("idx_thread_metadata_user_id");
      expect(names).toContain("idx_thread_metadata_org_id");
    } finally {
      restore();
    }
  });

  it("creates the mission claim, one-open-blocker, and notification indexes (0022/0025)", async (ctx) => {
    const restore = await useRealPostgres();
    if (!restore) {
      ctx.skip();
      return;
    }
    try {
      await runMigrations();
      const indexes = await query<{
        indexname: string;
        indexdef: string;
        isunique: boolean;
      }>(`
        SELECT i.relname AS indexname,
               pg_get_indexdef(i.oid) AS indexdef,
               x.indisunique AS isunique
        FROM pg_index x
        JOIN pg_class c ON c.oid = x.indrelid
        JOIN pg_class i ON i.oid = x.indexrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname IN ('missions', 'mission_blockers', 'mission_events')
      `);
      const byName = new Map(indexes.rows.map((r) => [r.indexname, r]));
      expect(byName.get("idx_missions_due")?.indexdef).toContain("status");
      expect(byName.get("idx_missions_due")?.indexdef).toContain("queued");
      expect(byName.get("idx_missions_due")?.indexdef).toContain("waiting");
      expect(byName.get("idx_missions_lease")?.indexdef).toContain(
        "lease_owner IS NOT NULL",
      );
      expect(byName.get("mission_one_open_blocker")?.isunique).toBe(true);
      expect(byName.get("mission_one_open_blocker")?.indexdef).toContain(
        "status = 'open'::text",
      );
      expect(byName.get("mission_notification_dedupe")?.isunique).toBe(true);
      expect(byName.get("mission_notification_dedupe")?.indexdef).toContain(
        "notification_sent",
      );
    } finally {
      restore();
    }
  });

  it("creates knowledge_bases with the documented columns (0018)", async () => {
    await runMigrations();
    const cols = await query<{ column_name: string; data_type: string }>(`
      SELECT column_name, data_type
      FROM information_schema.columns
      WHERE table_name = 'knowledge_bases'
      ORDER BY ordinal_position
    `);
    const colMap = new Map(cols.rows.map((r) => [r.column_name, r.data_type]));
    expect(colMap.get("id")).toBe("text");
    expect(colMap.get("org_id")).toBe("text");
    expect(colMap.get("name")).toBe("text");
    expect(colMap.get("storage_key")).toBe("text");
    expect(colMap.get("created_by")).toBe("text");
    // shareable_on_publish (0019, the publish batch): owner-controlled
    // shareability, default FALSE — deliberately deferred from the 0018
    // batch so the column shipped together with the flow that reads it.
    // pg-mem reports "bool"; real PG normalizes to "boolean".
    expect(["bool", "boolean"]).toContain(colMap.get("shareable_on_publish"));
    expect(["timestamptz", "timestamp with time zone"]).toContain(
      colMap.get("created_at"),
    );
    expect(["timestamptz", "timestamp with time zone"]).toContain(
      colMap.get("updated_at"),
    );
  });

  it("adds the builder-publish columns to agent_templates and knowledge_bases (0019)", async () => {
    await runMigrations();
    const cols = await query<{ column_name: string; data_type: string }>(`
      SELECT column_name, data_type
      FROM information_schema.columns
      WHERE table_name = 'agent_templates'
      ORDER BY ordinal_position
    `);
    const colMap = new Map(cols.rows.map((r) => [r.column_name, r.data_type]));
    expect(colMap.get("origin")).toBe("text");
    expect(colMap.get("source_agent_id")).toBe("text");
    expect(colMap.get("author_user_id")).toBe("text");
    expect(colMap.get("author_org_id")).toBe("text");

    // Additive under old code: pre-0019 rows read as platform, and the
    // shareable flag defaults FALSE for every existing KB row.
    await query(
      `INSERT INTO agent_templates (id, slug, name, tagline, description, endpoint)
       VALUES ('legacy-tpl', 'legacy-tpl', 'Legacy', 't', 'd', 'http://localhost:8000/agent')`,
    );
    const legacy = await query<{ origin: string; source_agent_id: string | null }>(
      `SELECT origin, source_agent_id FROM agent_templates WHERE id = 'legacy-tpl'`,
    );
    expect(legacy.rows[0].origin).toBe("platform");
    expect(legacy.rows[0].source_agent_id).toBeNull();
    await query(`DELETE FROM agent_templates WHERE id = 'legacy-tpl'`);

    await query(
      `INSERT INTO knowledge_bases (id, org_id, name, storage_key)
       VALUES ('legacy-kb', 'legacy-org', 'Legacy KB', 'kb-legacy-kb')`,
    );
    const legacyKb = await query<{ shareable_on_publish: boolean }>(
      `SELECT shareable_on_publish FROM knowledge_bases WHERE id = 'legacy-kb'`,
    );
    expect(legacyKb.rows[0].shareable_on_publish).toBe(false);
    await query(`DELETE FROM knowledge_bases WHERE id = 'legacy-kb'`);
  });

  it("creates catalog_reports with the documented columns (0020)", async () => {
    await runMigrations();
    const cols = await query<{ column_name: string; data_type: string; is_nullable: string }>(
      `SELECT column_name, data_type, is_nullable
       FROM information_schema.columns
       WHERE table_name = 'catalog_reports'
       ORDER BY ordinal_position`,
    );
    const byName = new Map(cols.rows.map((r) => [r.column_name, r]));
    expect(byName.get("id")?.data_type).toBe("text");
    expect(byName.get("status")?.data_type).toBe("text");
    // (Nullability is pinned FUNCTIONALLY below, not via metadata —
    // pg-mem's information_schema doesn't report is_nullable for plain
    // nullable columns.)

    // A fresh row lands open with its timestamps server-defaulted, and
    // the nullable columns actually accept NULL (note / resolved_at /
    // resolved_by — the dismissal bookkeeping starts unstamped).
    await query(
      `INSERT INTO catalog_reports (id, template_id, reporter_user_id, reason)
       VALUES ('rpt-1', 'tpl-1', 'reporter-1', 'spam')`,
    );
    const row = await query<{
      status: string;
      note: string | null;
      created_at: unknown;
      resolved_at: string | null;
      resolved_by: string | null;
    }>(`SELECT status, note, created_at, resolved_at, resolved_by FROM catalog_reports WHERE id = 'rpt-1'`);
    expect(row.rows[0].status).toBe("open");
    expect(row.rows[0].note).toBeNull();
    expect(row.rows[0].created_at).toBeTruthy();
    expect(row.rows[0].resolved_at).toBeNull();
    expect(row.rows[0].resolved_by).toBeNull();

    // The NOT NULL columns refuse absence.
    await expect(
      query(`INSERT INTO catalog_reports (id, reporter_user_id, reason) VALUES ('rpt-2', 'r', 'spam')`),
    ).rejects.toThrow();
    await query(`DELETE FROM catalog_reports WHERE id = 'rpt-1'`);
  });
});

/* ---------------------------------------------------------------------- */
/* 0018 backfill — one KB row per DISTINCT legacy corpus referenced by a   */
/* knowledge-attached builder agent.                                       */
/* ---------------------------------------------------------------------- */

const SEED_LEGACY_AGENTS_SQL = `
  INSERT INTO agents (id, name, endpoint, org_id, origin, author_user_id, remote_agent_id, requirements)
  VALUES
    -- org1: two builder agents, each with its own knowledge corpus.
    ('kbseed-a1', 'Corpus Agent', 'http://localhost:8000/agent', 'kbseed-org1', 'builder', 'kbseed-user-1', 'kbseed-compa', $1::jsonb),
    ('kbseed-a2', 'Other Corpus Agent', 'http://localhost:8000/agent', 'kbseed-org1', 'builder', 'kbseed-user-2', 'kbseed-compb', $1::jsonb),
    -- org1: builder WITHOUT knowledge — no corpus, no row.
    ('kbseed-a3', 'No Knowledge Agent', 'http://localhost:8000/agent', 'kbseed-org1', 'builder', 'kbseed-user-1', 'kbseed-compc', '{}'::jsonb),
    -- org1: knowledge-attached but NOT a builder agent — legacy corpora
    -- only ever come from the builder.
    ('kbseed-a4', 'Manual Agent', 'http://localhost:8000/agent', 'kbseed-org1', 'manual', 'kbseed-user-1', 'kbseed-compd', $1::jsonb),
    -- org2: builder agent with a NULL author — the KB row's created_by
    -- must be NULL, not dropped.
    ('kbseed-a5', 'Null Author Agent', 'http://localhost:8000/agent', 'kbseed-org2', 'builder', null, 'kbseed-compe', $1::jsonb),
    -- org1: TWO builders sharing one corpus (same remote_agent_id) — the
    -- DISTINCT backfill mints exactly ONE row for the pair. Authors and
    -- names are swapped on purpose so the min() name tie-break and the
    -- min() author tie-break resolve from DIFFERENT source rows.
    ('kbseed-a6', 'Shared Corpus Agent A', 'http://localhost:8000/agent', 'kbseed-org1', 'builder', 'kbseed-user-2', 'kbseed-compf', $1::jsonb),
    ('kbseed-a7', 'Shared Corpus Agent B', 'http://localhost:8000/agent', 'kbseed-org1', 'builder', 'kbseed-user-1', 'kbseed-compf', $1::jsonb),
    -- org1: builder whose snapshot's knowledge is JSON null — malformed,
    -- mints no row (the ->>'provider' guard).
    ('kbseed-a8', 'Null Knowledge Agent', 'http://localhost:8000/agent', 'kbseed-org1', 'builder', 'kbseed-user-1', 'kbseed-compg', '{"knowledge": null}'::jsonb)
`;

const LEGACY_REQUIREMENTS = JSON.stringify({
  model: {
    provider: "openai",
    id: "gpt-4o",
    platformTier: true,
    requiresKey: true,
    depKey: "openai_api_key",
    name: "OpenAIChat",
  },
  tools: [],
  connectors: [],
  knowledge: { provider: "openai", model: "text-embedding-3-small" },
});

/**
 * Re-run ONLY the 0018 file against the current database: the migration
 * runner has already applied it (before seeding), so drop the table and
 * un-record the migration, then execute the file's actual bytes. This
 * exercises the real migration text end to end — not a reimplementation.
 */
async function rerunMigration0018(): Promise<void> {
  const sql = await readFile(
    join(process.cwd(), "lib", "db", "migrations", "0018_knowledge_bases.sql"),
    "utf8",
  );
  // pg-mem quirk: DROP TABLE leaves constraint-born index names in its
  // catalog, so the re-created table's inline PK collides on re-create
  // ("relation knowledge_bases_pkey already exists") and stale standalone
  // index names would make IF NOT EXISTS skip attaching them. Real
  // Postgres drops a table's indexes with it, so these are no-ops there.
  await query(`DROP TABLE IF EXISTS knowledge_bases`);
  await query(`DROP INDEX IF EXISTS knowledge_bases_pkey`);
  await query(`DROP INDEX IF EXISTS knowledge_bases_storage_key_uniq`);
  await query(`DROP INDEX IF EXISTS idx_knowledge_bases_org_id`);
  await query(`DELETE FROM schema_migrations WHERE id = '0018'`);
  await withTransaction((tx) => tx.query(sql));
}

async function seedLegacyAgents(): Promise<void> {
  await query(SEED_LEGACY_AGENTS_SQL, [LEGACY_REQUIREMENTS]);
}

interface BackfillRow {
  id: string;
  org_id: string;
  name: string;
  storage_key: string;
  created_by: string | null;
}

/** The assertions shared by the pg-mem and real-Postgres backfill tests. */
async function expectLegacyBackfillRows(): Promise<void> {
  const rows = await query<BackfillRow>(
    `SELECT id, org_id, name, storage_key, created_by
     FROM knowledge_bases ORDER BY storage_key ASC`,
  );
  // Exactly the referenced corpora: no row for the knowledge-less builder,
  // none for the manual agent, none for the malformed null-knowledge
  // snapshot, none for unreferenced corpora.
  expect(rows.rows).toHaveLength(4);
  const byKey = new Map(rows.rows.map((r) => [r.storage_key, r]));
  expect(byKey.get("kb-kbseed-compa")).toMatchObject({
    org_id: "kbseed-org1",
    name: "Corpus Agent — Knowledge",
    created_by: "kbseed-user-1",
  });
  expect(byKey.get("kb-kbseed-compb")).toMatchObject({
    org_id: "kbseed-org1",
    name: "Other Corpus Agent — Knowledge",
    created_by: "kbseed-user-2",
  });
  // A null author backfills to a NULL created_by, not a dropped row.
  expect(byKey.get("kb-kbseed-compe")).toMatchObject({
    org_id: "kbseed-org2",
    name: "Null Author Agent — Knowledge",
    created_by: null,
  });
  // Two same-org builders sharing one corpus backfill to exactly ONE row.
  // The seeded names/authors are swapped on purpose, so the min() name and
  // min() author tie-breaks resolve from DIFFERENT source rows here.
  expect(byKey.get("kb-kbseed-compf")).toMatchObject({
    org_id: "kbseed-org1",
    name: "Shared Corpus Agent A — Knowledge",
    created_by: "kbseed-user-1",
  });
  // Ids are the server-side convention: 12 lowercase hex chars.
  for (const row of rows.rows) {
    expect(row.id).toMatch(/^[0-9a-f]{12}$/);
  }
  // Ids are distinct across rows (they are half the composite PK).
  expect(new Set(rows.rows.map((r) => r.id)).size).toBe(4);
  // Re-running the migration file inserts nothing new: every legacy key
  // conflicts on the storage_key UNIQUE index and ON CONFLICT drops it.
  const sql = await readFile(
    join(process.cwd(), "lib", "db", "migrations", "0018_knowledge_bases.sql"),
    "utf8",
  );
  await withTransaction((tx) => tx.query(sql));
  const after = await query<{ count: number }>(
    `SELECT count(*)::int AS count FROM knowledge_bases`,
  );
  expect(after.rows[0].count).toBe(4);
}

describe("0018 knowledge_bases backfill (pg-mem)", () => {
  // A dedicated pg-mem instance with the AST-coverage audit off (the
  // documented workaround): re-executing 0018's CREATE TABLE through the
  // prepared-query path trips the audit on its column constraints, though
  // the statement executes faithfully (the real-Postgres backfill twin
  // below proves the same statements with zero emulator latitude). The
  // file's other tests keep the strict default.
  beforeEach(() => {
    const fresh = newDb({ noAstCoverageCheck: true });
    registerPgMemShims(fresh);
    const { Pool } = fresh.adapters.createPg();
    setTestDb(
      Object.assign(new Pool(), { release: () => {} }) as unknown as PgClient,
    );
  });

  it("backfills one row per DISTINCT referenced legacy corpus", async () => {
    await runMigrations();
    await seedLegacyAgents();
    await rerunMigration0018();
    await expectLegacyBackfillRows();
  });
});

describe("0018 knowledge_bases backfill + constraints (real Postgres)", () => {
  it("backfills one row per DISTINCT referenced legacy corpus", async (ctx) => {
    const restore = await useRealPostgres();
    if (!restore) {
      ctx.skip(); // Docker-less local environment only; CI must never skip
      return;
    }
    try {
      await query(`DELETE FROM agents WHERE id LIKE 'kbseed-%'`);
      await query(`DELETE FROM knowledge_bases`);
      await seedLegacyAgents();
      await rerunMigration0018();
      await expectLegacyBackfillRows();
    } finally {
      await query(`DELETE FROM agents WHERE id LIKE 'kbseed-%'`);
      await query(`DELETE FROM knowledge_bases`);
      restore();
    }
  });

  // pg-mem doesn't expose index metadata via the pg_catalog tables —
  // constraint presence is only assertable on real Postgres.
  it("creates the composite PK and the globally-unique storage_key index", async (ctx) => {
    const restore = await useRealPostgres();
    if (!restore) {
      ctx.skip(); // Docker-less local environment only; CI must never skip
      return;
    }
    try {
      const pk = await query<{ attname: string }>(`
        SELECT a.attname
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indrelid
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
        WHERE c.relname = 'knowledge_bases'
          AND c.relnamespace = 'public'::regnamespace
          AND i.indisprimary
        ORDER BY a.attnum
      `);
      // Mirrors agents (migration 0003): the same id can exist in
      // different orgs; org scoping is part of the row identity.
      expect(pk.rows.map((r) => r.attname)).toEqual(["id", "org_id"]);

      const unique = await query<{ attname: string }>(`
        SELECT a.attname
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indrelid
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
        WHERE c.relname = 'knowledge_bases'
          AND c.relnamespace = 'public'::regnamespace
          AND i.indisunique
          AND NOT i.indisprimary
        ORDER BY a.attnum
      `);
      // The corpus namespace is service-wide (one shared AgentOS), so the
      // unique index spans orgs — and it is what makes the backfill
      // re-run safe.
      expect(unique.rows.map((r) => r.attname)).toEqual(["storage_key"]);
    } finally {
      restore();
    }
  });
});

describe("0021 component_version stamps backfill (pg-mem)", () => {
  /**
   * Re-run ONLY the 0021 file against the current database. The migration
   * runner has already applied it (on empty tables), so re-executing the
   * file's actual bytes exercises the real DDL end to end — idempotent:
   * ADD COLUMN IF NOT EXISTS skips. The backfill itself IS the column
   * default (installed_source_version NOT NULL DEFAULT 0): it applied to
   * every row the ALTER touched AND applies to every row later inserted
   * without the column — the rolling-deploy case where an OLD pod's
   * INSERT omits it (the dead-end the default exists to prevent: a NULL
   * recorded stamp could never be compared and nothing would heal it).
   */
  async function rerunMigration0021(): Promise<void> {
    const sql = await readFile(
      join(process.cwd(), "lib", "db", "migrations", "0021_component_version_stamps.sql"),
      "utf8",
    );
    await withTransaction((tx) => tx.query(sql));
  }

  async function seedRows(): Promise<void> {
    // Insert WITHOUT the stamp columns — the old-pod INSERT shape against
    // the migrated schema. Distinct template ids: the 0015 partial unique
    // index allows one install per (org, template).
    await query(`
      INSERT INTO agents (id, name, endpoint, org_id, origin, source_template_id)
      VALUES
        ('cvseed-inst1', 'Installed One', 'http://localhost:8000/agent', 'cvseed-org', 'builder', 'cvseed-tpl'),
        ('cvseed-manual', 'Manual Agent', 'http://localhost:8000/agent', 'cvseed-org', 'manual', NULL)
    `);
  }

  it("floors rows inserted without the stamp columns — installed_source_version 0, component_version NULL", async () => {
    await runMigrations();
    await seedRows();
    const rows = await query<{
      id: string;
      component_version: number | null;
      installed_source_version: number | null;
    }>(
      `SELECT id, component_version, installed_source_version
       FROM agents WHERE id LIKE 'cvseed-%' ORDER BY id ASC`,
    );
    // The neutral floor: below any real version, so the source's first
    // post-migration publish badges the row and its next sync records
    // the real value — comparable from birth, never a dead-end.
    expect(rows.rows).toEqual([
      { id: "cvseed-inst1", component_version: null, installed_source_version: 0 },
      // A manual row carries the same default — inert (the badge rule
      // only ever consults installed builder rows).
      { id: "cvseed-manual", component_version: null, installed_source_version: 0 },
    ]);
  });

  it("keeps installed_source_version NOT NULL — a recorded stamp is always comparable", async () => {
    await runMigrations();
    await expect(
      query(
        `INSERT INTO agents (id, name, endpoint, org_id, origin, source_template_id, installed_source_version)
         VALUES ('cvseed-null', 'X', 'http://localhost:8000/agent', 'cvseed-org', 'builder', 'cvseed-tpl3', NULL)`,
      ),
    ).rejects.toThrow();
  });

  it("is idempotent — re-executing the file changes nothing", async () => {
    await runMigrations();
    await seedRows();
    const before = await query(
      `SELECT id, component_version, installed_source_version
       FROM agents WHERE id LIKE 'cvseed-%' ORDER BY id ASC`,
    );
    await rerunMigration0021();
    const after = await query(
      `SELECT id, component_version, installed_source_version
       FROM agents WHERE id LIKE 'cvseed-%' ORDER BY id ASC`,
    );
    expect(after.rows).toEqual(before.rows);
  });
});
