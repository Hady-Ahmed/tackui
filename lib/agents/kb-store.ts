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
  /**
   * Owner-controlled shareability for the publish flow (migration 0019):
   * when true, the install flow copies the KB's corpus into the
   * installer's org; when false (the default — every pre-0019 row) it
   * installs empty. Read AT INSTALL TIME, so flips don't reach installs
   * already made. Mutable by the KB owner + org admins (the PATCH route's
   * resolveCuratedKb gate — consistent with the KB mutate matrix).
   */
  shareableOnPublish: boolean;
  createdAt: string;
  updatedAt: string;
}

interface KbRow {
  id: string;
  org_id: string;
  name: string;
  storage_key: string;
  created_by: string | null;
  shareable_on_publish: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

const KB_SELECT_COLUMNS =
  `id, org_id, name, storage_key, created_by, shareable_on_publish, created_at, updated_at` as const;

function rowToEntry(row: KbRow): KbEntry {
  return {
    id: row.id,
    orgId: row.org_id,
    name: row.name,
    storageKey: row.storage_key,
    ...(row.created_by ? { createdBy: row.created_by } : {}),
    shareableOnPublish: row.shareable_on_publish,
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
 * `shareableOnPublish` defaults false — new KBs share nothing until the
 * owner flips the flag (and the wire body schema below strips it, so a
 * forged create-time value never lands).
 */
export const createKnowledgeBaseInputSchema = z.object({
  name: kbNameSchema,
  createdBy: z.string().min(1),
  shareableOnPublish: z.boolean().default(false),
});
export type CreateKnowledgeBaseInput = z.input<
  typeof createKnowledgeBaseInputSchema
>;

/**
 * Rename/toggle input — PATCH /api/kb/[id]. Display name and the publish
 * shareability flag, each optional; at least one must be present. The
 * fields use .optional() (NOT .default) on purpose: under zod 4 a
 * defaulted field materializes for absent keys, which would make every
 * rename an implicit shareable=false flip.
 */
export const renameKnowledgeBaseInputSchema = z
  .object({
    name: kbNameSchema.optional(),
    shareableOnPublish: z.boolean().optional(),
  })
  .refine(
    (v) => v.name !== undefined || v.shareableOnPublish !== undefined,
    "At least one field must be provided",
  );

/**
 * The POST /api/kb wire body: the create input minus `createdBy` (the
 * owner is server-stamped from the session, never client-supplied) and
 * minus `shareableOnPublish` (new KBs share nothing until the owner
 * flips the flag — a client-forged value is stripped, same discipline as
 * the other server-stamped fields). Routes validate with this; the
 * store's full input schema (with the stamped owner) stays the
 * write-path contract.
 */
export const createKnowledgeBaseBodySchema =
  createKnowledgeBaseInputSchema.omit({
    createdBy: true,
    shareableOnPublish: true,
  });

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
 *
 * `opts.id` pre-allocates the id: the builder-origin install flow (#412)
 * generates the id BEFORE the service-side corpus copy so the copy can
 * target the storage key (`kb-<id>`) the row will carry — the row then
 * lands with that exact id (which must match the `generateKbId` convention
 * — 12-char lowercase hex — or creation throws loudly: a programming
 * error, not client input). Every other caller omits it.
 */
export async function createKnowledgeBase(
  input: CreateKnowledgeBaseInput,
  orgId: string,
  opts?: { id?: string },
): Promise<KbEntry> {
  const parsed = createKnowledgeBaseInputSchema.parse(input);
  if (opts?.id !== undefined && !/^[0-9a-f]{12}$/.test(opts.id)) {
    // A programming error, not client input: the only legit source of
    // opts.id is generateKbId() — garbage here would mint a nonsense
    // storage_key (the corpus identity the service resolves), so fail loud.
    throw new Error(
      `createKnowledgeBase: opts.id must match the generateKbId convention (12-char lowercase hex), got "${opts.id}"`,
    );
  }
  const id = opts?.id ?? generateKbId();
  const result = await query<KbRow>(
    `INSERT INTO knowledge_bases (id, org_id, name, storage_key, created_by, shareable_on_publish)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING ${KB_SELECT_COLUMNS}`,
    [id, orgId, parsed.name, kbStorageKeyFor(id), parsed.createdBy, parsed.shareableOnPublish],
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
 * Rename and/or toggle the publish-shareability flag on a KB
 * (storage_key is immutable: it IS the corpus identity the vector store
 * and agent configs resolve). Absent patch keys preserve the stored
 * values (COALESCE'd params — an explicit `false` still lands). A plain
 * UPDATE, not read-merge-write, so no row lock is needed. Null when the
 * KB doesn't exist in the org.
 */
export async function renameKnowledgeBase(
  id: string,
  patch: { name?: string; shareableOnPublish?: boolean },
  orgId: string,
): Promise<KbEntry | null> {
  const parsed = renameKnowledgeBaseInputSchema.parse(patch);
  const result = await query<KbRow>(
    `UPDATE knowledge_bases
     SET name = COALESCE($1, name),
         shareable_on_publish = COALESCE($2, shareable_on_publish),
         updated_at = now()
     WHERE id = $3 AND org_id = $4
     RETURNING ${KB_SELECT_COLUMNS}`,
    [
      parsed.name ?? null,
      parsed.shareableOnPublish ?? null,
      id,
      orgId,
    ],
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

/**
 * Get a KB by its storage_key across ALL orgs — the builder-origin
 * install flow's source-KB resolution (#412). The listing's source agent
 * config names a corpus whose KB row lives in the AUTHOR's org (unknown
 * to the installer), and storage_key is globally UNIQUE (the shared
 * multi-tenant corpus namespace) — so the cross-org lookup is safe by
 * construction: it cannot over-match, and what it returns IS the row the
 * config ref means. The row read here is the author-side flag read AT
 * INSTALL TIME (`shareableOnPublish` governs the three-state resolution);
 * no other consumer may use this function — every KB-addressed route
 * stays org-scoped via `getKnowledgeBaseByStorageKey`. Null = the config
 * ref's corpus has no KB row (the delete cascade removed it, or it never
 * had one) — the install's "nothing" state.
 */
export async function getKnowledgeBaseByStorageKeyCrossOrg(
  storageKey: string,
): Promise<KbEntry | null> {
  const result = await query<KbRow>(
    `SELECT ${KB_SELECT_COLUMNS}
     FROM knowledge_bases WHERE storage_key = $1`,
    [storageKey],
  );
  return result.rows[0] ? rowToEntry(result.rows[0]) : null;
}
