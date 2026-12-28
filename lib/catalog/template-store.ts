import { appSlugForTool } from "@/lib/integrations/composio/contract";
import { query, withTransaction, type PgQueryable } from "@/lib/db/pg";
import { withKeyedLock } from "@/lib/db/keyed-lock";
import { approvalPolicyMatches } from "@/lib/tools/permissions";
import { decryptSecret, encryptSecret } from "@/lib/crypto/encrypt";
import { logError } from "@/lib/log/error";
import {
  deleteAgent,
  generateAgentId,
  getAgent,
  requirementsSchema,
  stampAgentComponentVersion,
  toPublicAgent,
} from "@/lib/agents/agent-store";
import {
  AgentosError,
  AGENTOS_USER_SCOPE,
  copyKnowledgeCorpus,
  createAgentosComponent,
  isAgentosWriteUnconfirmed,
  deleteAgentosComponent,
  deleteKnowledgeCorpus,
  fetchKnowledgeConfig,
  fetchKnowledgeList,
  getAgentosComponent,
  getAgentosCurrentConfig,
  knowledgeRefOf,
  type AgentosComponentResponse,
  type KnowledgeConfig,
} from "@/lib/agents/builder";
import {
  resolveOrgDisplayNames,
  resolveUserDisplayNames,
} from "@/lib/display-names";
import {
  createKnowledgeBase,
  deleteKnowledgeBase,
  generateKbId,
  getKnowledgeBaseByStorageKey,
  kbStorageKeyFor,
  type KbEntry,
} from "@/lib/agents/kb-store";
import { builderEndpoint } from "@/lib/config/agentos";
import { requiredCredentialFields } from "@/lib/agents/credential-requirements";
import { providerForDepKey } from "@/lib/credentials/catalog";
import { prettifyProviderLabel } from "@/lib/credentials/label";
import { resolveOpenReportsForListingIn } from "./report-store";
import { catalogMcpEligibility } from "./mcp-publication";
import { resolveCatalogMcp, setConfigMcpServers, withCatalogMcpSettings } from "./mcp-setup";
import { z } from "zod";
import type {
  AgentTemplate,
  CatalogSurfaceEntry,
  PublicAgentTemplate,
  PublicBuilderCatalogListing,
  PublicPlatformSurface,
  RequiredPlan,
  TemplateAuthMode,
  TemplateOrigin,
} from "./catalog.config";
import type {
  AgentEntry,
  AgentRequirements,
  BuilderUpdateCredentialNeed,
  BuilderUpdatePreview,
  PublicAgent,
} from "@/lib/agents/agents.config";
import type { RequestUser } from "@/lib/auth/request-context";

const templateAuthModeSchema = z.enum(["none", "jwt"]);
const requiredPlanSchema = z.enum(["pro", "team"]);

/**
 * Template icons render in a single emoji slot on catalog cards, so a
 * valid icon is exactly one grapheme cluster that is not pure printable
 * ASCII. The ASCII gate is what rejects words ("hady") — a bare grapheme
 * count would still pass single-letter strings — and it is used instead
 * of an `Extended_Pictographic` check because keycaps (1️⃣) are emoji
 * without a pictographic base. Every real emoji — ZWJ sequences, flags,
 * skin tones, keycaps — is exactly one grapheme cluster under
 * Intl.Segmenter (multi-emoji strings like "🚀🚀" are 2+ and rejected).
 */
const iconSegmenter = new Intl.Segmenter();

export function isValidTemplateIcon(value: string): boolean {
  if (/^[\x20-\x7E]*$/.test(value)) return false;
  return [...iconSegmenter.segment(value)].length === 1;
}

const iconSchema = z
  .string()
  .trim()
  .refine(isValidTemplateIcon, "Icon must be a single emoji");

// Shared field definitions — used by the create + update input schemas.
// `id` is intentionally absent: server-generated on create, URL path
// param on update.
const fieldShapes = {
  name: z.string().min(1).max(100),
  slug: z
    .string()
    .min(1)
    .max(64)
    .regex(
      /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
      "Use lowercase letters, numbers, and dashes",
    ),
  // Single-line by schema: the tagline's whole job is a one-line summary
  // on the card (the form hint says so). Multi-line copy belongs in the
  // description, where literal line breaks render (whitespace-pre-line).
  tagline: z
    .string()
    .trim()
    .min(1, "Tagline is required")
    .max(200)
    .refine((v) => !/[\r\n]/.test(v), "Tagline must be a single line"),
  description: z.string().trim().min(1, "Description is required").max(2000),
  // Clearable optional fields: `null` clears the stored value, absent
  // key preserves it (partial-update semantics) — that contract holds
  // for the platform template path (updateTemplateBodySchema). The
  // builder publish body (builderPublishBodySchema) reuses `icon` with
  // the OPPOSITE rule: re-publish/edit is wholesale replace — an absent
  // icon clears the stored one.
  category: z.string().max(50).nullable().optional(),
  icon: iconSchema.nullable().optional(),
  endpoint: z.url(),
  authMode: templateAuthModeSchema,
  // HS256 needs ≥256 bits = 32 chars. Only validated when present
  // (blank submit on PATCH preserves the existing value).
  jwtSecret: z.string().min(32).optional(),
  jwtScopes: z.array(z.string()).optional(),
  requiredPlan: requiredPlanSchema.nullable().optional(),
  freeDailyQuota: z.number().int().min(1).max(100000).nullable().optional(),
  paidDailyQuota: z.number().int().min(1).max(100000).nullable().optional(),
  sortOrder: z.number().int().min(0).max(10000),
  isActive: z.boolean(),
};

// Keep defaults out of the PATCH field shapes. Zod applies defaults
// inside .partial(), which would publish drafts and reset settings on edits.
const createFields = {
  ...fieldShapes,
  authMode: fieldShapes.authMode.default("none"),
  sortOrder: fieldShapes.sortOrder.default(0),
  isActive: fieldShapes.isActive.default(true),
};

/**
 * Quota-consistency invariants, enforced at the schema level to keep the
 * admin form honest:
 *
 * 1. A plan-gated template has no free tier — free users can't run it at
 *    all, so a free quota alongside requiredPlan is contradictory.
 * 2. paidDailyQuota IS allowed alongside requiredPlan (a Pro-only template
 *    can still cap its paid usage), but on an UNGATED template it requires
 *    freeDailyQuota: without a free cap, paid users would be strictly
 *    worse off than free users (uncapped) — never intended.
 * 3. paidDailyQuota must exceed freeDailyQuota when both are set — Pro is
 *    the higher tier; equal or lower paid caps make the upgrade pointless.
 */
function refineQuotaConsistency(
  data: {
    requiredPlan?: RequiredPlan | null;
    freeDailyQuota?: number | null;
    paidDailyQuota?: number | null;
  },
  ctx: z.RefinementCtx,
): void {
  if (data.requiredPlan && data.freeDailyQuota != null) {
    ctx.addIssue({
      code: "custom",
      path: ["freeDailyQuota"],
      message:
        "freeDailyQuota cannot be set when requiredPlan is set — a plan-gated agent has no free tier.",
    });
  }
  if (
    data.paidDailyQuota != null &&
    !data.requiredPlan &&
    data.freeDailyQuota == null
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["paidDailyQuota"],
      message:
        "paidDailyQuota on an ungated agent requires freeDailyQuota — without a free cap, paid users would be strictly worse off than free users.",
    });
  }
  if (
    data.paidDailyQuota != null &&
    data.freeDailyQuota != null &&
    data.paidDailyQuota <= data.freeDailyQuota
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["paidDailyQuota"],
      message:
        "paidDailyQuota must be greater than freeDailyQuota — Pro is the higher tier.",
    });
  }
}

/**
 * Partial-payload variant for the PATCH body. Absent keys mean "preserve
 * the stored value", so relationship rules only fire when the fields they
 * relate are all present in the payload — otherwise they defer to
 * updateTemplate's merged-row validation (templateRowSchema), which sees
 * the full post-patch state.
 */
function refineQuotaConsistencyPartial(
  data: {
    requiredPlan?: RequiredPlan | null;
    freeDailyQuota?: number | null;
    paidDailyQuota?: number | null;
  },
  ctx: z.RefinementCtx,
): void {
  if (data.requiredPlan && data.freeDailyQuota != null) {
    ctx.addIssue({
      code: "custom",
      path: ["freeDailyQuota"],
      message:
        "freeDailyQuota cannot be set when requiredPlan is set — a plan-gated agent has no free tier.",
    });
  }
  if (
    "freeDailyQuota" in data &&
    data.paidDailyQuota != null &&
    !data.requiredPlan &&
    data.freeDailyQuota == null
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["paidDailyQuota"],
      message:
        "paidDailyQuota on an ungated agent requires freeDailyQuota — without a free cap, paid users would be strictly worse off than free users.",
    });
  }
  if (
    data.paidDailyQuota != null &&
    data.freeDailyQuota != null &&
    data.paidDailyQuota <= data.freeDailyQuota
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["paidDailyQuota"],
      message:
        "paidDailyQuota must be greater than freeDailyQuota — Pro is the higher tier.",
    });
  }
}

/**
 * Body schema for POST /api/catalog. `id` is never accepted from the
 * client — the server generates it.
 */
export const createTemplateBodySchema = z
  .object(createFields)
  .superRefine(refineQuotaConsistency);
export type CreateTemplateInput = z.infer<typeof createTemplateBodySchema>;

/**
 * Body schema for PATCH /api/catalog/[id]. All fields optional; `id`
 * is never accepted (comes from the URL path param).
 */
export const updateTemplateBodySchema = z
  .object(fieldShapes)
  .partial()
  .superRefine(refineQuotaConsistencyPartial);
export type UpdateTemplateInput = z.infer<typeof updateTemplateBodySchema>;

/**
 * Internal schema used to validate the fully-merged template row before
 * persisting (in updateTemplate). `id` comes from the URL param /
 * existing row — never from client input.
 */
const templateRowSchema = z
  .object({ id: z.string().min(1).max(64), ...createFields })
  .superRefine(refineQuotaConsistency);

interface TemplateRow {
  id: string;
  slug: string;
  name: string;
  tagline: string | null;
  description: string | null;
  category: string | null;
  icon: string | null;
  endpoint: string;
  auth_mode: string | null;
  jwt_secret: string | null;
  jwt_scopes: string | null;
  required_plan: string | null;
  free_daily_quota: number | null;
  paid_daily_quota: number | null;
  sort_order: number;
  is_active: boolean;
  origin: string | null;
  source_agent_id: string | null;
  author_user_id: string | null;
  author_org_id: string | null;
  shared_knowledge_base_id: string | null;
  knowledge_locked: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function rowToTemplate(row: TemplateRow): AgentTemplate {
  // Decrypt at the read boundary — same graceful-degrade contract as
  // agent-store (a decrypt failure treats the template as secret-less;
  // installed copies are unaffected either way).
  let jwtSecret: string | undefined;
  if (row.jwt_secret) {
    try {
      jwtSecret = decryptSecret(row.jwt_secret);
    } catch (err) {
      logError("[template-store] failed to decrypt jwt_secret — treating template as secret-less", err, {
        templateId: row.id,
      });
    }
  }
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    tagline: row.tagline ?? "",
    description: row.description ?? "",
    ...(row.category ? { category: row.category } : {}),
    ...(row.icon ? { icon: row.icon } : {}),
    endpoint: row.endpoint,
    authMode: (row.auth_mode ?? "none") as TemplateAuthMode,
    jwtSecret,
    jwtScopes: row.jwt_scopes
      ? row.jwt_scopes.split(",").map((s) => s.trim()).filter(Boolean)
      : undefined,
    ...(row.required_plan ? { requiredPlan: row.required_plan as RequiredPlan } : {}),
    ...(row.free_daily_quota != null ? { freeDailyQuota: row.free_daily_quota } : {}),
    ...(row.paid_daily_quota != null ? { paidDailyQuota: row.paid_daily_quota } : {}),
    sortOrder: row.sort_order,
    isActive: row.is_active,
    // Pre-0019 rows (and any row written by old code that predates the
    // DEFAULT) read as platform — the publication model they always were.
    origin: (row.origin ?? "platform") as TemplateOrigin,
    ...(row.source_agent_id ? { sourceAgentId: row.source_agent_id } : {}),
    ...(row.author_user_id ? { authorUserId: row.author_user_id } : {}),
    ...(row.author_org_id ? { authorOrgId: row.author_org_id } : {}),
    ...(row.shared_knowledge_base_id ? { sharedKnowledgeBaseId: row.shared_knowledge_base_id } : {}),
    ...(row.knowledge_locked ? { knowledgeLocked: true } : {}),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

/**
 * Strip raw secrets (`jwtSecret`) from an AgentTemplate and replace them
 * with a boolean. Use for any response that leaves the server.
 */
export function toPublicTemplate(template: AgentTemplate): PublicAgentTemplate {
  return {
    id: template.id,
    slug: template.slug,
    name: template.name,
    tagline: template.tagline,
    description: template.description,
    ...(template.category !== undefined ? { category: template.category } : {}),
    ...(template.icon !== undefined ? { icon: template.icon } : {}),
    endpoint: template.endpoint,
    authMode: template.authMode,
    hasJwtSecret: Boolean(template.jwtSecret),
    ...(template.jwtScopes !== undefined ? { jwtScopes: template.jwtScopes } : {}),
    ...(template.requiredPlan !== undefined ? { requiredPlan: template.requiredPlan } : {}),
    ...(template.freeDailyQuota !== undefined ? { freeDailyQuota: template.freeDailyQuota } : {}),
    ...(template.paidDailyQuota !== undefined ? { paidDailyQuota: template.paidDailyQuota } : {}),
    sortOrder: template.sortOrder,
    isActive: template.isActive,
    origin: template.origin,
    createdAt: template.createdAt,
    updatedAt: template.updatedAt,
  };
}

export function toPublicTemplates(templates: AgentTemplate[]): PublicAgentTemplate[] {
  return templates.map(toPublicTemplate);
}

const TEMPLATE_COLUMNS = `id, slug, name, tagline, description, category, icon, endpoint,
  auth_mode, jwt_secret, jwt_scopes, required_plan, free_daily_quota,
  paid_daily_quota, sort_order, is_active, origin, source_agent_id,
  author_user_id, author_org_id, shared_knowledge_base_id, knowledge_locked, created_at, updated_at`;

/**
 * List templates. `activeOnly` (the default) hides deactivated ones —
 * that's what the catalog UI shows. The admin CRUD passes activeOnly:
 * false to manage the full set. Ordered by sort_order, then creation.
 *
 * `origin` defaults to "platform": the catalog surfaces (public GET,
 * admin ?all=1, the /catalog marketing page) list PLATFORM templates —
 * builder-origin listings (migration 0019) are managed by their authors
 * through the publish routes and the admin catalog form stays
 * platform-only. Builder installs are owned copies with their own
 * semantics (docs/catalog.md "Two publication models"), so leaking them
 * into the platform list would also leak them into the platform install
 * and edit flows. By-id access (getTemplate, getTemplateBySlug,
 * getTemplatesByIds) is origin-agnostic.
 */
export async function listTemplates(
  opts?: { activeOnly?: boolean; origin?: TemplateOrigin },
): Promise<AgentTemplate[]> {
  const origin = opts?.origin ?? "platform";
  const activeClause = opts?.activeOnly ? "is_active = TRUE" : "TRUE";
  const sql = `SELECT ${TEMPLATE_COLUMNS} FROM agent_templates
    WHERE origin = $1 AND ${activeClause}
    ORDER BY sort_order ASC, created_at ASC`;
  const result = await query<TemplateRow>(sql, [origin]);
  return result.rows.map(rowToTemplate);
}

export async function getTemplate(id: string): Promise<AgentTemplate | null> {
  const result = await query<TemplateRow>(
    `SELECT ${TEMPLATE_COLUMNS} FROM agent_templates WHERE id = $1`,
    [id],
  );
  return result.rows[0] ? rowToTemplate(result.rows[0]) : null;
}

export async function getTemplateBySlug(slug: string): Promise<AgentTemplate | null> {
  const result = await query<TemplateRow>(
    `SELECT ${TEMPLATE_COLUMNS} FROM agent_templates WHERE slug = $1`,
    [slug],
  );
  return result.rows[0] ? rowToTemplate(result.rows[0]) : null;
}

/**
 * Batch load templates by id — the runtime's live-resolve path
 * (registry.ts resolves installed agents' endpoint/auth from the
 * template on every request). Inactive templates are included (the
 * caller decides what to do with them); missing ids are simply absent
 * from the result.
 */
export async function getTemplatesByIds(ids: string[]): Promise<AgentTemplate[]> {
  if (ids.length === 0) return [];
  // IN-list with individual placeholders (portable across pg + pg-mem —
  // pg-mem doesn't handle `= ANY($1)` with a JS array param).
  const placeholders = ids.map((_, i) => `$${i + 1}`).join(", ");
  const result = await query<TemplateRow>(
    `SELECT ${TEMPLATE_COLUMNS} FROM agent_templates WHERE id IN (${placeholders})`,
    ids,
  );
  return result.rows.map(rowToTemplate);
}

/**
 * Create a template. The `id` is server-generated (never client-supplied).
 * The jwtSecret is encrypted at the write boundary (no-op passthrough
 * when DB_ENCRYPTION_KEY is unset).
 */
export async function createTemplate(
  input: CreateTemplateInput,
): Promise<AgentTemplate> {
  const id = generateAgentId();
  const jwtSecretForDb = input.jwtSecret ? encryptSecret(input.jwtSecret) : null;
  const result = await query<TemplateRow>(
    `INSERT INTO agent_templates
       (id, slug, name, tagline, description, category, icon, endpoint,
        auth_mode, jwt_secret, jwt_scopes, required_plan, free_daily_quota,
        paid_daily_quota, sort_order, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
     RETURNING ${TEMPLATE_COLUMNS}`,
    [
      id,
      input.slug,
      input.name,
      input.tagline,
      input.description,
      input.category ?? null,
      input.icon ?? null,
      input.endpoint,
      input.authMode,
      jwtSecretForDb,
      input.jwtScopes?.join(",") ?? null,
      input.requiredPlan ?? null,
      input.freeDailyQuota ?? null,
      input.paidDailyQuota ?? null,
      input.sortOrder ?? 0,
      input.isActive ?? true,
    ],
  );
  return rowToTemplate(result.rows[0]);
}

/**
 * Update a template. The `id` comes from the URL path param (never from
 * the patch body). Absent patch keys preserve the stored values; explicit
 * `null` on clearable fields (category, icon, requiredPlan,
 * freeDailyQuota, jwtScopes) clears them. Omitting jwtSecret preserves
 * the existing secret (blank-preserve, same as agents) — including an
 * UNDECRYPTABLE stored ciphertext, which is written back raw
 * (byte-for-byte): a decrypt failure is never silently upgraded to "no
 * secret".
 *
 * The read-merge-write runs inside ONE transaction holding the row's
 * `SELECT ... FOR UPDATE` lock (same pattern as the credentials PUT).
 * Unserialized, two concurrent updates both read the same base and last
 * write wins: a rename racing a secret re-save would write back the
 * stale pre-save secret bytes and silently destroy the just-saved
 * secret. The lock serializes the pair, so the second writer's locked
 * read sees the first writer's committed row and merges over it.
 *
 * The row lock alone would make every blocked writer pin a pool
 * connection for the duration of its wait — more concurrent editors of
 * ONE template than PG_POOL_MAX and the excess writers time out
 * waiting for a connection. So the per-key in-process semaphore
 * (`withKeyedLock`, keyed by template id) is acquired BEFORE the
 * transaction opens: blocked writers queue in-process holding no pool
 * connection, and at most one writer per row is inside
 * `withTransaction`. Writers to different templates use different keys
 * and never block each other.
 */
export async function updateTemplate(
  id: string,
  patch: UpdateTemplateInput,
): Promise<AgentTemplate | null> {
  return withKeyedLock(`agent_templates:${id}`, () =>
    withTransaction(async (tx) => {
      const locked = await tx.query<TemplateRow>(
        `SELECT ${TEMPLATE_COLUMNS} FROM agent_templates WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const storedRow = locked.rows[0];
      if (!storedRow) return null;
      const existing = rowToTemplate(storedRow);
      const merged = {
        id,
        name: existing.name,
        slug: existing.slug,
        tagline: existing.tagline,
        description: existing.description,
        category: existing.category ?? null,
        icon: existing.icon ?? null,
        endpoint: existing.endpoint,
        authMode: existing.authMode,
        jwtSecret: existing.jwtSecret,
        jwtScopes: existing.jwtScopes,
        requiredPlan: existing.requiredPlan ?? null,
        freeDailyQuota: existing.freeDailyQuota ?? null,
        paidDailyQuota: existing.paidDailyQuota ?? null,
        sortOrder: existing.sortOrder,
        isActive: existing.isActive,
        ...patch,
      };
      const parsed = templateRowSchema.parse(merged);
      // Re-encrypt (fresh IV) when the merged row carries a usable secret —
      // same behavior as agent-store's updateAgent. When it doesn't, DON'T
      // write NULL: `existing.jwtSecret` is undefined both for "no secret
      // stored" and for "stored but undecryptable" (rowToTemplate degrades a
      // decrypt failure to secret-less), and nulling the latter would
      // silently destroy the stored ciphertext on an unrelated edit (a
      // rename), unrecoverable even after the encryption key is restored.
      // An update that supplies no secret preserves the raw stored value —
      // read from the same locked row (a second, unlocked round-trip could
      // pair one writer's fields with a concurrent writer's secret bytes).
      const jwtSecretForDb = parsed.jwtSecret
        ? encryptSecret(parsed.jwtSecret)
        : (storedRow.jwt_secret ?? null);
      const result = await tx.query<TemplateRow>(
        `UPDATE agent_templates
       SET name = $1, slug = $2, tagline = $3, description = $4,
           category = $5, icon = $6, endpoint = $7, auth_mode = $8,
           jwt_secret = $9, jwt_scopes = $10, required_plan = $11,
           free_daily_quota = $12, paid_daily_quota = $13,
           sort_order = $14, is_active = $15, updated_at = now()
       WHERE id = $16
       RETURNING ${TEMPLATE_COLUMNS}`,
        [
          parsed.name,
          parsed.slug,
          parsed.tagline,
          parsed.description,
          parsed.category ?? null,
          parsed.icon ?? null,
          parsed.endpoint,
          parsed.authMode,
          jwtSecretForDb,
          parsed.jwtScopes?.join(",") ?? null,
          parsed.requiredPlan ?? null,
          parsed.freeDailyQuota ?? null,
          parsed.paidDailyQuota ?? null,
          parsed.sortOrder,
          parsed.isActive,
          id,
        ],
      );
      return result.rows[0] ? rowToTemplate(result.rows[0]) : null;
    })
  );
}

/**
 * Stamp every installed copy of a template `template_deleted_at` — the
 * tombstone machinery `deleteTemplate()` and the author-delete cascade
 * (#481, via unpublishBuilderTemplate's tombstoneInstalls option) share,
 * so the two stamping sites can't drift. The rows are NOT hard-deleted:
 * they stay listed (with the "Removed" chip), past conversations remain
 * browsable, and runs die at the 410 AGENT_REMOVED gate. Idempotent (the
 * `IS NULL` guard never re-stamps). MUST run on the caller's transaction
 * client: both call sites need the stamp atomic with the lifecycle write
 * that justifies it (the template's DELETE / the listing's author-delete
 * unpublish) — a crash between them would leave installer copies pinned
 * to a source that can never come back while they still promise "it may
 * come back".
 */
async function tombstoneInstalledCopiesIn(
  client: PgQueryable,
  templateId: string,
): Promise<void> {
  await client.query(
    `UPDATE agents SET template_deleted_at = now() WHERE source_template_id = $1 AND template_deleted_at IS NULL`,
    [templateId],
  );
}

/**
 * Delete a template and tombstone its installed copies.
 *
 * The installed agent rows are NOT hard-deleted: they're stamped with
 * `template_deleted_at` so they stay listed (with a "Removed" chip) and
 * past conversations remain browsable — but they can never run again
 * (the route 410s runs; there is no ungated-orphan path). Orgs can
 * "Remove" the tombstone themselves via the normal agent delete.
 * Callers should surface the blast radius first via countTemplateInstalls.
 */
export async function deleteTemplate(id: string): Promise<boolean> {
  // Both steps in ONE transaction: a failure (or crash) between the
  // template DELETE and the tombstone UPDATE would leave installed copies
  // referencing a missing template with NO tombstone — the 410 run gate
  // never fires and the registry keeps serving the last-synced snapshot,
  // so the curator's delete silently never took effect.
  let deleted = false;
  await withTransaction(async (client) => {
    const result = await client.query(`DELETE FROM agent_templates WHERE id = $1`, [id]);
    deleted = (result.rowCount ?? 0) > 0;
    if (deleted) {
      await tombstoneInstalledCopiesIn(client, id);
    }
  });
  return deleted;
}

/**
 * How many org-installed agents reference this template — the delete
 * confirmation's "N workspaces have this installed" number.
 */
export async function countTemplateInstalls(templateId: string): Promise<number> {
  const result = await query<{ count: number }>(
    `SELECT count(*)::int AS count FROM agents WHERE source_template_id = $1`,
    [templateId],
  );
  return result.rows[0]?.count ?? 0;
}

/**
 * Find the id of the agent row this org installed from a template (the
 * upsert target). Oldest wins if duplicates somehow exist (they can't be
 * created anymore — the partial unique index from migration 0015 makes a
 * second install INSERT for the same (org, template) fail with 23505 —
 * and nothing can set source_template_id on a manually-created agent).
 * Exported for the install route, which must distinguish new installs
 * (agent-count cap applies) from re-syncs (no new row, cap irrelevant).
 */
export async function findInstalledAgentId(
  templateId: string,
  orgId: string,
): Promise<string | null> {
  const result = await query<{ id: string }>(
    `SELECT id FROM agents
     WHERE org_id = $1 AND source_template_id = $2
     ORDER BY created_at ASC LIMIT 1`,
    [orgId, templateId],
  );
  return result.rows[0]?.id ?? null;
}

export interface InstallResult {
  agent: AgentEntry;
  /** true when a NEW agent row was created (vs. re-syncing an existing one). */
  installed: boolean;
  /** true when the sync changed the stored config (or refreshed a stale snapshot). */
  updated: boolean;
}

/**
 * Thrown by installTemplate when it loses the concurrent-install race
 * (the partial unique index's 23505) AND the winner's row is still not
 * visible to two consecutive lookups. The install route maps this to a
 * 409 — retryable, since a retry takes the plain re-sync path against the
 * by-then-committed winner — instead of the raw 23505, which surfaced as
 * a bare 500.
 */
export class TemplateInstallConflictError extends Error {
  constructor(readonly templateId: string) {
    super("Someone else just installed this template — please try again.");
    this.name = "TemplateInstallConflictError";
  }
}

/**
 * Thrown by installTemplate when the installed agent row it was about to
 * re-sync vanishes mid-call (its org deletes the agent between the lookup
 * that produced the id and the final read — nothing holds the row). The
 * install route maps this to a 409 — retryable, since a retry re-runs
 * findInstalledAgentId, which now returns null, so the retry takes the
 * fresh-install path — instead of surfacing the missing row as a 500.
 */
export class TemplateInstallVanishedError extends Error {
  constructor(readonly templateId: string) {
    super("The installed copy of this template was just removed — please try again.");
    this.name = "TemplateInstallVanishedError";
  }
}

/**
 * Idempotent install: registers a template as installed in the org's
 * `agents` table.
 *
 * The agents row is an ENTITLEMENT/reference, not the config source —
 * the runtime resolves endpoint/auth live from the template on every
 * request (lib/agents/registry.ts), so template edits propagate without
 * user action. The row's copied config (synced here on every call) is
 * the fallback that keeps history replay working if the template is
 * later deleted (tombstone).
 *
 * - First call creates the agent row stamped with source_template_id.
 * - A later call refreshes the row's config snapshot from the template
 *   (agent id preserved — threads intact). The catalog UI shows this
 *   simply as "Added ✓"; the refresh is invisible to users.
 *
 * Plan/count gates are the caller's job (checkTemplateInstall +
 * checkAgentCountLimit); on the re-sync path the caller skips the
 * agent-count check (no new agent is created).
 */
export async function installTemplate(
  template: AgentTemplate,
  orgId: string,
): Promise<InstallResult> {
  const syncedAt = new Date(template.updatedAt);
  const jwtSecretForDb = template.jwtSecret ? encryptSecret(template.jwtSecret) : null;
  const jwtScopesForDb = template.jwtScopes?.join(",") ?? null;

  const existingId = await findInstalledAgentId(template.id, orgId);
  if (existingId) {
    return resyncInstalledAgent(existingId, template, orgId, syncedAt);
  }

  // First install. Two concurrent installs of the same template can both
  // observe "not installed" here (find-then-insert across requests) — the
  // partial unique index from migration 0015 makes the second INSERT fail
  // with 23505, and the loser falls back to re-syncing the winner's row
  // instead of creating a duplicate.
  const id = generateAgentId();
  try {
    await query(
      `INSERT INTO agents
         (id, name, description, endpoint, org_id, auth_mode, jwt_secret,
          jwt_scopes, source_template_id, installed_template_updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        id,
        template.name,
        template.description,
        template.endpoint,
        orgId,
        template.authMode,
        jwtSecretForDb,
        jwtScopesForDb,
        template.id,
        syncedAt,
      ],
    );
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    // The winner's row is committed by the time our INSERT conflicts with
    // it, but our snapshot may predate that commit — the first lookup can
    // still miss. Retry once on a fresh read; if the row is STILL
    // invisible, surface a conflict the route maps to 409 (retryable)
    // rather than rethrowing the raw 23505, which the route's catch-all
    // turned into a bare 500.
    const winnerId =
      (await findInstalledAgentId(template.id, orgId)) ??
      (await findInstalledAgentId(template.id, orgId));
    if (!winnerId) throw new TemplateInstallConflictError(template.id);
    return resyncInstalledAgent(winnerId, template, orgId, syncedAt);
  }
  // The just-created row is unprotected after commit — its org can delete
  // it between the INSERT and this final read (same vanish window as the
  // re-sync path's final read). Surface it as the same typed error the
  // route maps to 409 (retryable — a retry's lookup returns null, so it
  // takes the fresh-install path) instead of a bare 500.
  const agent = await getAgent(id, orgId);
  if (!agent) throw new TemplateInstallVanishedError(template.id);
  return { agent, installed: true, updated: false };
}

/**
 * The re-sync half of installTemplate, shared by the plain re-sync path
 * and the lost-install-race fallback. Updates the existing agent row's
 * config snapshot from the template (agent id preserved — threads
 * intact) and reports whether the sync brought anything new.
 */
async function resyncInstalledAgent(
  existingId: string,
  template: AgentTemplate,
  orgId: string,
  syncedAt: Date,
): Promise<InstallResult> {
  // Capture the previous sync snapshot BEFORE the update so `updated`
  // reflects whether this re-sync actually brought anything new.
  const previousSyncedAt =
    (await getAgent(existingId, orgId))?.installedTemplateUpdatedAt ?? null;
  // jwt_secret/jwt_scopes are COALESCEd: the template row may carry no
  // secret because the curator genuinely removed it — or because the
  // stored ciphertext is UNDECRYPTABLE (key rotation/backup mismatch),
  // which rowToTemplate downgrades to secret-less. Either way, nulling
  // would wipe a previously-synced working secret from the agent row
  // (the tombstone fallback would lose its auth). Preserve what the
  // row already has unless the template actually brings a secret.
  const jwtSecretForDb = template.jwtSecret ? encryptSecret(template.jwtSecret) : null;
  const jwtScopesForDb = template.jwtScopes?.join(",") ?? null;
  await query(
    `UPDATE agents
     SET name = $1, description = $2, endpoint = $3, auth_mode = $4,
         jwt_secret = COALESCE($5, agents.jwt_secret),
         jwt_scopes = COALESCE($6, agents.jwt_scopes),
         installed_template_updated_at = $7, updated_at = now()
     WHERE id = $8 AND org_id = $9`,
    [
      template.name,
      template.description,
      template.endpoint,
      template.authMode,
      jwtSecretForDb,
      jwtScopesForDb,
      syncedAt,
      existingId,
      orgId,
    ],
  );
  const agent = await getAgent(existingId, orgId);
  // The row can be deleted by its org at any moment — including between
  // the lookup that produced existingId and this final read. Surface the
  // vanish as a typed error the route maps to 409 (retryable) instead of
  // letting the missing row become a bare 500.
  if (!agent) throw new TemplateInstallVanishedError(template.id);
  const changed = previousSyncedAt === null || template.updatedAt > previousSyncedAt;
  return { agent, installed: false, updated: changed };
}

/**
 * True when the error is a Postgres unique-constraint violation (23505).
 * The node-pg error carries `code`; defensive on anything else.
 */
function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "23505"
  );
}

export interface RunUsage {
  /** Runs inside the window. */
  count: number;
  /** Oldest run's timestamp inside the window (null when none) — the
   * quota reset moment is oldestAt + windowMs. */
  oldestAt: string | null;
}

/**
 * The structural delta a builder sync would pull (#435) — the
 * requirements-snapshot diff the annotate layer computes from the two
 * snapshots it already holds: the INSTALLER's own (the source's snapshot
 * at stamp time) and the AUTHOR's current one. What the sync applies is
 * exactly this diff minus knowledge (knowledge never transplants), so:
 *
 * - model/tools/connectors compare on the snapshot WITHOUT either side's
 *   knowledge field — the sync strips the author's and keeps the copy's.
 * - `instructionsUpdated` is INFERRED, never read: the source stamp
 *   moved (that is why the badge fired) and the requirement-visible
 *   parts are identical — the instructions are the only builder-editable
 *   change left. When the visible parts changed, no claim (the
 *   instructions may or may not also have changed — the delta never
 *   guesses). A meta-only author edit (rename/re-description) or the
 *   author attaching their own corpus also satisfies the inference —
 *   accepted imprecision; the sync lands as an honest no-op there.
 * - `knowledgeContractChanged` flags the AUTHOR's knowledge contract
 *   differing from the copy's — a fact, not an applied change: the sync
 *   keeps the copy's own contract, and the dialog says so.
 * - `knowledgeMergeAvailable` (#436) — BOTH snapshots carry a knowledge
 *   contract, i.e. there are corpora the sync's optional author-documents
 *   merge could pull between: the dialog's merge checkbox shows only when
 *   this is true (no corpus on either side → no checkbox). Presence in the
 *   snapshots is the dialog's proxy for corpus presence; the sync route
 *   re-checks both refs (run truth) and skips the merge when the state
 *   drifted. Contract EQUALITY is deliberately not part of the signal —
 *   a mismatched pair is exactly the merge request the route refuses with
 *   the embedder copy.
 * - `newCredentialNeeds` walks the tools the sync ADDS: the same
 *   contract resolution as the run gate (a present `credentials` array
 *   is authoritative, else the single `requiresKey` dep; the provider
 *   label from `tool.provider` or derived from the dep key). The gate
 *   ignores `platformFallback` (tier dormancy — the platform key serves
 *   nothing today), so a keyed tool is a genuine need either way.
 *
 * Structural facts only — model ids, tool names, flags, key contracts.
 * Never instruction text: the source's config is not read.
 */
export function computeBuilderUpdatePreview(
  installerRequirements: AgentRequirements,
  sourceRequirements: AgentRequirements,
): BuilderUpdatePreview {
  const modelChanged =
    installerRequirements.model.id !== sourceRequirements.model.id;
  const installerToolNames = new Set(
    installerRequirements.tools.map((t) => t.name),
  );
  const sourceToolNames = new Set(sourceRequirements.tools.map((t) => t.name));
  const toolsAdded = [
    ...new Set(
      sourceRequirements.tools
        .filter((t) => !installerToolNames.has(t.name))
        .map((t) => t.name),
    ),
  ];
  const toolsRemoved = [
    ...new Set(
      installerRequirements.tools
        .filter((t) => !sourceToolNames.has(t.name))
        .map((t) => t.name),
    ),
  ];
  const connectorIdsMatch =
    installerRequirements.connectors.map((c) => c.approvedMcp?.sourceConnectorId ?? c.catalogMcp?.id ?? c.id).join(",") ===
    sourceRequirements.connectors.map((c) => c.id).join(",");
  const knowledgeContractChanged =
    installerRequirements.knowledge?.provider !==
      sourceRequirements.knowledge?.provider ||
    installerRequirements.knowledge?.model !==
      sourceRequirements.knowledge?.model;
  // The merge checkbox's visibility (#436): both snapshots carry a
  // knowledge contract — there are corpora to pull between. Contract
  // equality is not part of the signal (a mismatched pair is the merge
  // request the sync route refuses with the embedder copy).
  const knowledgeMergeAvailable =
    Boolean(installerRequirements.knowledge) &&
    Boolean(sourceRequirements.knowledge);
  const newCredentialNeeds: BuilderUpdateCredentialNeed[] = toolsAdded
    .map((name) => {
      const tool = sourceRequirements.tools.find((t) => t.name === name);
      if (!tool) return undefined;
      // The run gate's contract resolution, verbatim: a present
      // `credentials` array is authoritative, else the single
      // `requiresKey` dep (labelled "API key"), else no demand.
      const contract = tool.credentials?.length
        ? tool.credentials
        : tool.requiresKey
          ? [{ depKey: tool.requiresKey, label: "API key" }]
          : [];
      if (contract.length === 0) return undefined;
      return {
        tool: name,
        providerLabel: prettifyProviderLabel(
          tool.provider ?? providerForDepKey(contract[0].depKey),
        ),
        credentials: contract,
      };
    })
    .filter((need): need is BuilderUpdateCredentialNeed => need !== undefined);
  return {
    instructionsUpdated:
      !modelChanged &&
      toolsAdded.length === 0 &&
      toolsRemoved.length === 0 &&
      connectorIdsMatch,
    ...(modelChanged
      ? {
          modelFrom: installerRequirements.model.id,
          modelTo: sourceRequirements.model.id,
        }
      : {}),
    toolsAdded,
    toolsRemoved,
    ...(!connectorIdsMatch && { connectorsChanged: true }),
    knowledgeContractChanged,
    knowledgeMergeAvailable,
    newCredentialNeeds,
  };
}

/**
 * Annotate public agents with curator state for the UI. Batched: one
 * template query per call regardless of agent count.
 *
 * - `templateUnpublished: true` — managed agents whose template is
 *   currently deactivated (the sidebar's "Paused" chip; runs 402
 *   "is currently unpublished" until re-shown). Tombstones never
 *   carry it — Removed wins.
 * - `templateRequiredPlan` — the live template's `requiredPlan` gate,
 *   sent as plain curator state (billing-free). The sidebar client
 *   compares it against the org's plan and renders the 🔒 Pro/Team
 *   chip when unsatisfied. Tombstones never carry it — Removed wins.
 * - `templateTagline`/`templateDescription`/`templateIcon` — the live
 *   template's display copy + emoji, stamped onto managed agents so a
 *   template edit reaches every installed workspace's UI with no re-install (same
 *   live-propagation principle as the runtime's endpoint/auth
 *   resolution). Paused agents get live values too — the template row
 *   still exists, and freezing text during a pause would turn the
 *   un-pause transition into a visible stale→live jump. Tombstones
 *   never carry them — the template row is gone, so the agent row's
 *   install-time snapshot (its own `description`) is all that's left.
 *   Empty-string/null-safe: only real values stamp, so a (legacy) null
 *   row falls back to the agent's own copy client-side.
 *
 * - `builderUpdateAvailable` (#434, re-based onto component versions by
 *   #446) — builder-installed rows whose recorded `installedSourceVersion`
 *   is OLDER than the source agent's stamped `componentVersion`: a real
 *   config version has been published on the source since the install/last
 *   sync, so the installer's sealed copy can pull it via
 *   `POST /api/agents/builder/[id]/sync`. The version stamps move ONLY on
 *   config-version publishes (builder PATCH config publish, knowledge
 *   attach/detach, the sync's own publish) — never on meta-only edits —
 *   so every badge proves a not-yet-pulled version exists and a sync can
 *   never publish a content-identical version. The comparison is the
 *   route's up-to-date gate VERBATIM (one definition, two consumers).
 *   Suppressed when the listing is paused (the sync gate refuses paused
 *   rows — updating a row that 402s is moot) or tombstoned (Removed
 *   wins, like every other annotation). A missing stamp on EITHER side —
 *   a legacy source that has published nothing since migration 0021 — has
 *   no honest comparison to offer, so no badge. Batched: ONE agents query
 *   per call for all the source rows, alongside the one template query.
 *   No AgentOS round trip: the source's version is read from its local
 *   row stamp, never from the platform.
 *
 * - `builderUpdatePreview` (#435) — rides `builderUpdateAvailable` (never
 *   present without it): the STRUCTURAL delta the sync would pull,
 *   computed by `computeBuilderUpdatePreview` from the two requirements
 *   snapshots the annotate layer already holds (the installer row's own
 *   + the source agent's, now selected alongside its stamp in the same
 *   query — still ONE query, one more column). STRUCTURAL FACTS ONLY:
 *   model ids, tool NAMES, flags, key-contract names — never instruction
 *   text or any config content (the sealed-copy pin; the source's config
 *   is never read here — the delta needs no round-trip to the AgentOS).
 *   Carried only when BOTH snapshots parse; absent otherwise (the badge
 *   alone still fires — the sync is the source of truth).
 *
 * Lives here (not agent-store) because it needs the templates table and
 * agent-store must not import template-store (template-store already
 * imports agent-store — a cycle would break the module graph).
 */
export async function annotateAgentTemplateState(
  entries: AgentEntry[],
): Promise<PublicAgent[]> {
  const managed = entries.filter(
    (e) => e.sourceTemplateId && !e.templateRemovedAt,
  );
  const templates = await getTemplatesByIds(
    [...new Set(managed.map((e) => e.sourceTemplateId as string))],
  );
  const inactive = new Set(
    templates.filter((t) => !t.isActive).map((t) => t.id),
  );
  const templatesById = new Map(templates.map((t) => [t.id, t]));
  const planGates = new Map(
    templates
      .filter((t) => t.requiredPlan)
      .map((t) => [t.id, t.requiredPlan as RequiredPlan]),
  );
  // The #446 detection's source stamps: the builder listings' source
  // agents (resolved by the composite identity — the same id CAN exist in
  // a second org), read for their LOCAL component-version stamp. One
  // query for every managed builder install in the batch, whatever the
  // count, and no AgentOS round trip — the stamp is maintained locally by
  // the publishing paths (migration 0021). (The agents table is queried
  // directly here, as findInstalledAgentId already does — the domain row
  // store is agent-store's, but the catalog provenance query is
  // catalog's.)
  const builderListings = templates.filter(
    (t) => t.origin === "builder" && t.sourceAgentId && t.authorOrgId,
  );
  const sourceVersionByKey = new Map<string, number>();
  const sourceRequirementsByKey = new Map<string, AgentRequirements>();
  if (builderListings.length) {
    const sourceIds = [
      ...new Set(builderListings.map((l) => l.sourceAgentId as string)),
    ];
    const sources = await query<{
      id: string;
      org_id: string;
      component_version: number | null;
      requirements: unknown;
    }>(
      `SELECT id, org_id, component_version, requirements FROM agents
       WHERE id IN (${sourceIds.map((_, i) => `$${i + 1}`).join(", ")})`,
      sourceIds,
    );
    for (const row of sources.rows) {
      if (row.component_version !== null) {
        sourceVersionByKey.set(`${row.org_id}/${row.id}`, row.component_version);
      }
      // The same schema every read applies, fail-closed: an unparseable
      // blob simply never yields a preview (the badge alone still fires;
      // the sync route refuses a snapshot-less source with its own 409).
      const parsed = requirementsSchema.safeParse(row.requirements);
      if (parsed.success) {
        sourceRequirementsByKey.set(
          `${row.org_id}/${row.id}`,
          parsed.data as AgentRequirements,
        );
      }
    }
  }
  return entries.map((entry) => {
    const pub = toPublicAgent(entry);
    if (entry.sourceTemplateId && inactive.has(entry.sourceTemplateId)) {
      pub.templateUnpublished = true;
    }
    if (entry.sourceTemplateId && !entry.templateRemovedAt) {
      const template = templatesById.get(entry.sourceTemplateId);
      if (template) {
        // Empty-string-safe: stamp only real copy so a (legacy) null
        // row falls back to the agent's own description client-side.
        if (template.tagline) pub.templateTagline = template.tagline;
        if (template.description) {
          pub.templateDescription = template.description;
        }
        if (template.icon) pub.templateIcon = template.icon;
        const required = planGates.get(entry.sourceTemplateId);
        if (required) pub.templateRequiredPlan = required;
        // The sync badge (#434/#446): only live builder installs, and
        // only when both version stamps are present — a legacy source
        // that has published nothing since migration 0021 has no honest
        // comparison to offer. Same comparison as the sync route's
        // up-to-date gate (one definition, two consumers).
        if (
          template.origin === "builder" &&
          template.sourceAgentId &&
          template.authorOrgId &&
          template.isActive &&
          entry.installedSourceVersion !== undefined
        ) {
          const key = `${template.authorOrgId}/${template.sourceAgentId}`;
          const sourceVersion = sourceVersionByKey.get(key);
          if (
            sourceVersion !== undefined &&
            entry.installedSourceVersion < sourceVersion
          ) {
            pub.builderUpdateAvailable = true;
            // The structural delta (#435) — only when both requirements
            // snapshots parsed (see computeBuilderUpdatePreview). The
            // source snapshot was already selected; no extra query, no
            // AgentOS read.
            const sourceRequirements = sourceRequirementsByKey.get(key);
            if (sourceRequirements && entry.requirements) {
              pub.builderUpdatePreview = computeBuilderUpdatePreview(
                entry.requirements,
                sourceRequirements,
              );
              pub.builderUpdatePreview.knowledgeMergeAvailable &&= Boolean(
                template.sharedKnowledgeBaseId && !template.knowledgeLocked && !entry.knowledgeLocked,
              );
            }
          }
        }
      }
    }
    return pub;
  });
}

/**
 * Count a user's runs of a specific agent inside a rolling window.
 *
 * Rides the existing event log: every run is persisted in `agent_runs`
 * (keyed by thread) and `thread_metadata` carries the agent + user the
 * thread belongs to. No counter infrastructure — the log IS the counter.
 * Both sides of the join are indexed (agent_runs.thread_id,
 * thread_metadata PK + user_id).
 *
 * The window boundary is computed in JS and passed as a parameter (not
 * SQL `now() - interval`) — clock arithmetic stays in one place and
 * pg-mem handles the plain comparison.
 */
export async function getRunUsage(
  userId: string,
  agentId: string,
  windowMs = 24 * 60 * 60 * 1000,
): Promise<RunUsage> {
  const since = new Date(Date.now() - windowMs);
  const result = await query<{ count: number; oldest: Date | string | null }>(
    `SELECT count(*)::int AS count, min(r.created_at) AS oldest
     FROM agent_runs r
     JOIN thread_metadata t ON t.thread_id = r.thread_id
     WHERE t.user_id = $1 AND t.agent_id = $2 AND r.created_at >= $3`,
    [userId, agentId, since],
  );
  const row = result.rows[0];
  return {
    count: row?.count ?? 0,
    oldestAt: row?.oldest ? iso(row.oldest) : null,
  };
}

/* ------------------------------------------------------------------------ */
/* Builder-origin listings (migration 0019 — publish core)                   */
/*                                                                          */
/* The catalog's second publication model: a builder agent published to the  */
/* catalog by its author. The listing LIVE-TRACKS the author's agent (it     */
/* never copies config — the install flow snapshots from the live source);   */
/* installed agents are owned copies (BYOK, isolated, never re-synced). See  */
/* docs/catalog.md "Two publication models".                                 */
/* ------------------------------------------------------------------------ */

/**
 * Body schema for POST /api/agents/builder/[id]/publish — the listing's
 * card copy. Reuses the platform card shapes (name/tagline/description/icon)
 * verbatim; endpoint/auth/quota fields are platform concepts and are
 * deliberately ABSENT — builder listings carry none (endpoint '' placeholder,
 * auth 'none', no plan gate or quota: builder listings are free in v1).
 * Icon optional → absent stores null (the card falls back to the
 * first-letter placeholder, same as platform cards).
 */
export const builderPublishBodySchema = z.object({
  name: fieldShapes.name,
  tagline: fieldShapes.tagline,
  description: fieldShapes.description,
  icon: fieldShapes.icon,
  sharedKnowledgeBaseId: z.string().min(1).max(64).nullable().optional(),
  knowledgeLocked: z.boolean().optional(),
});
export type BuilderPublishInput = z.infer<typeof builderPublishBodySchema>;

/** The publish uniquifier's retry budget: the plain base, then the
 *  suffixed forms `-2` … `-${BUILDER_SLUG_MAX_ATTEMPTS}`. */
const BUILDER_SLUG_MAX_ATTEMPTS = 25;
/** Widest suffix the uniquifier appends (`-${BUILDER_SLUG_MAX_ATTEMPTS}`
 *  → "-25", 3 chars). deriveTemplateSlug clamps the base to the slug
 *  schema's 64-char cap MINUS this headroom, so base + suffix — even the
 *  widest — never exceeds the cap. */
const BUILDER_SLUG_SUFFIX_HEADROOM = `-${BUILDER_SLUG_MAX_ATTEMPTS}`.length;

/**
 * Derive a slug from a builder listing's name — server-side generation
 * (platform templates take a curator-authored slug; builder authors never
 * see the field). Lowercases, strips diacritics (NFKD), collapses every
 * non-[a-z0-9] run to one dash, trims, clamps to the schema's 64-char
 * cap minus headroom for the widest `-N` uniquifier suffix (so base +
 * suffix always fits the cap), and falls back to "agent" when nothing
 * legal survives (an all-emoji name). Uniquification is
 * publishBuilderTemplate's job (it appends -2, -3, … under the slug
 * UNIQUE constraint).
 */
export function deriveTemplateSlug(name: string): string {
  const base = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64 - BUILDER_SLUG_SUFFIX_HEADROOM)
    .replace(/-+$/g, "");
  return base || "agent";
}

/**
 * The listing that live-tracks a builder agent — null when unpublished
 * (never published) or absent. One listing per source agent is a DB
 * invariant (0019's partial unique index on source_agent_id).
 *
 * #439 — the resolution is GLOBAL by source_agent_id, while agent rows
 * are keyed (id, org_id): the same id CAN exist in two orgs, so a
 * resolved listing is provenance-claimed, not caller-proven. Every route
 * that gates on an in-org agent (getAgent(id, user.orgId) → author gate)
 * must compare the listing's authorOrgId against that agent's orgId
 * (isListingForOrg below) before reading or writing it. The store's own
 * builder-listing mutations (publishBuilderTemplate,
 * unpublishBuilderTemplate, updateBuilderTemplate) likewise resolve or
 * write by source_agent_id alone and rely on the route gate for this.
 * The two agent-delete routes share the re-proof through
 * unpublishListingForDeletedSourceAgent below (#498, single-sourced in
 * #537): on a mismatch the listing reads as no-listing — the flip and
 * the #481 tombstone stamp are skipped and only the local delete
 * proceeds. The same holds
 * for the remaining by-construction consumers — the install/KB-preview
 * source read (readBuilderSourceSnapshot) and the /agents badge
 * detection (builderUpdateAvailable / builderUpdatePreview in
 * annotateAgentTemplateState) — both resolve the source through the
 * claimed (sourceAgentId, authorOrgId) pair.
 */
export async function getBuilderTemplateBySourceAgentId(
  sourceAgentId: string,
): Promise<AgentTemplate | null> {
  const result = await query<TemplateRow>(
    `SELECT ${TEMPLATE_COLUMNS} FROM agent_templates WHERE source_agent_id = $1`,
    [sourceAgentId],
  );
  return result.rows[0] ? rowToTemplate(result.rows[0]) : null;
}

/**
 * #439 — whether a builder listing resolved by source_agent_id belongs
 * to the given agent's org. The source-agent lookup is global (agent
 * rows are keyed (id, org_id), so the same id can exist in two orgs),
 * and the routes' authority is the in-org agent's author — which equals
 * the listing's attribution only by construction. Callers that gated on
 * an in-org agent pass that agent's orgId here before acting on the
 * listing; false → answer the caller's own no-listing posture (the
 * foreign-org listing is not theirs to see or touch).
 */
export function isListingForOrg(
  listing: Pick<AgentTemplate, "authorOrgId">,
  agentOrgId: string,
): boolean {
  return listing.authorOrgId === agentOrgId;
}

export interface PublishBuilderListingInput {
  /** The agent row this listing live-tracks (the publish source). */
  sourceAgentId: string;
  /** The member who published — server-stamped from the session. */
  authorUserId: string;
  /** The org the author published from — server-stamped from the session. */
  authorOrgId: string;
  /** The author-authored card copy (the wire body, already zod-validated). */
  card: BuilderPublishInput;
}

export type PublishBuilderResult =
  | { status: "created"; listing: AgentTemplate }
  | { status: "republished"; listing: AgentTemplate }
  | { status: "alreadyPublished"; listing: AgentTemplate };

/**
 * Reactivate an unpublished listing and apply the submitted card copy
 * (author-authored listing metadata — wholesale replace; icon absent
 * clears it). The slug is NOT touched: it is the public /catalog#slug
 * anchor, stable from first publication even when the name changes.
 */
async function reactivateBuilderListing(
  id: string,
  card: BuilderPublishInput,
): Promise<AgentTemplate> {
  const result = await query<TemplateRow>(
    `UPDATE agent_templates
     SET name = $1, tagline = $2, description = $3,
         icon = $4, is_active = TRUE, updated_at = now(), shared_knowledge_base_id = $6,
         knowledge_locked = COALESCE($7, knowledge_locked)
     WHERE id = $5
     RETURNING ${TEMPLATE_COLUMNS}`,
    [card.name, card.tagline, card.description, card.icon ?? null, id, card.sharedKnowledgeBaseId ?? null, card.knowledgeLocked ?? null],
  );
  return rowToTemplate(result.rows[0]);
}

async function insertBuilderListing(
  input: PublishBuilderListingInput,
  slug: string,
): Promise<AgentTemplate> {
  const result = await query<TemplateRow>(
    `INSERT INTO agent_templates
       (id, slug, name, tagline, description, icon, endpoint, auth_mode,
        sort_order, is_active, origin, source_agent_id, author_user_id, author_org_id,
        shared_knowledge_base_id, knowledge_locked)
     VALUES ($1, $2, $3, $4, $5, $6, '', 'none', 0, TRUE, 'builder', $7, $8, $9, $10, $11)
     RETURNING ${TEMPLATE_COLUMNS}`,
    [
      generateAgentId(),
      slug,
      input.card.name,
      input.card.tagline,
      input.card.description,
      input.card.icon ?? null,
      input.sourceAgentId,
      input.authorUserId,
      input.authorOrgId,
      input.card.sharedKnowledgeBaseId ?? null,
      input.card.knowledgeLocked ?? false,
    ],
  );
  return rowToTemplate(result.rows[0]);
}

/**
 * Publish a builder agent as a catalog listing — the store half of the
 * publish route (all DB state transitions + concurrency live here, same
 * posture as installTemplate):
 *
 * - No listing yet → create one (slug derived from the name and
 *   uniquified; origin 'builder'; the author + org stamped from the
 *   caller's session — never client-supplied).
 * - Unpublished listing → re-publish: reactivate and apply the submitted
 *   card copy (the slug stays as first published — stable public anchor).
 * - Live listing → alreadyPublished (the route maps this to 409 naming
 *   the existing listing).
 *
 * Concurrency: the find-then-insert race is DB-enforced by 0019's partial
 * unique index on source_agent_id — a losing concurrent publish raises
 * 23505, and a fresh read distinguishes the same-agent race (the winner's
 * listing exists → surface its current state) from a plain slug collision
 * (the loop tries the next -N suffix under 0010's slug UNIQUE index).
 */
export async function publishBuilderTemplate(
  input: PublishBuilderListingInput,
): Promise<PublishBuilderResult> {
  const existing = await getBuilderTemplateBySourceAgentId(input.sourceAgentId);
  if (existing) {
    if (existing.isActive) {
      return { status: "alreadyPublished", listing: existing };
    }
    return {
      status: "republished",
      listing: await reactivateBuilderListing(existing.id, input.card),
    };
  }

  const base = deriveTemplateSlug(input.card.name);
  let lastError: unknown;
  for (let attempt = 0; attempt < BUILDER_SLUG_MAX_ATTEMPTS; attempt++) {
    const slug = attempt === 0 ? base : `${base}-${attempt + 1}`;
    try {
      return {
        status: "created",
        listing: await insertBuilderListing(input, slug),
      };
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      lastError = err;
      const winner = await getBuilderTemplateBySourceAgentId(input.sourceAgentId);
      if (winner) {
        // Same-agent race: the other publish won — its CURRENT state is
        // the answer (live → alreadyPublished; just unpublished → a
        // re-publish on the winner's row applies our card).
        if (winner.isActive) {
          return { status: "alreadyPublished", listing: winner };
        }
        return {
          status: "republished",
          listing: await reactivateBuilderListing(winner.id, input.card),
        };
      }
      // Plain slug collision (another agent's listing holds the slug) —
      // the next attempt suffixes -N.
    }
  }
  throw lastError ?? new Error("Could not allocate a unique listing slug");
}

/**
 * Unpublish the listing that tracks a builder agent — the reversible kill
 * switch (is_active = FALSE, the exact AGENT_UNPUBLISHED machinery the
 * catalog run gate reads: installed copies 402 until re-published, while
 * history stays viewable). Null when the agent has no listing. Idempotent
 * on an already-unpublished listing (the write re-stamps updated_at, the
 * state doesn't change — and the tombstoneInstalls stamp below still
 * fires, so an author deleting an agent behind an already-paused listing
 * still lands the copies in Removed). Installed copies are deliberately
 * untouched BY DEFAULT — the rows are never tombstoned, but their runs
 * 402 until re-publication.
 *
 * `opts.tombstoneInstalls` (#481) is for the AUTHOR-DELETE cascade only
 * (`unpublishListingForDeletedSourceAgent` below, shared by both agent
 * DELETE routes): the source agent is gone, so nobody can
 * ever re-publish and the pause would be permanent — the copies must not
 * promise "it may come back" forever. With the flag, every installed copy
 * of the listing is ALSO stamped `template_deleted_at` in the SAME
 * transaction (tombstoneInstalledCopiesIn — the deleteTemplate machinery):
 * the existing Removed state — gray chip, past chats viewable, runs 410
 * AGENT_REMOVED. The plain unpublish route (and every reversible
 * authority behind it) never passes the flag: a paused listing can still
 * return, so its installs stay pausable-and-resumable.
 *
 * Moderation tail (#415): a successful flip is also the TAKEDOWN the
 * report queue was waiting on, whatever authority performed it (the
 * author's own unpublish included — the listing left the catalog, which
 * is what every open report about it was flagging). The listing's open
 * reports auto-resolve to 'taken_down' in the SAME transaction
 * (resolveOpenReportsForListingIn); resolved_by carries the acting user
 * when the caller passes one — every route path does (the publish
 * route's takedown affordances AND both agent-delete auto-unpublish
 * paths stamp their session user); null is only the defensive fallback
 * for a caller that omits the option. Re-publishing does NOT reopen
 * reports — a fresh report is the re-flag mechanism.
 */
export async function unpublishBuilderTemplate(
  sourceAgentId: string,
  opts?: { actorUserId?: string; tombstoneInstalls?: boolean },
): Promise<AgentTemplate | null> {
  return withTransaction(async (client) => {
    const result = await client.query<TemplateRow>(
      `UPDATE agent_templates
       SET is_active = FALSE, updated_at = now()
       WHERE source_agent_id = $1
       RETURNING ${TEMPLATE_COLUMNS}`,
      [sourceAgentId],
    );
    if (!result.rows[0]) return null;
    await resolveOpenReportsForListingIn(
      client,
      result.rows[0].id,
      opts?.actorUserId ?? null,
    );
    if (opts?.tombstoneInstalls) {
      // #481: the flip is the author-delete cascade's auto-unpublish — the
      // source agent is being deleted, so the listing can never return.
      // Stamp the installer copies into the existing Removed state, atomic
      // with the flip: a crash between them would leave copies promising
      // "it may come back" behind a source that never will.
      await tombstoneInstalledCopiesIn(client, result.rows[0].id);
    }
    return rowToTemplate(result.rows[0]);
  });
}

/**
 * The author-delete auto-unpublish cascade shared by both agent-DELETE
 * routes (#537): resolve the listing globally by source agent id, re-prove
 * org ownership (#439/#498 — the listing resolves by source_agent_id while
 * agent rows are keyed (id, org_id)), then flip it and tombstone installed
 * copies (#481) atomically via unpublishBuilderTemplate.
 *
 * A mismatch reads as no-listing: neither the flip nor the stamp runs, and
 * the call resolves normally so the caller's local delete proceeds. No
 * listing at all is likewise a no-op. Throws on DB failure — callers own
 * the abortable-500 posture, their ordering (the flip runs before the
 * platform/local deletes, as the one unrecoverable outcome is a LIVE
 * listing behind a deleted agent) and their own log prefix.
 */
export async function unpublishListingForDeletedSourceAgent(
  sourceAgentId: string,
  opts: { authorOrgId: string; actorUserId: string },
): Promise<void> {
  // #439 re-proof — the same predicate the publish routes run before
  // reading or writing a listing. The listing resolves GLOBALLY by
  // source_agent_id while agent rows are keyed (id, org_id), so under
  // the theoretical twin-org id collision the row resolved here could
  // be a foreign org's listing. A mismatch reads as no-listing: the
  // unpublish AND the tombstone stamp are skipped entirely and only
  // the local delete proceeds. The flip below resolves the same key
  // this read just proved, and one listing per source agent is a DB
  // invariant (0019's partial unique index), so it can only hit the
  // row the proof checked.
  const listing = await getBuilderTemplateBySourceAgentId(sourceAgentId);
  if (!listing || !isListingForOrg(listing, opts.authorOrgId)) return;
  // tombstoneInstalls (#481): the source is being DELETED, so nobody can
  // ever re-publish and the copies' pause would be permanent — they must
  // not promise "it may come back" forever. In the same transaction, the
  // installer copies are stamped into the existing Removed state (the
  // deleteTemplate machinery: gray chip, past chats viewable, runs 410),
  // while the listing row itself survives for attribution. The plain
  // unpublish route keeps the reversible posture (no stamp). The deleting
  // actor rides along for the report queue's bookkeeping (#415): the flip
  // auto-resolves the listing's open reports as 'taken_down', stamped
  // with whoever deleted the agent.
  await unpublishBuilderTemplate(sourceAgentId, {
    actorUserId: opts.actorUserId,
    tombstoneInstalls: true,
  });
}

/**
 * Update the card copy (name/tagline/description/icon) of the listing
 * that tracks a builder agent — the store half of the publish route's
 * PATCH (#431). Applied IN PLACE to the existing row: the slug is NOT
 * touched (it is the public /catalog#slug anchor, stable from first
 * publication even when the name changes) and is_active is NOT touched
 * (live-tracking governs CONFIG, not copy — editing the card must never
 * impose the unpublish pause on installed copies). updated_at bumps
 * (the row's own change marker). Icon absent → null (the card falls
 * back to the first-letter placeholder, same as re-publish). Null when
 * the agent has no listing — the route maps that to the same 404
 * no-existence-oracle wording as unpublish.
 *
 * Deliberately takes NO agent-row fields: the card name is LISTING
 * metadata — the source agent's own name/description are never written
 * here (card copy vs config, per the pinned design decision).
 */
export async function updateBuilderTemplate(
  sourceAgentId: string,
  card: BuilderPublishInput,
): Promise<AgentTemplate | null> {
  const result = await query<TemplateRow>(
    `UPDATE agent_templates
     SET name = $1, tagline = $2, description = $3, icon = $4,
         updated_at = now(),
         shared_knowledge_base_id = CASE WHEN $6 THEN $7 ELSE shared_knowledge_base_id END,
         knowledge_locked = COALESCE($8, knowledge_locked)
     WHERE source_agent_id = $5
     RETURNING ${TEMPLATE_COLUMNS}`,
    [
      card.name, card.tagline, card.description, card.icon ?? null, sourceAgentId,
      card.sharedKnowledgeBaseId !== undefined, card.sharedKnowledgeBaseId ?? null,
      card.knowledgeLocked ?? null,
    ],
  );
  return result.rows[0] ? rowToTemplate(result.rows[0]) : null;
}

/**
 * The unpublish authority predicate — THREE branches, exported as one
 * named function so its two consumers can't drift (the unpublish route
 * here; the moderation surface derives its server-side canTakedown bit
 * from this exact predicate — issue #415):
 *
 * 1. the author (ownership) — the listing's author_user_id attribution,
 *    stamped at publish and surviving membership changes (same semantics
 *    as agents.author_user_id);
 * 2. the platform admin (moderation) — role === "admin";
 * 3. an admin/owner of the listing's author_org_id (governance — the
 *    org's name is on the listing).
 *
 * The member lookup mirrors canManageAgents' org-admin query. False for
 * everyone else — the route answers 404 (no existence oracle: an
 * unrelated actor learns nothing about the listing).
 */
export async function canUnpublish(
  listing: Pick<AgentTemplate, "authorUserId" | "authorOrgId">,
  user: RequestUser,
): Promise<boolean> {
  if (listing.authorUserId && listing.authorUserId === user.id) return true;
  if (user.role === "admin") return true;
  if (listing.authorOrgId) {
    const member = await query<{ role: string }>(
      `SELECT role FROM member WHERE "userId" = $1 AND "organizationId" = $2`,
      [user.id, listing.authorOrgId],
    );
    const orgRole = member.rows[0]?.role;
    return orgRole === "owner" || orgRole === "admin";
  }
  return false;
}

/**
 * The publish/unpublish routes' response shape for builder-origin
 * listings — deliberately NOT toPublicTemplate: endpoint/authMode/jwt
 * fields are platform-model concepts (builder rows carry the ''
 * placeholder / 'none'), and the author/org attribution stays server-side
 * (a listing response names the listing, not its owner).
 */
export interface PublicBuilderListing {
  id: string;
  slug: string;
  name: string;
  tagline: string;
  description: string;
  icon?: string;
  origin: "builder";
  isActive: boolean;
  /** Author-only publish responses. Omitted on catalog reads. */
  sharedKnowledgeBaseId?: string;
  knowledgeLocked?: boolean;
  createdAt: string;
  updatedAt: string;
}

export function toPublicBuilderListing(
  listing: AgentTemplate,
): PublicBuilderListing {
  return {
    id: listing.id,
    slug: listing.slug,
    name: listing.name,
    tagline: listing.tagline,
    description: listing.description,
    ...(listing.icon !== undefined ? { icon: listing.icon } : {}),
    origin: "builder",
    isActive: listing.isActive,
    ...(listing.knowledgeLocked ? { knowledgeLocked: true } : {}),
    createdAt: listing.createdAt,
    updatedAt: listing.updatedAt,
  };
}

function listingAllowsKnowledgeCopy(
  listing: Pick<AgentTemplate, "origin" | "isActive" | "authorOrgId" | "authorUserId" | "sharedKnowledgeBaseId">,
  kb: KbEntry,
): boolean {
  return listing.origin === "builder" &&
    listing.isActive &&
    listing.authorOrgId === kb.orgId &&
    !kb.knowledgeLocked &&
    Boolean(listing.authorUserId && listing.authorUserId === kb.createdBy) &&
    listing.sharedKnowledgeBaseId === kb.id;
}

/** Recheck the current grant under the listing row lock before any corpus leaves its org. */
export async function copyListingKnowledgeIfShared(
  listingId: string,
  sourceKey: string,
  targetKey: string,
  options?: { dedupe?: true; expectedKnowledgeLocked?: boolean },
): Promise<boolean> {
  return withTransaction(async (client) => {
    const result = await client.query<Pick<TemplateRow,
      "origin" | "is_active" | "author_org_id" | "author_user_id" | "shared_knowledge_base_id" | "knowledge_locked"
    >>(
      `SELECT origin, is_active, author_org_id, author_user_id, shared_knowledge_base_id, knowledge_locked
       FROM agent_templates WHERE id = $1 FOR UPDATE`,
      [listingId],
    );
    const row = result.rows[0];
    if (row && options?.expectedKnowledgeLocked !== undefined &&
      row.knowledge_locked !== options.expectedKnowledgeLocked) {
      throw new TemplateInstallConflictError(listingId);
    }
    if (!row?.shared_knowledge_base_id || !row.author_org_id || !row.author_user_id ||
      row.origin !== "builder" || !row.is_active) return false;
    if (options?.dedupe && row.knowledge_locked) return false;
    const kb = await getKnowledgeBaseByStorageKey(sourceKey, row.author_org_id, client);
    if (!kb || !listingAllowsKnowledgeCopy({
      origin: row.origin,
      isActive: row.is_active,
      authorOrgId: row.author_org_id,
      authorUserId: row.author_user_id,
      sharedKnowledgeBaseId: row.shared_knowledge_base_id,
    }, kb)) return false;
    if (options?.dedupe) await copyKnowledgeCorpus(sourceKey, targetKey, { dedupe: true });
    else await copyKnowledgeCorpus(sourceKey, targetKey);
    return true;
  });
}

/* ------------------------------------------------------------------------ */
/* The catalog's browse surfaces (#414 — publish + catalog UI)               */
/*                                                                          */
/* The catalog UI is the publish flow's designed surface: the list carries   */
/* ACTIVE builder listings alongside the platform templates, so published    */
/* agents are actually visible/installable in-app and on the public page.    */
/* The #416 interim fence (listTemplates defaulting to platform-only) was    */
/* the pre-UI placeholder; the fence remains ONLY on the store's default     */
/* (the admin ?all=1 list stays platform-only — the catalog-admin form is    */
/* platform-only by contract and builder rows answer BUILDER_MANAGED there). */
/* ------------------------------------------------------------------------ */

/**
 * The active builder listings for the catalog cards, with server-derived
 * attribution display names (see PublicBuilderCatalogListing). Batched
 * lookups cover display names and signed-in viewers' MCP setup hints.
 * A listing whose author or
 * org has no resolvable record carries null and the card renders its
 * fallback. The MCP hint is presence-only.
 *
 * When a `viewer` is in scope, each entry also carries the moderation
 * takedown bit (#415): `canUnpublish(viewer, listing)` VERBATIM — the
 * #384 canCurate pattern, one predicate, two consumers (the unpublish
 * route's gate and this bit), no drift. Computed server-side ONCE per
 * request here (never derived client-side, never lazily per card): the
 * author and the platform admin resolve without a query (the predicate's
 * first two branches), so the per-entry cost is the member lookup only
 * for viewers who aren't obviously an authority — one indexed query per
 * such listing, bounded by the listing count. A `canTakedown` entry also
 * carries `sourceAgentId` — the AGENT id the takedown route is addressed
 * by, shipped exactly when the viewer can act on it. Without a viewer
 * (the public marketing surface) neither field is ever set.
 */
export async function listActiveBuilderListings(
  viewer?: RequestUser,
): Promise<PublicBuilderCatalogListing[]> {
  const listings = await listTemplates({ origin: "builder", activeOnly: true });
  const ids = listings.flatMap(({ sourceAgentId }) => sourceAgentId ? [sourceAgentId] : []);
  const [userNames, orgNames, sources] = await Promise.all([
    resolveUserDisplayNames(
      listings.map((l) => l.authorUserId).filter((v): v is string => Boolean(v)),
    ),
    resolveOrgDisplayNames(
      listings.map((l) => l.authorOrgId).filter((v): v is string => Boolean(v)),
    ),
    ids.length ? query<{ id: string; org_id: string; requirements: AgentRequirements | null }>(
      `SELECT id, org_id, requirements FROM agents WHERE origin = 'builder' AND id = ANY($1::text[])`,
      [ids],
    ) : null,
  ]);
  const sourceEntries = sources?.rows ?? [];
  const checks = await catalogMcpEligibility(sourceEntries.map(({ org_id, requirements }) =>
    ({ orgId: org_id, connectors: requirements?.connectors ?? [] }),
  ));
  const sourcesByKey = new Map(sourceEntries.map(({ id, org_id, requirements }, index) =>
    [JSON.stringify([id, org_id]), { ...checks[index], requirements }] as const,
  ));
  const forListing = (listing: AgentTemplate) => sourcesByKey.get(JSON.stringify([listing.sourceAgentId, listing.authorOrgId]));
  return Promise.all(
    listings.filter((listing) => !forListing(listing)?.blocked.length).map(async (l) => {
      const source = forListing(l);
      const requires = new Set<string>();
      const parsed = requirementsSchema.safeParse(source?.requirements);
      if (parsed.success) {
        for (const [provider, fields] of requiredCredentialFields({ ...parsed.data, knowledge: undefined })) {
          requires.add(`${prettifyProviderLabel(provider)} ${fields.size === 1 && fields.has("api_key") ? "API key" : "credentials"}`);
        }
        for (const tool of parsed.data.tools) {
          const app = appSlugForTool(tool.name);
          if (app) requires.add(`${tool.label ?? prettifyProviderLabel(app)} connection`);
          else if (tool.connection) requires.add(`${prettifyProviderLabel(tool.connection)} connection`);
        }
      }
      for (const server of source?.approved ?? []) {
        requires.add(server.authMode === "bearer" ? `${server.name} token` : server.name);
      }
      const canTakedown = viewer ? await canUnpublish(l, viewer) : false;
      return {
        id: l.id,
        slug: l.slug,
        name: l.name,
        tagline: l.tagline,
        description: l.description,
        ...(l.icon !== undefined ? { icon: l.icon } : {}),
        origin: "builder" as const,
        ...(source?.approved.length && { requiresMcp: true }),
        ...(requires.size > 0 && { setupRequirements: [...requires] }),
        authorName: l.authorUserId ? (userNames.get(l.authorUserId) ?? null) : null,
        authorOrgName: l.authorOrgId ? (orgNames.get(l.authorOrgId) ?? null) : null,
        ...(canTakedown && l.sourceAgentId
          ? { canTakedown: true, sourceAgentId: l.sourceAgentId }
          : {}),
        createdAt: l.createdAt,
        updatedAt: l.updatedAt,
      };
    }),
  );
}

/**
 * The catalog's browse list: active platform templates (their existing
 * order preserved — sort_order, then creation) followed by the active
 * builder listings (oldest first, matching the store's ORDER BY). One
 * helper for both consumers (GET /api/catalog's default list and the
 * public /catalog page) so the surfaces can't drift.
 *
 * `viewer` is optional: the authenticated in-app surface passes the
 * session user (builder entries then carry the server-derived
 * `canTakedown` bit + `sourceAgentId`, #415); the public marketing page
 * calls it WITHOUT one and gets the viewer-less shape.
 */
export async function listCatalogSurface(
  viewer?: RequestUser,
): Promise<CatalogSurfaceEntry[]> {
  const [platform, builder] = await Promise.all([
    listTemplates({ activeOnly: true }),
    listActiveBuilderListings(viewer),
  ]);
  // listTemplates is platform-only by default (the #416 fence, pinned by
  // its own test), so every row here IS platform-origin; the adapter
  // states that fact at the type level (PublicPlatformSurface).
  const platformSurface: PublicPlatformSurface[] = toPublicTemplates(platform).map(
    (t) => ({ ...t, origin: "platform" }),
  );
  return [...platformSurface, ...builder];
}

/* ------------------------------------------------------------------------ */
/* Builder-origin installs (#412 — the owned-copy install flow)              */
/*                                                                          */
/* Installing a builder-origin listing creates an OWNED COPY in the          */
/* installer's org — never a managed reference — snapshotted from the        */
/* author's agent AS IT EXISTS AT INSTALL MOMENT (live-tracking: config      */
/* and corpus under one rule). There is NO re-install concept: installed     */
/* copies are permanently frozen; a call that finds an existing install      */
/* answers "already installed" without touching the agent row.               */
/* ------------------------------------------------------------------------ */

/**
 * Thrown when a listing's SOURCE is gone or unusable at install/preview
 * time: the author's agents row is deleted (the delete flow's
 * auto-unpublish normally lands first — this is the crash window), the
 * AgentOS component is soft-deleted, the stored config is unreadable, or
 * the requirements snapshot is missing (the publish gate's invariant) —
 * and, from the install's #499 re-proof, when the listing itself is no
 * longer active at INSERT time (an author-delete cascade committed
 * between the route's pre-insert read and the install transaction). The
 * routes map it to 400 "no longer available" — nothing installable stands
 * behind the listing, and a retry cannot heal it.
 */
export class BuilderSourceUnavailableError extends Error {
  constructor(readonly listingId: string) {
    super("This listing is no longer available.");
    this.name = "BuilderSourceUnavailableError";
  }
}

/** The three KB states an install resolves to, evaluated AT INSTALL TIME
 *  (the listing's grant must still match the author's attached base):
 *  - "copied" — the listing shares the attached KB: its corpus is row-copied
 *    into a fresh installer-owned KB, then attached.
 *  - "empty"  — source KB exists, flag false: an EMPTY installer-owned KB
 *    (same name + ownership) is created and attached — the company-policies
 *    use case. The installed agent DECLARES knowledge (the run gate demands
 *    the embedding key); retrieval returns nothing until docs land.
 *  - "none"   — no knowledge at all: the config carries no ref, or the
 *    resolved source KB row is gone (the cascade kept the author's snapshot
 *    consistent), or knowledge is disabled on the deployment (accepted
 *    degradation — attach would be refused anyway). Silent: no KB row, no
 *    contract, nothing shared. */
export type BuilderInstallKbState = "copied" | "empty" | "none";

export interface BuilderInstallResult {
  agent: AgentEntry;
  /** true when a NEW agent row was created; false = the org already holds
   *  an install (the honest "already installed" answer — nothing touched). */
  installed: boolean;
  /** Always false — builder installs are never re-synced (owned copies are
   *  frozen). Present for response parity with the platform install. */
  updated: boolean;
  /** The KB row this call created in the INSTALLER's org (flavors
   *  copied/empty). null for flavor "none" — and on the no-op path, which
   *  reports nothing about the pre-existing install's KB. */
  kb: KbEntry | null;
  /** The KB state this install resolved to ("none" on the no-op path). */
  kbState: BuilderInstallKbState;
}

/** What `readBuilderSourceSnapshot` reads — everything the install (and
 *  the installer card's KB preview) needs from the author's side, in ONE
 *  place so the two consumers can't drift. */
interface BuilderSourceSnapshot {
  /** The author's local agents row (the requirements snapshot source). */
  source: AgentEntry;
  /** The author's AgentOS component (existence + deleted_at gate). */
  component: AgentosComponentResponse;
  /** The author's CURRENT stored config — the snapshot base. */
  config: Record<string, unknown>;
  /** The config's knowledge ref, well-formed (`knowledgeRefOf`), or null. */
  ref: { name: string } | null;
}

/**
 * Read the listing's source: the author's agents row (resolved through the
 * AUTHOR's org — `authorOrgId` is the listing's own attribution, not the
 * caller's), the live component, and the current config. Every failure is
 * `BuilderSourceUnavailableError` (a local row/state problem) or the raw
 * AgentosError (a service problem — the routes map it to 502/503); both
 * arrive BEFORE any write in every caller.
 */
async function readBuilderSourceSnapshot(
  listing: AgentTemplate,
): Promise<BuilderSourceSnapshot> {
  if (!listing.sourceAgentId || !listing.authorOrgId) {
    throw new BuilderSourceUnavailableError(listing.id);
  }
  const source = await getAgent(listing.sourceAgentId, listing.authorOrgId);
  if (!source || source.origin !== "builder" || !source.remoteAgentId || source.authorUserId !== listing.authorUserId) {
    throw new BuilderSourceUnavailableError(listing.id);
  }
  // The publish gate requires a requirements snapshot; installing without
  // one would create an ungated copy (the run gate's contract would be
  // missing) — refuse with the same unavailable error.
  if (!source.requirements) {
    throw new BuilderSourceUnavailableError(listing.id);
  }
  const component = await getAgentosComponent(source.remoteAgentId);
  if (component.deleted_at) {
    throw new BuilderSourceUnavailableError(listing.id);
  }
  const config = await getAgentosCurrentConfig(source.remoteAgentId);
  if (!config || !approvalPolicyMatches(config.tool_approvals, source.requirements.approvals)) {
    throw new BuilderSourceUnavailableError(listing.id);
  }
  return { source, component, config, ref: knowledgeRefOf(config) };
}

/** The requirements snapshot minus its knowledge field — the "none"
 *  flavor's diff (exact, since a contract without a config ref would
 *  falsely demand the embedding key). Rest, not a hand-listed shape: a
 *  future AgentRequirements field must survive, not be silently dropped
 *  with knowledge. */
function withoutKnowledgeField(
  requirements: AgentRequirements,
): AgentRequirements {
  const rest: AgentRequirements = { ...requirements };
  delete rest.knowledge;
  return rest;
}

/**
 * The installed copy's requirements snapshot: the source agent's own
 * snapshot (it describes exactly the config that was just read — the
 * builder PATCH re-derives it on every config publish) ± the knowledge
 * contract. Flavors copied/empty OVERRIDE whatever contract the source
 * snapshot carried with the install's own capability-signal read (the
 * current deployment embedder — standard attach behavior); flavor "none"
 * strips the field (the config's ref is being stripped with it). Validated
 * at the write boundary with the same schema every read applies — a
 * snapshot that wouldn't parse must fail the install loudly, never write
 * an ungated row.
 */
function installRequirementsSnapshot(
  base: AgentRequirements,
  kbState: BuilderInstallKbState,
  contract: { provider: string; model: string } | undefined,
): AgentRequirements {
  const next: AgentRequirements =
    kbState === "none" ? withoutKnowledgeField(base) : { ...base, knowledge: contract! };
  const parsed = requirementsSchema.safeParse(next);
  if (!parsed.success) {
    throw new Error(
      "The source agent's requirements snapshot is inconsistent — install refused.",
    );
  }
  return parsed.data as AgentRequirements;
}

/**
 * The sync's requirements snapshot (#434): the author's snapshot with the
 * knowledge contract REPLACED by the installer's own (or stripped when the
 * installer's config references no corpus). Knowledge never transplants —
 * the config's `knowledge.name` ref points at the INSTALLER's own corpus
 * and the embedder contract must stay matched to their existing vectors.
 * Validated at the write boundary with the same schema every read applies
 * (the install snapshot's rule); a snapshot that wouldn't parse must fail
 * the sync loudly, never write an ungated row.
 */
export function syncRequirementsSnapshot(
  base: AgentRequirements,
  contract?: { provider: string; model: string },
): AgentRequirements {
  const next: AgentRequirements = {
    ...withoutKnowledgeField(base),
    ...(contract ? { knowledge: contract } : {}),
  };
  const parsed = requirementsSchema.safeParse(next);
  if (!parsed.success) {
    throw new Error(
      "The author's requirements snapshot is inconsistent — sync refused.",
    );
  }
  return parsed.data as AgentRequirements;
}

/**
 * Install a builder-origin listing as an OWNED COPY into `orgId`
 * (installer `installerUserId` — they own the copy, so the author-only
 * edit gate just works). Snapshots the source agent's CURRENT component
 * config; resolves the three KB states at install moment.
 *
 * Ordering (compensation posture — every write after the first is guarded):
 *
 * 1. No-op check — the org already holds an install → answer it untouched
 *    (there is no re-sync; a stale client's re-call reports state).
 * 2. READS (no writes): the source snapshot, then — only when the config
 *    references a corpus — the capability signal (a disabled/unsupported
 *    signal degrades to flavor "none"; a TRANSPORT failure propagates as
 *    AgentosError) and the source KB row (globally-unique storage-key
 *    lookup into the author's org).
 * 3. The listing re-proof + the agent-row INSERT, ONE transaction (#499):
 *    the caller's listing argument is a snapshot the route read earlier —
 *    an author-delete cascade can commit while this function's platform
 *    reads run, flipping `is_active` behind an install that has not
 *    landed yet. The transaction re-reads the listing's live state under
 *    its own `FOR UPDATE` row lock (the same row the cascade's flip — the
 *    cascade's FIRST statement — locks) before the INSERT: a flipped
 *    listing refuses the install (`BuilderSourceUnavailableError`, the
 *    route's existing 400 posture), a live one proceeds — and a cascade
 *    that had to WAIT on this lock stamps the just-committed copy, since
 *    its tombstone stamp runs after its flip. The INSERT lands BEFORE any
 *    KB work, so a lost install race (the `agents_org_template_uniq`
 *    23505) unwinds NOTHING: the loser re-reads the winner and answers
 *    the no-op. A winner that stays invisible to two lookups surfaces as
 *    the typed conflict (409).
 * 4. KB work + the AgentOS component, under one compensating guard: corpus
 *    copy first (the copy completes BEFORE the KB row/attach persist — a
 *    copy 404 is a zero-row source corpus, i.e. an empty copy; a copy 409
 *    is a caller bug and fails the install), then the KB row, then the
 *    component create. ANY failure compensates in reverse (best-effort
 *    platform orphan delete, corpus delete, KB row, agent row) and
 *    rethrows — a failed install must leave no half-copied corpus and no
 *    agent with a ref to a missing corpus.
 *
 * Plan/count gates are the caller's job (checkTemplateInstall +
 * checkAgentCountLimit), same split as installTemplate.
 */
export async function installBuilderTemplate(
  listing: AgentTemplate,
  orgId: string,
  installerUserId: string,
): Promise<BuilderInstallResult> {
  const noop = (agent: AgentEntry): BuilderInstallResult => ({
    agent,
    installed: false,
    updated: false,
    kb: null,
    kbState: "none",
  });

  const existingId = await findInstalledAgentId(listing.id, orgId);
  if (existingId) {
    const existing = await getAgent(existingId, orgId);
    if (existing) return noop(existing);
    // The row vanished between the lookup and the read — fall through to
    // the fresh-install path (the org deleted their copy; a brand-new
    // install at this moment is the documented re-install-after-delete
    // edge, snapshotted at the new moment).
  }

  // ---- READS (nothing written yet) ----
  const snapshot = await readBuilderSourceSnapshot(listing);
  const { ref } = snapshot;
  const sourceRequirements = snapshot.source.requirements!;
  const requirements = sourceRequirements.connectors.length
    ? withCatalogMcpSettings(sourceRequirements, await resolveCatalogMcp(
        sourceRequirements.connectors, snapshot.source.orgId, sourceRequirements.approvals?.connectors,
        sourceRequirements.approvals?.mcpTools,
      ))
    : sourceRequirements;

  // The capability signal is read ONLY when the config references a corpus
  // — flavor "none" never pays the read. Disabled/unsupported degrades to
  // "none" (the accepted degradation: attach would be refused anyway); a
  // transport failure propagates (AgentosError → 502/503).
  let knowledgeCfg: KnowledgeConfig | undefined;
  if (ref) {
    knowledgeCfg = await fetchKnowledgeConfig();
  }
  const knowledgeEnabled = ref !== null && knowledgeCfg?.enabled === true;

  let sourceKb: KbEntry | null = null;
  if (knowledgeEnabled && ref) {
    sourceKb = await getKnowledgeBaseByStorageKey(ref.name, snapshot.source.orgId);
  }
  const contract = knowledgeCfg?.enabled
    ? { provider: knowledgeCfg.provider, model: knowledgeCfg.model }
    : undefined;

  // ---- The agent row (before any KB work — see the ordering note) ----
  const id = generateAgentId();
  const remoteAgentId = generateAgentId();
  const endpoint = builderEndpoint(remoteAgentId);
  if (!endpoint) {
    // Unreachable in practice (the service reads above require
    // AGENTOS_ENABLED) — but a half-configured env must never produce a
    // broken row.
    throw new AgentosError(
      503,
      "The agent builder isn't enabled on this deployment.",
    );
  }
  let installPolicy: { knowledgeLocked: boolean; kbState: BuilderInstallKbState };
  try {
    installPolicy = await withTransaction(async (client) => {
      // #499: `listing` is the route's earlier read, and the platform
      // reads above take long enough for an author-delete cascade to
      // commit in the gap — flipping `is_active` FALSE and stamping every
      // installed copy. A copy INSERTed after that stamp ran would escape
      // it forever: Paused behind a listing no one can ever re-publish.
      // So the INSERT re-proves the listing's live state FIRST, in the
      // SAME transaction, under the listing row's FOR UPDATE lock — the
      // exact row the cascade's flip (the cascade's first statement)
      // locks. One of two serialized orders plays out, both safe: the
      // flip committed before this read and READ COMMITTED returns the
      // newest committed row after the lock wait (a plain statement's
      // snapshot would do for THAT case, but see below) → refuse, nothing
      // written; or this lock is granted first, the cascade's flip queues
      // on it, and the cascade's tombstone stamp — which runs AFTER the
      // flip inside the cascade's own transaction — executes only once
      // this transaction has committed, so its UPDATE sees and stamps the
      // fresh copy like every other installer copy. A guarded INSERT
      // (`INSERT ... SELECT ... WHERE is_active`) would NOT close the
      // window: a SELECT does not block on the cascade's uncommitted
      // flip, so its statement snapshot can still read is_active TRUE
      // after the cascade's stamp statement already ran.
      const proof = await client.query<Pick<TemplateRow, "is_active" | "knowledge_locked" | "shared_knowledge_base_id">>(
        `SELECT is_active, knowledge_locked, shared_knowledge_base_id
         FROM agent_templates WHERE id = $1 FOR UPDATE`,
        [listing.id],
      );
      const current = proof.rows[0];
      if (!current?.is_active) {
        // Same posture as the route's own pre-insert check, one write
        // later: the listing went (or was already) inactive behind this
        // call — nothing installable stands behind it and a retry cannot
        // heal it. The route's existing BuilderSourceUnavailableError →
        // 400 mapping surfaces it with the crash-window copy.
        throw new BuilderSourceUnavailableError(listing.id);
      }
      const knowledgeLocked = current.knowledge_locked;
      const kbState = sourceKb && (!knowledgeLocked || current.shared_knowledge_base_id === sourceKb.id)
        ? "empty" : "none";
      const nextRequirements = installRequirementsSnapshot(requirements, kbState, contract);
      await client.query(
        `INSERT INTO agents
           (id, name, description, endpoint, org_id, auth_mode, jwt_scopes,
            origin, author_user_id, remote_agent_id, requirements,
            source_template_id, installed_template_updated_at,
            installed_source_version, knowledge_locked)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        [
          id,
          // The row's display copy is the LISTING's card copy — what the
          // installer browsed and clicked (author-authored listing metadata,
          // distinct from the author's agent's own name/description).
          listing.name,
          listing.description,
          endpoint,
          orgId,
          "jwt",
          AGENTOS_USER_SCOPE,
          "builder",
          installerUserId,
          remoteAgentId,
          JSON.stringify(nextRequirements),
          listing.id,
          // The last-sync stamp is the SOURCE AGENT's updated_at (#434): the
          // snapshot is read from the author's live component at this
          // moment, and the source's updated_at is when that config was
          // last published. Stamping the listing's updated_at instead would
          // make the sync badge fire on a brand-new install whenever the
          // author edited their agent between publishing and this install
          // (listing edits bump the listing's clock, not the agent's).
          // updated_at is NOT NULL, so the fallback below is defensive
          // only. (#446: the badge itself no longer reads this stamp — it
          // compares the version recorded below — but the sync route's
          // compensating revert still restores it, so it stays exact.)
          new Date(snapshot.source.updatedAt ?? listing.updatedAt),
          // The recorded source version (#446): the author's component's
          // current_version as this install snapshots it — the other half
          // of the badge comparison. The badge fires only when the source
          // publishes a NEWER version than this, so a fresh install never
          // badges on day one. `?? 0` is the neutral floor for a component
          // that reports no current version (nothing recorded — the next
          // publish badges).
          snapshot.component.current_version ?? 0,
          knowledgeLocked,
        ],
      );
      return { knowledgeLocked, kbState };
    });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    // Lost the install race (0015's agents_org_template_uniq). Nothing has
    // been created beyond the failed INSERT — no corpus copy, no KB row —
    // so the builder-origin fallback is the no-op answer: report the
    // winner's row untouched.
    const winnerId =
      (await findInstalledAgentId(listing.id, orgId)) ??
      (await findInstalledAgentId(listing.id, orgId));
    if (!winnerId) throw new TemplateInstallConflictError(listing.id);
    const winner = await getAgent(winnerId, orgId);
    if (!winner) throw new TemplateInstallVanishedError(listing.id);
    return noop(winner);
  }

  // ---- KB work + component create, under one compensating guard ----
  const { knowledgeLocked } = installPolicy;
  let { kbState } = installPolicy;
  let kb: KbEntry | null = null;
  let corpusTarget: string | null = null;
  try {
    if (sourceKb && kbState !== "none") {
      const freshKbId = generateKbId();
      const targetKey = kbStorageKeyFor(freshKbId);
      try {
        if (await copyListingKnowledgeIfShared(listing.id, sourceKb.storageKey, targetKey, { expectedKnowledgeLocked: knowledgeLocked })) {
          kbState = "copied";
          corpusTarget = targetKey;
        }
      } catch (err) {
        // A shared source with no corpus rows starts empty as well.
        if (err instanceof AgentosError && err.status === 404) {
          kbState = "copied";
          corpusTarget = targetKey;
        } else {
          // A lost response may follow a committed service-side copy.
          await deleteKnowledgeCorpus(targetKey).catch((cErr) => {
            logError("[catalog] compensating corpus delete failed", cErr, {
              targetKey,
            });
          });
          throw err;
        }
      }
      if (knowledgeLocked && kbState !== "copied") {
        // Sharing was revoked while this install was in progress. A locked
        // install with no shared documents has no attachment or key demand.
        kbState = "none";
        await query(
          "UPDATE agents SET requirements = $1 WHERE id = $2 AND org_id = $3",
          [JSON.stringify(installRequirementsSnapshot(requirements, "none", undefined)), id, orgId],
        );
      } else {
        kb = await createKnowledgeBase(
          { name: kbState === "copied" ? sourceKb.name : listing.name, createdBy: installerUserId },
          orgId,
          { id: freshKbId, ...(knowledgeLocked ? { lockedForAgentId: id } : {}) },
        );
      }
    }

    // The snapshotted config, re-stamped for the new component: `id` and
    // `name` are the component identity (the row's name = the listing's);
    // everything else carries through verbatim. The knowledge ref is
    // REWRITTEN to the installer's fresh storage key (publishing the
    // author's key verbatim would point the copy at the AUTHOR's corpus —
    // a cross-org leak) or STRIPPED for flavor "none".
    const config: Record<string, unknown> = {
      ...snapshot.config,
      id: remoteAgentId,
      name: listing.name,
    };
    setConfigMcpServers(config, requirements.connectors, requirements.approvals);
    if (kbState === "none") {
      delete config.knowledge;
    } else {
      config.knowledge = { name: kb!.storageKey };
    }
    try {
      const createdComponent = await createAgentosComponent({
        componentId: remoteAgentId,
        name: listing.name,
        description: listing.description,
        config,
      });
      // Stamp the copy's OWN component version (#446): the install just
      // published the initial config version on it. Best-effort: a missed
      // stamp only delays the copy's own badges until its next publish.
      if (createdComponent.current_version !== null) {
        await stampAgentComponentVersion(
          id,
          orgId,
          createdComponent.current_version,
        ).catch((stampErr) => {
          logError("[catalog] install component-version stamp failed", stampErr, {
            agentId: id,
            orgId,
            remoteAgentId,
          });
        });
      }
    } catch (err) {
      // Best-effort platform-side orphan delete (create-route pattern: a
      // POST that succeeded server-side but whose response timed out leaves
      // a component with no local trace).
      if (!(err instanceof AgentosError) || isAgentosWriteUnconfirmed(err)) {
        await deleteAgentosComponent(remoteAgentId).catch((delErr) => {
          logError("[catalog] compensating platform delete failed", delErr, {
            remoteAgentId,
          });
        });
      }
      throw err;
    }
  } catch (err) {
    // Compensate everything this call created, then rethrow — the route
    // maps AgentosError to 502/503 and everything else to the catch-all.
    if (corpusTarget) {
      await deleteKnowledgeCorpus(corpusTarget).catch((cErr) => {
        logError("[catalog] compensating corpus delete failed", cErr, {
          corpusTarget,
        });
      });
    }
    if (kb) {
      await deleteKnowledgeBase(kb.id, orgId).catch((kErr) => {
        logError("[catalog] compensating KB row delete failed", kErr, {
          kbId: kb!.id,
          orgId,
        });
      });
    }
    await deleteAgent(id, orgId).catch((aErr) => {
      logError("[catalog] compensating agent row delete failed", aErr, {
        agentId: id,
        orgId,
      });
    });
    throw err;
  }

  // The just-created row is unprotected after commit — its org can delete
  // it before this final read (same vanish window as the platform path).
  // The KB artifacts this call created would orphan with it: compensate
  // them, then surface the same typed 409 the platform path uses (a retry
  // takes the fresh-install path).
  const agent = await getAgent(id, orgId);
  if (!agent) {
    // The component was created (the code is past its create call): the
    // vanished row leaves it orphaned platform-side — best-effort delete
    // (create-failure pattern).
    await deleteAgentosComponent(remoteAgentId).catch((delErr) => {
      logError("[catalog] compensating platform delete failed", delErr, {
        remoteAgentId,
      });
    });
    if (corpusTarget) {
      await deleteKnowledgeCorpus(corpusTarget).catch((cErr) => {
        logError("[catalog] compensating corpus delete failed", cErr, {
          corpusTarget,
        });
      });
    }
    if (kb) {
      await deleteKnowledgeBase(kb.id, orgId).catch((kErr) => {
        logError("[catalog] compensating KB row delete failed", kErr, {
          kbId: kb!.id,
          orgId,
        });
      });
    }
    throw new TemplateInstallVanishedError(listing.id);
  }
  return { agent, installed: true, updated: false, kb, kbState };
}

/**
 * The installer card's KB preview (GET /api/catalog/[id] for builder
 * listings) — the three states as they would resolve AT INSTALL TIME,
 * evaluated live: the source config's ref, the deployment's capability
 * signal, the listing's grant for the source KB (read now —
 * flips reach future cards and future installs alike). Read-only: nothing
 * here writes.
 *
 * - copied: the source KB's name + its corpus's document count (what a
 *   copy would carry) + the embedding-key requirement.
 * - empty: the source KB's name + the embedding-key requirement — the
 *   install will create an EMPTY KB under the same name.
 * - none: nothing exposed — no KB row, no requirement (the UI issue
 *   renders the absence).
 *
 * `requiresEmbeddingKey` carries the contract the install will freeze (the
 * capability signal's provider/model — the requirements contract's
 * presence IS the requirement, the same rule the builder uses).
 */
export interface BuilderListingKnowledgePreview {
  state: BuilderInstallKbState;
  knowledgeLocked?: boolean;
  /** The source KB's display name — the installer's copy carries it
   *  (copied/empty). */
  name?: string;
  /** The source corpus's document count — what a copy would carry
   *  (copied only; an empty slot copies nothing and shows no count). */
  docCount?: number;
  /** The embedding-key demand (copied/empty). */
  requiresEmbeddingKey?: boolean;
  provider?: string;
  model?: string;
}

export async function getBuilderListingKnowledgeState(
  listing: AgentTemplate,
): Promise<BuilderListingKnowledgePreview> {
  const snapshot = await readBuilderSourceSnapshot(listing);
  const policy = listing.knowledgeLocked ? { knowledgeLocked: true } : {};
  if (!snapshot.ref) {
    return { state: "none", ...policy };
  }
  const knowledgeCfg = await fetchKnowledgeConfig();
  if (!knowledgeCfg.enabled) {
    // The accepted degradation, previewed honestly: the install would
    // proceed without knowledge.
    return { state: "none", ...policy };
  }
  const sourceKb = await getKnowledgeBaseByStorageKey(snapshot.ref.name, snapshot.source.orgId);
  if (!sourceKb) {
    // The cascade deleted the source KB — the install would silently
    // install without knowledge; the card shows nothing.
    return { state: "none", ...policy };
  }
  const base = {
    name: sourceKb.name,
    requiresEmbeddingKey: true,
    provider: knowledgeCfg.provider,
    model: knowledgeCfg.model,
  };
  if (!listingAllowsKnowledgeCopy(listing, sourceKb)) {
    return listing.knowledgeLocked
      ? { state: "none", ...policy }
      : { state: "empty", ...base, name: listing.name };
  }
  const docs = await fetchKnowledgeList(snapshot.ref.name);
  return { state: "copied", ...base, ...policy, docCount: docs.length };
}

/* ------------------------------------------------------------------------ */
/* Installer-initiated config sync (#434)                                    */
/*                                                                          */
/* The ONE update channel an owned copy gets (installed copies are sealed   */
/* — the installer can't edit the recipe): the sync route publishes the     */
/* author's CURRENT component config as the next version on the installer's */
/* EXISTING component and refreshes the local snapshot + stamp here. The    */
/* agent row and component id never change, so threads survive and the      */
/* installer's knowledge block survives (knowledge never transplants).      */
/* Never automatic — this is the only sync writer, always installer-        */
/* initiated.                                                               */
/* ------------------------------------------------------------------------ */

/**
 * The sync's local half: the synced requirements snapshot and the
 * last-sync stamp land in ONE transaction, so the row can never claim
 * "up to date" (stamp bumped) while still carrying the OLD snapshot —
 * the silent-ungate hazard (the stale snapshot's run gate misses a dep
 * the new config declares). False orderings from two separate writes:
 * stamp-first would hide a pending update; snapshot-first would badge a
 * copy whose gate still gates the old deps.
 *
 * The stamp is the SOURCE agent's `updated_at` — the config's version
 * moment the sync just pulled. (#446: the badge and the route's
 * up-to-date gate now compare `recordedSourceVersion` against the source
 * row's `component_version` stamp instead; this timestamp stamp stays for
 * the compensating revert, which restores it verbatim.)
 *
 * `requirements: null` / `stamp: null` restore a prior state verbatim —
 * the route's compensating revert uses the same function so a failed
 * AgentOS publish cannot leave the local half synced (the local
 * projection never leads the platform, the same posture as the builder
 * PATCH). A `recordedSourceVersion` of null/undefined restores the
 * neutral floor (0) rather than SQL NULL — the recorded stamp is NOT
 * NULL (#446: the "no stamp" state IS the floor; a NULL recorded value
 * could never be compared and nothing would heal it). Returns false when
 * the row vanished
 * mid-call (its org deleted the copy between the route's read and this
 * write) — the route maps that to 404.
 */
export async function applyBuilderInstallSync(
  agentId: string,
  orgId: string,
  requirements: AgentRequirements | null,
  stamp: Date | null,
  recordedSourceVersion: number | null,
): Promise<boolean> {
  // Write-boundary validation — the same schema every read applies. The
  // snapshot arrives buildRequirements/installRequirementsSnapshot-
  // validated, but the boundary is the rule: an unparseable blob must
  // fail the write loudly, never silently ungate the row on read.
  if (requirements) {
    const parsed = requirementsSchema.safeParse(requirements);
    if (!parsed.success) {
      throw new Error(
        "The synced requirements snapshot is inconsistent — sync refused.",
      );
    }
  }
  let wrote = false;
  await withTransaction(async (client) => {
    const result = await client.query(
      `UPDATE agents
       SET requirements = $1, installed_template_updated_at = $2,
           installed_source_version = $3, updated_at = now()
       WHERE id = $4 AND org_id = $5`,
      [
        requirements ? JSON.stringify(requirements) : null,
        stamp,
        recordedSourceVersion ?? 0,
        agentId,
        orgId,
      ],
    );
    wrote = (result.rowCount ?? 0) > 0;
  });
  return wrote;
}
