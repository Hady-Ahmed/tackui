import { builderApprovalsSchema } from "@/lib/tools/permissions";
import { randomUUID } from "node:crypto";
import { query, withTransaction } from "@/lib/db/pg";
import { decryptSecret, encryptSecret, isEncrypted } from "@/lib/crypto/encrypt";
import { z } from "zod";
import type {
  AgentAuthMode,
  AgentEntry,
  AgentOrigin,
  AgentRequirements,
  AgentSecretStatus,
  PublicAgent,
} from "./agents.config";
import { AGENT_ORIGINS } from "./agents.config";
import { logError, logWarn } from "@/lib/log/error";
import { dataSourceIdsSchema } from "@/lib/data-sources/contract";
import { mcpServerContractSchema } from "@/lib/connectors/mcp-contract";

const agentAuthModeSchema = z.enum(["none", "jwt"]);
const agentOriginSchema = z.enum(AGENT_ORIGINS);

// Existing snapshots identify the adapter even when they still declare the
// former shared Azure key. Update the requirement without moving any secret.
const legacyAzureModelDepKeys = new Map([
  ["azure-openai-chat", "azure_openai_api_key"],
  ["azure-openai-responses", "azure_openai_api_key"],
  ["azure-claude", "azure_foundry_claude_api_key"],
]);

/**
 * The shape of the per-agent requirements snapshot stored with the row.
 * One schema, two consumers: `parseRequirements` gates every READ (fail
 * closed — an unparseable blob drops the requirements and parseRequirements
 * logs loudly; the run gate then BLOCKS builder agents whose requirements
 * came back undefined, because a builder row always carries a snapshot —
 * undefined ⇔ stale), and `buildRequirements` validates every WRITE
 * so a malformed platform-catalog row surfaces as a 4xx at save time
 * instead of silently ungateing the agent later.
 */
export const requirementsSchema = z.object({
  approvals: builderApprovalsSchema.optional(),
  model: z.object({
    provider: z.string().min(1),
    id: z.string().min(1),
    platformTier: z.boolean(),
    // Keyless providers (e.g. ollama) — false tells the run gate to demand
    // no key at all (the provider is excluded from the credentials catalog,
    // so a demanded key would be unsatisfiable). Optional, not defaulted:
    // snapshots written before the field must stay "legacy" (undefined),
    // which the gate treats as keyed — defaulting to true would be
    // indistinguishable from an explicit true and silently re-shape old
    // rows on read.
    requiresKey: z.boolean().optional(),
    // The platform's DECLARED dep key (e.g. "openai_api_key") — the run
    // gate consumes it instead of deriving `<slug>_api_key` from the slug,
    // which would miss for door slugs (openai-responses shares
    // openai_api_key). REQUIRED on keyed models (null = keyless): a
    // snapshot without one is stale — the gate refuses to guess a dep key,
    // because slug math is exactly what breaks for doors. Old snapshots
    // (written before this field) fail this schema and must be re-saved.
    depKey: z.string().min(1).nullable(),
    // The registry binding name (e.g. "OpenAIResponses") — sent back with
    // the component config so same-id doors bind exactly. Required for the
    // same reason: an id-only config first-matches the registry on id,
    // which silently runs the wrong door once a same-id door exists.
    name: z.string().min(1),
  }).transform((model) => {
    if (model.depKey !== "azure_api_key") return model;
    const depKey = legacyAzureModelDepKeys.get(model.provider);
    return depKey ? { ...model, depKey } : model;
  }),
  tools: z.array(
    z.object({
      name: z.string().min(1),
      label: z.string().min(1).optional(),
      requiresKey: z.string().nullable().optional(),
      provider: z.string().nullable().optional(),
      // A connection-backed toolkit (OAuth, e.g. Etsy). The value is the
      // connection provider slug; the run gate resolves its deps from the
      // per-user connection row and the generic credential loop skips it.
      connection: z.string().min(1).optional(),
      // The credential contract (multi-credential toolkits list several).
      // Absent on pre-0014 snapshots — the run gate then treats the single
      // requiresKey dep as the contract.
      credentials: z
        .array(z.object({ depKey: z.string().min(1), label: z.string().min(1) }))
        .optional(),
      // Snapshots created before turn 5 lack the flag — default false
      // (fail-closed: the run gate 402s rather than silently using the
      // platform key).
      platformFallback: z.boolean().default(false),
    }),
  ),
  // Connector refs: the stable ID (what the stored AgentOS config
  // declares — a delete-and-recreate gets a NEW id, which the id-based
  // snapshot makes visible to the run gate) + the org-facing name for
  // copy. Pre-id snapshots (bare name strings) fail this schema and drop
  // the whole blob — fail-closed, the run gate then demands a re-save.
  connectors: z.array(
    z.object({
      id: z.string().min(1), name: z.string().min(1),
      approvedMcp: z.object({ serverId: z.uuid(), sourceConnectorId: z.string().min(1) }).optional(),
      catalogMcp: mcpServerContractSchema.optional(),
    }),
  ),
  // The knowledge/embedding contract — present ⇔ the stored config
  // references a knowledge corpus. OPTIONAL WITHOUT A DEFAULT: an
  // undeclared field is silently stripped on EVERY store write AND read
  // (the zod round-trip gotcha), which would turn the run gate's
  // embedding-key demand into dead code; a default would materialize the
  // field on snapshots that never had it. Both directions are pinned in
  // the store round-trip tests.
  knowledge: z
    .object({ provider: z.string().min(1), model: z.string().min(1) })
    .optional(),
});

// Shared field definitions — used by the create + update input schemas
// below. `id` is intentionally absent: it is server-generated on create
// (see generateAgentId) and comes from the URL path param on update.
const fieldShapes = {
  name: z.string().min(1).max(100),
  description: z.string().trim().min(1, "Description is required").max(300),
  endpoint: z.url(),
  authMode: agentAuthModeSchema.default("none"),
  // HS256 needs ≥256 bits = 32 chars. Only validated when present
  // (blank submit on PATCH preserves the existing value — see
  // updateAgent's blank-preserve pattern).
  jwtSecret: z.string().min(32).optional(),
  // Optional JWT `scopes` claim — a list of permission scopes included
  // in the JWT payload when the backend has authorization=True enabled.
  // Only needed when the backend requires specific scopes; omit
  // entirely when the backend's authorization is off (the default).
  jwtScopes: z.array(z.string()).optional(),
};

/**
 * Builder-provenance fields (migration 0013) — layered on top of the base
 * shapes for the builder create/update path (lib/agents/builder) and the
 * internal row schema. The admin /agents form schemas use ONLY the base
 * shapes so clients there can't forge origin="builder".
 */
const builderFieldShapes = {
  ...fieldShapes,
  origin: agentOriginSchema.optional(),
  authorUserId: z.string().min(1).optional(),
  remoteAgentId: z.string().min(1).optional(),
  dataSourceIds: dataSourceIdsSchema.optional(),
  // Nullish (not just optional): the compensating revert in the builder
  // PATCH route must be able to CLEAR a snapshot it added on a row that
  // had none — null is only ever sent by that internal revert, never by
  // a client body (the route constructs its UpdateBuilderAgentInput, it
  // doesn't forward the raw request body).
  requirements: requirementsSchema.nullish(),
};

/**
 * Body schema for POST /api/agents. `id` is never accepted from the
 * client — the server generates it. If a client sends `id`, zod's
 * default `.strip()` behavior drops unknown keys, so it's ignored.
 */
export const createAgentBodySchema = z.object(fieldShapes);
export type CreateAgentInput = z.infer<typeof createAgentBodySchema>;

/**
 * Body schemas for the builder create/update path (lib/agents/builder) —
 * the base shapes plus builder provenance. The admin /agents form uses the
 * base schemas only, so clients there can't forge origin="builder".
 *
 * Only the inferred TYPES are exported: the builder routes validate with
 * lib/agents/builder.ts's own schemas, so no runtime schema object needs
 * to escape this module (the row schema below reuses the shapes).
 */
export type CreateBuilderAgentInput = z.infer<z.ZodObject<typeof builderFieldShapes>>;
export type UpdateBuilderAgentInput = z.infer<
  ReturnType<z.ZodObject<typeof builderFieldShapes>["partial"]>
>;

/**
 * Body schema for PATCH /api/agents/[id]. All fields optional; `id`
 * is never accepted (comes from the URL path param).
 */
export const updateAgentBodySchema = z.object(fieldShapes).partial();
export type UpdateAgentInput = z.infer<typeof updateAgentBodySchema>;

/**
 * Internal schema used to validate a fully-merged agent row before
 * persisting (in updateAgent). Includes `id` because it's part of the
 * row, but `id` here comes from the URL param / existing row — never
 * from client input.
 */
const agentRowSchema = z.object({
  id: z.string().min(1).max(64),
  ...builderFieldShapes,
});

interface AgentRow {
  id: string;
  name: string;
  description: string | null;
  endpoint: string;
  org_id: string;
  auth_mode: string | null;
  jwt_secret: string | null;
  jwt_scopes: string | null;
  source_template_id: string | null;
  knowledge_locked: boolean;
  installed_template_updated_at: Date | string | null;
  component_version: number | null;
  installed_source_version: number | null;
  template_deleted_at: Date | string | null;
  origin: string | null;
  author_user_id: string | null;
  remote_agent_id: string | null;
  data_source_ids: string[];
  requirements: unknown;
  updated_at: Date | string | null;
}

function parseRequirements(raw: unknown): AgentRequirements | undefined {
  if (raw == null) return undefined;
  const parsed = requirementsSchema.safeParse(raw);
  if (!parsed.success) {
    // Fail closed — but make the corruption OBSERVABLE. Dropping the blob
    // silently would look identical to "snapshot-less row". The run gate
    // blocks builder agents whose requirements came back undefined (a
    // builder row always carries a snapshot; undefined ⇔ stale), so this
    // never runs ungated — the warn is for the operator's logs.
    logWarn(
      "[agent-store] unparseable requirements blob — agent runs gated as stale",
      parsed.error,
    );
    return undefined;
  }
  return parsed.data;
}

const AGENT_SELECT_COLUMNS =
  `id, name, description, endpoint, org_id, auth_mode, jwt_secret, jwt_scopes,
   source_template_id, knowledge_locked, installed_template_updated_at, component_version,
   installed_source_version, template_deleted_at,
   origin, author_user_id, remote_agent_id, requirements, data_source_ids, updated_at` as const;

function rowToEntry(row: AgentRow): AgentEntry {
  // Presence-only mapping: the raw stored value is carried as-is and
  // decryption is deferred to the consumers that genuinely need the
  // plaintext (resolveAgentSecret — registry JWT minting, the admin
  // surfaces' tri-state). Most rows are never decrypted at all: catalog
  // installs resolve their auth from the live template, and read paths
  // only need to know WHETHER a secret exists.
  const requirements = parseRequirements(row.requirements);
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? "",
    endpoint: row.endpoint,
    orgId: row.org_id,
    authMode: (row.auth_mode ?? "none") as AgentAuthMode,
    ...(row.jwt_secret ? { jwtSecretStored: row.jwt_secret } : {}),
    jwtScopes: row.jwt_scopes
      ? row.jwt_scopes.split(",").map((s) => s.trim()).filter(Boolean)
      : undefined,
    // Catalog provenance: which agent template this row was installed
    // from (null for manually-added agents) + the template's updated_at
    // snapshot at install/last-sync time (kept fresh by re-syncs — it is
    // the config fallback that tombstone history replay relies on).
    // Plain columns, no FK — deleting a template leaves installed copies
    // working.
    ...(row.source_template_id
      ? { sourceTemplateId: row.source_template_id }
      : {}),
    ...(row.knowledge_locked ? { knowledgeLocked: true } : {}),
    ...(row.installed_template_updated_at
      ? {
          installedTemplateUpdatedAt: row.installed_template_updated_at instanceof Date
            ? row.installed_template_updated_at.toISOString()
            : new Date(row.installed_template_updated_at).toISOString(),
        }
      : {}),
    // The #446 version stamps (migration 0021): the row's own component
    // version (the source-side detection stamp) and, on installed rows,
    // the recorded copy of the source's version. component_version is
    // NULL-able — NULL = never published under the version regime, which
    // the comparison rules null-guard. installed_source_version is NOT
    // NULL DEFAULT 0 — 0 is the neutral floor ("nothing recorded"), the
    // comparable no-stamp state; an old-pod INSERT that omits the column
    // floors too (the rolling-deploy case), never a dead-end NULL.
    ...(row.component_version !== null
      ? { componentVersion: row.component_version }
      : {}),
    ...(row.installed_source_version !== null
      ? { installedSourceVersion: row.installed_source_version }
      : {}),
    // Tombstone (migration 0011): the template was deleted. The agent
    // stays listed for history browsing but can never run again (route
    // 410s runs). Presence of the timestamp IS the flag.
    ...(row.template_deleted_at
      ? {
          templateRemovedAt: row.template_deleted_at instanceof Date
            ? row.template_deleted_at.toISOString()
            : new Date(row.template_deleted_at).toISOString(),
        }
      : {}),
    // Builder provenance (migration 0013). `origin` defaults to "manual"
    // for pre-0013 rows; "template" is a legacy label with "manual"
    // semantics.
    origin: ((row.origin ?? "manual") as AgentOrigin),
    ...(row.author_user_id ? { authorUserId: row.author_user_id } : {}),
    ...(row.remote_agent_id ? { remoteAgentId: row.remote_agent_id } : {}),
    ...(row.data_source_ids?.length ? { dataSourceIds: row.data_source_ids } : {}),
    ...(
      requirements ? { requirements } : {}
    ),
    // The row's own change marker (NOT NULL DEFAULT now() — every write
    // bumps it). For builder rows this is the config's version moment:
    // the last builder PATCH is the last write to the AgentOS config the
    // snapshot describes, so the config-sync route stamps installed
    // copies with the SOURCE's `updatedAt` and the read-path detection
    // compares the two (#434).
    ...(row.updated_at
      ? {
          updatedAt: row.updated_at instanceof Date
            ? row.updated_at.toISOString()
            : new Date(row.updated_at).toISOString(),
        }
      : {}),
  };
}

/**
 * The result of an on-demand secret resolution: the honest tri-state
 * plus the plaintext when (and only when) the status is "set".
 */
export interface ResolvedAgentSecret {
  status: AgentSecretStatus;
  /** Decrypted plaintext — present only when status is "set". */
  secret?: string;
}

// Agent rows whose decryption has already failed and been logged this
// process, keyed `${orgId}/${id}` (the composite row identity — the same
// id can exist in different orgs). Bounds the log noise to ONE line per
// broken agent per process instead of one per list load, and lets
// repeated resolutions skip the futile decrypt attempt's log path.
const undecryptableLogged = new Set<string>();

/**
 * Resolve an agent's JWT secret on demand — the single decryption point
 * for stored agent secrets.
 *
 * Row mapping is presence-only (`jwtSecretStored`), so the plaintext is
 * produced here, only for callers that genuinely consume it (registry
 * JWT minting for self-managed agents, the admin surfaces' tri-state).
 * An already-resolved plaintext (`jwtSecret`, e.g. the registry's
 * template/builder overrides) wins over the stored copy — a live
 * template's healthy secret must not be shadowed by a stale row copy.
 *
 * On decryption failure the status is "undecryptable" — never silently
 * degraded to secret-less — and the failure is logged once per process
 * per agent, not once per list load.
 *
 * Note: a successful resolution is memoized onto the entry
 * (`entry.jwtSecret`) so repeated resolutions of the same entry object
 * decrypt at most once. Entries are per-request objects, so the memo
 * never goes stale.
 */
export function resolveAgentSecret(entry: AgentEntry): ResolvedAgentSecret {
  if (entry.jwtSecret) return { status: "set", secret: entry.jwtSecret };
  const stored = entry.jwtSecretStored;
  if (!stored) return { status: "none" };
  // Legacy plaintext rows (written before DB_ENCRYPTION_KEY was
  // configured) pass through unchanged — nothing to decrypt.
  if (!isEncrypted(stored)) return { status: "set", secret: stored };
  try {
    const secret = decryptSecret(stored);
    entry.jwtSecret = secret;
    return { status: "set", secret };
  } catch (err) {
    const key = `${entry.orgId}/${entry.id}`;
    if (!undecryptableLogged.has(key)) {
      undecryptableLogged.add(key);
      logError(
        "[agent-store] agent jwt_secret cannot be decrypted — the stored credential is unusable until it is re-saved (runs of self-managed JWT agents fail fast; catalog installs are unaffected while their template resolves)",
        err,
        {
          agentId: entry.id,
          orgId: entry.orgId,
        },
      );
    }
    return { status: "undecryptable" };
  }
}

/**
 * Strip raw secrets (`jwtSecret` / `jwtSecretStored`) from an AgentEntry
 * and replace them with the honest tri-state. Use this for any response
 * that leaves the server (REST GET endpoints, admin UI fetches). The raw
 * secrets are only ever read server-side (`lib/agents/registry.ts`,
 * `updateAgent`'s blank-preserve).
 */
export function toPublicAgent(entry: AgentEntry): PublicAgent {
  // Managed agents (catalog installs) are references to their template,
  // not org-owned config: the endpoint is the curator's infrastructure,
  // so it never leaves the server. Tombstones keep their name/history
  // but are equally endpoint-less. Builder agents get the same treatment:
  // their endpoint is the platform-os's internal address (built from
  // AGENTOS_BASE_URL + the remote component id) — platform infrastructure
  // the client never needs.
  const isManaged = entry.sourceTemplateId !== undefined;
  const isBuilder = entry.origin === "builder";
  // Resolving here IS the admin surfaces' genuine consumption: the
  // tri-state (set vs undecryptable) is the product feature. Healthy
  // rows decrypt in microseconds; broken rows log once per process and
  // resolve memoize (see resolveAgentSecret).
  const { status } = resolveAgentSecret(entry);
  return {
    id: entry.id,
    name: entry.name,
    description: entry.description,
    ...((isManaged || isBuilder) ? {} : { endpoint: entry.endpoint }),
    orgId: entry.orgId,
    authMode: entry.authMode,
    hasJwtSecret: status !== "none",
    jwtSecretStatus: status,
    ...(entry.jwtScopes !== undefined ? { jwtScopes: entry.jwtScopes } : {}),
    ...(entry.sourceTemplateId !== undefined
      ? { sourceTemplateId: entry.sourceTemplateId }
      : {}),
    ...(entry.knowledgeLocked ? { knowledgeLocked: true } : {}),
    ...(entry.installedTemplateUpdatedAt !== undefined
      ? { installedTemplateUpdatedAt: entry.installedTemplateUpdatedAt }
      : {}),
    ...(entry.templateRemovedAt !== undefined
      ? { templateRemovedAt: entry.templateRemovedAt }
      : {}),
    ...(entry.origin !== undefined ? { origin: entry.origin } : {}),
    ...(entry.authorUserId !== undefined
      ? { authorUserId: entry.authorUserId }
      : {}),
    ...(entry.dataSourceIds?.length ? { dataSourceIds: entry.dataSourceIds } : {}),
    ...(entry.requirements !== undefined
      ? { requirements: entry.requirements }
      : {}),
  };
}

export function toPublicAgents(entries: AgentEntry[]): PublicAgent[] {
  return entries.map(toPublicAgent);
}

/**
 * Generate a random 12-char lowercase hex agent id.
 *
 * 48 bits of entropy — birthday-collision threshold is ~16M rows per
 * org, far beyond any realistic deploy. Combined with the composite
 * PK `(id, org_id)` (migration 0003), collisions on INSERT are
 * effectively impossible; the 23505 catch in the route handler is a
 * loud-error safety net, not a retry path.
 *
 * Uses crypto.randomUUID() (zero new deps). Hex chars are URL-safe.
 */
export function generateAgentId(): string {
  return randomUUID().replace(/-/g, "").slice(0, 12);
}

/**
 * List agents scoped to an org. Platform admins (role === "admin") bypass
 * the org filter to see/manage all agents across orgs.
 *
 * NOTE: `bypassOrgScope` is currently test-only (cleanup loops). It is
 * scaffolding for a future platform-admin "manage agents across orgs"
 * feature in the org-switcher track. No production caller passes it.
 * Kept here so the composite PK `(id, org_id)` migration doesn't churn
 * test plumbing — `DELETE WHERE id = $1` still works (deletes across
 * orgs, which is what cleanup wants).
 */
export async function listAgents(
  orgId: string,
  opts?: { bypassOrgScope?: boolean },
): Promise<AgentEntry[]> {
  if (opts?.bypassOrgScope) {
    const result = await query<AgentRow>(
      `SELECT ${AGENT_SELECT_COLUMNS}
       FROM agents ORDER BY created_at ASC`,
    );
    return result.rows.map(rowToEntry);
  }
  const result = await query<AgentRow>(
    `SELECT ${AGENT_SELECT_COLUMNS}
     FROM agents WHERE org_id = $1 ORDER BY created_at ASC`,
    [orgId],
  );
  return result.rows.map(rowToEntry);
}

/**
 * Get a single agent scoped to an org. Platform admins can bypass the org
 * filter to look up agents in any org.
 */
export async function getAgent(
  id: string,
  orgId: string,
  opts?: { bypassOrgScope?: boolean },
): Promise<AgentEntry | null> {
  if (opts?.bypassOrgScope) {
    // #454: the bypass resolves by id ALONE (`WHERE id = $1` +
    // `rows[0]`), so under a cross-org id collision — two rows sharing
    // the id across the `(id, org_id)` composite PK — which row comes
    // back is arbitrary. A caller passing this flag must gate in-org
    // (or otherwise disambiguate the twin) before acting on the row.
    const result = await query<AgentRow>(
      `SELECT ${AGENT_SELECT_COLUMNS}
       FROM agents WHERE id = $1`,
      [id],
    );
    return result.rows[0] ? rowToEntry(result.rows[0]) : null;
  }
  const result = await query<AgentRow>(
    `SELECT ${AGENT_SELECT_COLUMNS}
     FROM agents WHERE id = $1 AND org_id = $2`,
    [id, orgId],
  );
  return result.rows[0] ? rowToEntry(result.rows[0]) : null;
}

/**
 * Create an agent. The orgId is server-stamped from the session, never
 * from the client body (the client cannot control which org an agent
 * belongs to). The `id` is server-generated (never client-supplied).
 */
export async function createAgent(
  // The builder input type is the superset (all provenance fields
  // optional); plain admin-form inputs are assignable to it.
  input: CreateBuilderAgentInput,
  orgId: string,
): Promise<AgentEntry> {
  const id = generateAgentId();
  // Encrypt at the write boundary (no-op passthrough when
  // DB_ENCRYPTION_KEY is unset — see lib/crypto/encrypt.ts).
  const jwtSecretForDb = input.jwtSecret ? encryptSecret(input.jwtSecret) : null;
  const result = await query<AgentRow>(
    `INSERT INTO agents (id, name, description, endpoint, org_id, auth_mode, jwt_secret, jwt_scopes, origin, author_user_id, remote_agent_id, requirements, data_source_ids)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     RETURNING ${AGENT_SELECT_COLUMNS}`,
    [
      id,
      input.name,
      input.description,
      input.endpoint,
      orgId,
      input.authMode,
      jwtSecretForDb,
      input.jwtScopes?.join(",") ?? null,
      input.origin ?? "manual",
      input.authorUserId ?? null,
      input.remoteAgentId ?? null,
      input.requirements ? JSON.stringify(input.requirements) : null,
      input.dataSourceIds ?? [],
    ],
  );
  return rowToEntry(result.rows[0]);
}

/**
 * Update an agent scoped to an org. Platform admins can bypass the org
 * filter to update agents in any org. The `id` comes from the URL path
 * param (never from the patch body). Omitting jwtSecret preserves the
 * existing secret (blank-preserve) — byte-for-byte, whatever the stored
 * value is (healthy ciphertext, legacy plaintext, or an UNDECRYPTABLE
 * ciphertext): a decrypt failure is never silently upgraded to "no
 * secret", and an unrelated edit (a rename) never re-encrypts the stored
 * bytes (same shape as updateTemplate).
 */
export async function updateAgent(
  id: string,
  // The builder patch type is the superset; plain admin-form patches are
  // assignable to it.
  patch: UpdateBuilderAgentInput,
  orgId: string,
  opts?: { bypassOrgScope?: boolean },
): Promise<AgentEntry | null> {
  return withTransaction(async (tx) => {
    const locked = await tx.query<AgentRow>(
      opts?.bypassOrgScope
        ? `SELECT ${AGENT_SELECT_COLUMNS} FROM agents WHERE id = $1 FOR UPDATE`
        : `SELECT ${AGENT_SELECT_COLUMNS} FROM agents WHERE id = $1 AND org_id = $2 FOR UPDATE`,
      opts?.bypassOrgScope ? [id] : [id, orgId],
    );
    const storedRow = locked.rows[0];
    if (!storedRow) return null;
    const existing = rowToEntry(storedRow);
    // The merged row's jwtSecret comes ONLY from the patch — row mapping
    // is presence-only, so there is no resolved plaintext to merge. A
    // patch that omits the secret therefore lands on the raw-preserve
    // branch below.
    const merged = {
      id,
      name: existing.name,
      description: existing.description,
      endpoint: existing.endpoint,
      authMode: existing.authMode,
      jwtScopes: existing.jwtScopes,
      origin: existing.origin,
      authorUserId: existing.authorUserId,
      remoteAgentId: existing.remoteAgentId,
      dataSourceIds: existing.dataSourceIds,
      requirements: existing.requirements,
      ...patch,
    };
    const parsed = agentRowSchema.parse(merged);
    // When the patch supplies a secret, encrypt it (fresh IV). When it
    // doesn't, DON'T write NULL: nulling a stored secret an admin didn't
    // touch would silently destroy it on an unrelated edit — including
    // an undecryptable ciphertext, unrecoverable even after the
    // encryption key is restored. The raw stored value is preserved
    // byte-for-byte, read from the same locked row (a second, unlocked
    // round-trip could pair one writer's fields with a concurrent
    // writer's secret bytes).
    const jwtSecretForDb = parsed.jwtSecret
      ? encryptSecret(parsed.jwtSecret)
      : (storedRow.jwt_secret ?? null);
    if (opts?.bypassOrgScope) {
      const result = await tx.query<AgentRow>(
        `UPDATE agents
         SET name = $1, description = $2, endpoint = $3,
             auth_mode = $4, jwt_secret = $5, jwt_scopes = $6,
             origin = $7, author_user_id = $8, remote_agent_id = $9, requirements = $10,
             data_source_ids = $11, updated_at = now()
         WHERE id = $12
         RETURNING ${AGENT_SELECT_COLUMNS}`,
        [
          parsed.name,
          parsed.description,
          parsed.endpoint,
          parsed.authMode,
          jwtSecretForDb,
          parsed.jwtScopes?.join(",") ?? null,
          parsed.origin ?? "manual",
          parsed.authorUserId ?? null,
          parsed.remoteAgentId ?? null,
          parsed.requirements ? JSON.stringify(parsed.requirements) : null,
          parsed.dataSourceIds ?? [],
          id,
        ],
      );
      return result.rows[0] ? rowToEntry(result.rows[0]) : null;
    }
    const result = await tx.query<AgentRow>(
      `UPDATE agents
       SET name = $1, description = $2, endpoint = $3,
           auth_mode = $4, jwt_secret = $5, jwt_scopes = $6,
           origin = $7, author_user_id = $8, remote_agent_id = $9, requirements = $10,
           data_source_ids = $11, updated_at = now()
       WHERE id = $12 AND org_id = $13
       RETURNING ${AGENT_SELECT_COLUMNS}`,
      [
        parsed.name,
        parsed.description,
        parsed.endpoint,
        parsed.authMode,
        jwtSecretForDb,
        parsed.jwtScopes?.join(",") ?? null,
        parsed.origin ?? "manual",
        parsed.authorUserId ?? null,
        parsed.remoteAgentId ?? null,
        parsed.requirements ? JSON.stringify(parsed.requirements) : null,
        parsed.dataSourceIds ?? [],
        id,
        orgId,
      ],
    );
    return result.rows[0] ? rowToEntry(result.rows[0]) : null;
  });
}

/**
 * Stamp an agent row's OWN AgentOS component version (migration 0021) —
 * the #446 detection's source-side marker. The ONE writer of
 * `component_version`, called only by the paths that actually publish a
 * config version to the row's component (builder create, the builder
 * PATCH's config publish, knowledge attach/detach, the sync's publish):
 * a version was published, so the stamp moves to the platform's new
 * current version. Deliberately NOT part of `updateAgent` — a meta-only
 * PATCH (rename/re-description) publishes no version and must move
 * nothing (that is the entire #446 fix) — and it never touches
 * `updated_at`.
 *
 * Returns false when the row vanished mid-flight (its org deleted the
 * agent between the publish and this write) — callers log-and-continue;
 * a missed stamp only delays the next badge until the following publish.
 */
export async function stampAgentComponentVersion(
  id: string,
  orgId: string,
  version: number,
): Promise<boolean> {
  const result = await query(
    `UPDATE agents SET component_version = $1
     WHERE id = $2 AND org_id = $3`,
    [version, id, orgId],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Delete an agent scoped to an org. Platform admins can bypass the org
 * filter to delete agents in any org.
 */
export async function deleteAgent(
  id: string,
  orgId: string,
  opts?: { bypassOrgScope?: boolean },
): Promise<boolean> {
  if (opts?.bypassOrgScope) {
    const result = await query(`DELETE FROM agents WHERE id = $1`, [id]);
    return (result.rowCount ?? 0) > 0;
  }
  const result = await query(
    `DELETE FROM agents WHERE id = $1 AND org_id = $2`,
    [id, orgId],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Count the org's LIVE agents — manually-added agents plus active
 * catalog installs. Tombstones (deleted templates, kept for history
 * browsing) are dead weight and must not consume the plan's agent cap.
 */
export async function countAgents(orgId: string): Promise<number> {
  const result = await query<{ count: number }>(
    `SELECT count(*)::int AS count
     FROM agents
     WHERE org_id = $1 AND template_deleted_at IS NULL`,
    [orgId],
  );
  return result.rows[0]?.count ?? 0;
}
