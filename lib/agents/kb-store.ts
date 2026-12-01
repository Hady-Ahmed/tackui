/**
 * Knowledge-base store — the org-scoped registry that makes a builder
 * agent's vector-store corpus a first-class, reusable entity (migration
 * 0018). A KB owns ONE thing of consequence: its `storage_key` — the
 * vector-store corpus name on the shared multi-tenant AgentOS. The name
 * is opaque to both sides (tackui + agent-builder): new KBs get
 * `kb-<kb_id>`; legacy corpora keep their derived `kb-<component_id>`
 * names verbatim via the migration's backfill, so existing agent config
 * refs (`"knowledge": {"name": "<storage_key>"}`) keep resolving unchanged.
 *
 * The KB-addressed REST routes (app/api/kb/*) are a thin shell over this
 * store: they resolve ids to rows here and never derive or reshape a
 * storage_key themselves.
 */

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { query } from "@/lib/db/pg";

/** One knowledge base row, mapped camelCase (no secrets — none exist). */
export interface KbEntry {
  id: string;
  orgId: string;
  /** Display name — renamable, never used for resolution. */
  name: string;
  /** The vector-store corpus name — the identity both sides resolve. */
  storageKey: string;
  /** The member who created/owns the KB. Absent on legacy backfilled rows
   *  whose agent had no recorded author. */
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
}

interface KbRow {
  id: string;
  org_id: string;
  name: string;
  storage_key: string;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const KB_SELECT_COLUMNS =
  `id, org_id, name, storage_key, created_by, created_at, updated_at` as const;

function rowToEntry(row: KbRow): KbEntry {
  return {
    id: row.id,
    orgId: row.org_id,
    name: row.name,
    storageKey: row.storage_key,
    ...(row.created_by ? { createdBy: row.created_by } : {}),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

/** Display-name rules — same cap as agent names; trimmed (a whitespace
 *  name is no name). */
const kbNameSchema = z.string().trim().min(1).max(100);

/**
 * Create input. `orgId` is NOT here: it is server-stamped by the caller
 * from the session, never client-supplied (same discipline as
 * createAgent). `id`/`storageKey` are server-generated.
 */
export const createKnowledgeBaseInputSchema = z.object({
  name: kbNameSchema,
  createdBy: z.string().min(1),
});
export type CreateKnowledgeBaseInput = z.infer<
  typeof createKnowledgeBaseInputSchema
>;

export const renameKnowledgeBaseInputSchema = z.object({
  name: kbNameSchema,
});

/**
 * The POST /api/kb wire body: the create input minus `createdBy` — the
 * owner is server-stamped from the session, never client-supplied (same
 * discipline as orgId, which the caller stamps too). Routes validate with
 * this; the store's full input schema (with the stamped owner) stays the
 * write-path contract.
 */
export const createKnowledgeBaseBodySchema =
  createKnowledgeBaseInputSchema.omit({ createdBy: true });

/**
 * Generate a random 12-char lowercase hex KB id — the exact convention of
 * generateAgentId (48 bits of entropy; collisions effectively impossible,
 * and the storage_key UNIQUE index is the loud backstop).
 */
export function generateKbId(): string {
  return randomUUID().replace(/-/g, "").slice(0, 12);
}

/** The storage_key convention for NEW KBs: `kb-<kb_id>`. Legacy rows keep
 *  their migrated `kb-<component_id>` names verbatim. */
export function kbStorageKeyFor(kbId: string): string {
  return `kb-${kbId}`;
}

/**
 * Create a KB in an org. The creator becomes the owner (created_by);
 * storage_key derives from the server-generated id. A storage_key
 * collision (a new `kb-<id>` matching an existing corpus name —
 * astronomically unlikely at 48 bits, or a legacy backfilled name)
 * surfaces as the driver's 23505: a loud error, not a retry path (same
 * stance as agent id collisions).
 */
export async function createKnowledgeBase(
  input: CreateKnowledgeBaseInput,
  orgId: string,
): Promise<KbEntry> {
  const parsed = createKnowledgeBaseInputSchema.parse(input);
  const id = generateKbId();
  const result = await query<KbRow>(
    `INSERT INTO knowledge_bases (id, org_id, name, storage_key, created_by)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING ${KB_SELECT_COLUMNS}`,
    [id, orgId, parsed.name, kbStorageKeyFor(id), parsed.createdBy],
  );
  return rowToEntry(result.rows[0]);
}

/** Get a KB by id, scoped to an org. */
export async function getKnowledgeBase(
  id: string,
  orgId: string,
): Promise<KbEntry | null> {
  const result = await query<KbRow>(
    `SELECT ${KB_SELECT_COLUMNS}
     FROM knowledge_bases WHERE id = $1 AND org_id = $2`,
    [id, orgId],
  );
  return result.rows[0] ? rowToEntry(result.rows[0]) : null;
}

/** List an org's KBs, oldest first (mirrors listAgents' ordering). */
export async function listKnowledgeBases(orgId: string): Promise<KbEntry[]> {
  const result = await query<KbRow>(
    `SELECT ${KB_SELECT_COLUMNS}
     FROM knowledge_bases WHERE org_id = $1 ORDER BY created_at ASC`,
    [orgId],
  );
  return result.rows.map(rowToEntry);
}

/**
 * Rename a KB (display name only — storage_key is immutable: it IS the
 * corpus identity the vector store and agent configs resolve). A plain
 * UPDATE, not read-merge-write, so no row lock is needed. Null when the
 * KB doesn't exist in the org.
 */
export async function renameKnowledgeBase(
  id: string,
  name: string,
  orgId: string,
): Promise<KbEntry | null> {
  const parsed = renameKnowledgeBaseInputSchema.parse({ name });
  const result = await query<KbRow>(
    `UPDATE knowledge_bases
     SET name = $1, updated_at = now()
     WHERE id = $2 AND org_id = $3
     RETURNING ${KB_SELECT_COLUMNS}`,
    [parsed.name, id, orgId],
  );
  return result.rows[0] ? rowToEntry(result.rows[0]) : null;
}

/** Delete a KB, scoped to an org. True when a row was removed. */
export async function deleteKnowledgeBase(
  id: string,
  orgId: string,
): Promise<boolean> {
  const result = await query(
    `DELETE FROM knowledge_bases WHERE id = $1 AND org_id = $2`,
    [id, orgId],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Get a KB by its storage_key, scoped to an org — the reverse of the
 * id→row lookup: "which KB row does this corpus name belong to". The
 * agent-addressed knowledge routes' corpus resolution (the keep-working
 * bridge: the config ref's name, else the agent's KB row) resolves
 * through this — never by re-deriving the name route-side. Org-scoped on
 * purpose even though storage_key is globally UNIQUE: a foreign org's row
 * must not resolve (no cross-org leakage).
 */
export async function getKnowledgeBaseByStorageKey(
  storageKey: string,
  orgId: string,
): Promise<KbEntry | null> {
  const result = await query<KbRow>(
    `SELECT ${KB_SELECT_COLUMNS}
     FROM knowledge_bases WHERE storage_key = $1 AND org_id = $2`,
    [storageKey, orgId],
  );
  return result.rows[0] ? rowToEntry(result.rows[0]) : null;
}

/** A builder agent whose config references a KB's corpus — the used-by
 *  scan's row. Enough for cascade copy and gating; nothing more. */
export interface KbUsedByAgent {
  id: string;
  name: string;
  /** The agent's AgentOS component id — the delete cascade's platform-side
   *  handle (and the legacy corpus-name derivation source). */
  remoteAgentId: string;
}

/**
 * The used-by scan: every builder agent in the org whose config references
 * the corpus named `storageKey`. Count = the returned array's length.
 *
 * How "whose config references" is matched: the stored AgentOS config
 * (source of truth) is not queryable in SQL, and the local requirements
 * snapshot carries the knowledge CONTRACT ({provider, model}) but never
 * the corpus name. What makes a local scan exact TODAY is the by-
 * construction naming: a builder agent's config ref name is always
 * `kb-<remote_agent_id>` (knowledgeCorpusName — the attach route writes
 * exactly that, the dispatcher derives exactly that), and the snapshot's
 * `knowledge` field is present ⇔ the config references a corpus. So:
 * builder rows with a snapshot-declared knowledge contract whose derived
 * name matches. `->>'provider'` (not a bare `->'knowledge'` existence
 * test) skips malformed values — a JSON null or scalar `knowledge` is no
 * corpus ref.
 *
 * The attach/detach lifecycle issue (which moves ref naming from derived
 * to resolved-through-the-KB-row) must revisit this predicate when a
 * config ref can name a corpus its own component id doesn't derive.
 *
 * No explicit `remote_agent_id IS NOT NULL` guard: the exact-match concat
 * can never be true for a NULL component id (`'kb-' || NULL` is NULL,
 * never equal), so the guard is dead weight — and pg-mem mis-evaluates
 * that three-predicate shape on multi-row scans.
 */
export async function listKbUsedBy(
  storageKey: string,
  orgId: string,
): Promise<KbUsedByAgent[]> {
  const result = await query<{
    id: string;
    name: string;
    remote_agent_id: string;
  }>(
    `SELECT id, name, remote_agent_id
     FROM agents
     WHERE org_id = $1
       AND origin = 'builder'
       AND requirements->'knowledge'->>'provider' IS NOT NULL
       AND 'kb-' || remote_agent_id = $2
     ORDER BY created_at ASC`,
    [orgId, storageKey],
  );
  return result.rows.map((row) => ({
    id: row.id,
    name: row.name,
    remoteAgentId: row.remote_agent_id,
  }));
}
