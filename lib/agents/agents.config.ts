// Agents speak the AG-UI protocol via `HttpAgent` — Agno, CrewAI,
// Pydantic AI, Mastra, LangGraph (via ag-ui-langgraph), or a custom
// backend. There is no `kind` field: the speculative `langgraph` kind
// (LangGraph Platform API) was removed in migration 0008 and the whole
// `kind` field in migration 0009. When a second kind is genuinely
// demanded, re-add the column + adapter in the same migration as its
// config fields.

import type { BuilderApprovals } from "@/lib/tools/permissions";
import type { RequiredPlan } from "@/lib/catalog/catalog.config";
import type { McpServerContract } from "@/lib/connectors/mcp-contract";

export type AgentAuthMode = "none" | "jwt";

/**
 * The honest state of an agent's stored per-agent JWT secret:
 * - "none"          — no secret was ever stored; calling the backend
 *                     without the per-agent auth header is correct by design.
 * - "set"           — a secret is stored AND decryptable.
 * - "undecryptable" — a secret is stored but cannot be recovered (the
 *                     encryption key was rotated/lost, or the value was
 *                     tampered with). NOT the same as "none": runs of
 *                     self-managed JWT agents fail fast with a re-save
 *                     nudge instead of silently going headerless.
 */
export type AgentSecretStatus = "none" | "set" | "undecryptable";

/**
 * Agent provenance:
 * - "manual"   — added via the admin /agents page (default).
 * - "template" — legacy label kept for rows created before migration 0013
 *   (equivalent to "manual" for permissions; catalog installs are
 *   distinguished by sourceTemplateId, not origin).
 * - "builder"  — created through the builder (member-accessible). The
 *   runtime config resolves from platform env at run time (endpoint from
 *   AGENTOS_BASE_URL + remoteAgentId, JWT secret from AGENTOS_JWT_SECRET,
 *   scopes ["app:user"]); the row's endpoint/jwtSecret carry nothing.
 */
export const AGENT_ORIGINS = ["manual", "template", "builder"] as const;
export type AgentOrigin = (typeof AGENT_ORIGINS)[number];

/**
 * What a RUNNER needs to run a builder agent — snapshot written by the
 * builder create/update path from the definition tackui itself built.
 * The AgentOS stored config is the source of truth; this snapshot only
 * powers the pre-run run gate (model tier / tool key checks) without an
 * AgentOS round-trip.
 */
export interface AgentRequirements {
  approvals?: BuilderApprovals;
  /**
   * Model requirements snapshot — sourced from the platform models catalog
   * at create/update time. `requiresKey` mirrors the catalog's wire field:
   * false for keyless providers (e.g. ollama) where no credential is
   * demanded and the provider is deliberately excluded from the runner's
   * credentials catalog — the gate must not 402 a run that can never
   * satisfy its own requirement.
   */
  model: {
    provider: string;
    id: string;
    platformTier: boolean;
    requiresKey?: boolean;
    /**
     * The platform's declared dep key (e.g. "openai_api_key") — the run
     * gate consumes it instead of deriving from the slug. Null for keyless
     * providers; the snapshot schema rejects a KEYED model without one.
     */
    depKey: string | null;
    /**
     * The agno registry binding name (e.g. "OpenAIResponses") — sent back
     * with the component config so same-id doors bind exactly.
     */
    name: string;
  };
  /**
   * Tool requirements snapshot — sourced from the platform tools catalog
   * at create/update time. `requiresKey` is the AG-UI context dep key the
   * runner delivers; `provider` is the derived provider slug (the key the
   * runner saves under); `platformFallback` (true = the platform key
   * serves a runner without one) drives the run gate's fallback decision.
   * The run gate reads ONLY this snapshot — never a live catalog — so a
   * tool unknown to the snapshot fails closed.
   */
  tools: {
    name: string;
    label?: string;
    requiresKey?: string | null;
    provider?: string | null;
    /** Connection provider slug (e.g. "etsy") for OAuth-backed toolkits;
     *  the generic credential loop skips these and the gate resolves the
     *  whole dep set from the user's connection row. */
    connection?: string;
    /**
     * Always present after the store parses a requirements payload —
     * old snapshots default to false (fail-closed: the run gate then
     * requires a runner key). New snapshots carry the platform-derived
     * value computed at create/update time.
     */
    platformFallback: boolean;
    /**
     * The full credential contract — multi-credential toolkits (the X
     * toolkit's four) carry several; single-key tools carry exactly one.
     * Absent on snapshots written before multi-credential support: the
     * run gate then treats the single `requiresKey` dep as the contract.
     */
    credentials?: { depKey: string; label: string }[];
  }[];
  /**
   * MCP connectors (org-level, connectors table) this agent wires in,
   * carried as the connector's stable ID plus its org-facing name. The ID
   * is what the stored AgentOS config declares and what the dispatcher
   * matches the run wire's mcp_connectors keys against — snapshotting the
   * ID (not just the name) is what makes delete-and-recreate visible: a
   * recreated connector gets a NEW id while the stored config still
   * declares the old one, and the run gate must 402 instead of silently
   * delivering a token for a connector the config never declared. The
   * name is for gate copy and display only.
   */
  connectors: {
    id: string;
    name: string;
    /** Catalog copies refer to the platform directory rather than an org connection. */
    approvedMcp?: { serverId: string; sourceConnectorId: string };
    /** Local binding on copies created before the curated runtime. */
    catalogMcp?: McpServerContract;
  }[];
  /**
   * The knowledge/embedding contract — present ⇔ the agent's stored
   * config references a knowledge corpus (`{provider, model}` from the
   * platform's knowledge capability at attach time; the corpus ref in
   * the config is `{name: "kb-<component_id>"}`). Absent = no knowledge.
   * The snapshot schema must declare this field (no default) or zod
   * silently strips it on every store write AND read — the run gate's
   * embedding-key demand would become dead code while tests stay green.
   */
  knowledge?: { provider: string; model: string };
}

/**
 * One NEW tool's credential need from an incoming builder sync (#435) —
 * structural facts only: the tool's name and the credential contract
 * (dep keys + their display labels) the run gate will demand once the
 * sync lands. Everything here is already visible at run time in the
 * chat transcript (tool names, the run gate's 402 copy) — nothing that
 * reveals the sealed recipe.
 */
export interface BuilderUpdateCredentialNeed {
  /** The incoming tool's name — a name, never its config. */
  tool: string;
  /** Display label of the provider whose key the contract demands. */
  providerLabel: string;
  /** The tool's credential contract, as the run gate resolves it. */
  credentials: { depKey: string; label: string }[];
}

/**
 * The structural delta a builder-install sync would pull (#435), computed
 * SERVER-SIDE by `annotateAgentTemplateState` alongside
 * `builderUpdateAvailable` (same batched read — no round-trip) so the
 * /agents update dialog renders the change without ever fetching the
 * source config.
 *
 * THE SEAL CONSTRAINT: this payload may only carry structural facts —
 * model ids, tool NAMES, flags, and key-contract names, all of which are
 * already visible at run time in the chat transcript. It must NEVER
 * carry instruction text or any config content: the installer of a
 * sealed copy cannot read the recipe, and neither may the UI. Pinned in
 * tests (template-store + the dialog's no-instruction-content test).
 */
export interface BuilderUpdatePreview {
  /**
   * The author's instructions changed. Never read from the config (the
   * seal forbids it) — inferred: the source stamp moved and every
   * requirement-visible part of the snapshot (model, tools, connectors)
   * is identical, so the instructions are the only builder-editable
   * change left. No claim when the visible parts changed too (the
   * instructions may or may not also have changed — the delta never
   * guesses). Accepted imprecision (documented in docs/agent-builder.md):
   * a meta-only author edit (rename/re-description) or the author
   * attaching their own knowledge corpus also moves the stamp without
   * touching the requirements — the line reads "instructions updated"
   * and the sync still lands as an honest no-op ("your copy is up to
   * date").
   */
  instructionsUpdated: boolean;
  /** The model the copy runs today (installer's snapshot). */
  modelFrom?: string;
  /** The model the sync would install (author's snapshot). */
  modelTo?: string;
  /** Incoming tools by NAME (never their config). */
  toolsAdded: string[];
  /** Tools the sync would drop, by NAME. */
  toolsRemoved: string[];
  connectorsChanged?: boolean;
  /**
   * The author's knowledge contract differs from the copy's own. The
   * sync NEVER transplants knowledge (the copy keeps its own corpus ref
   * and embedder contract, byte-identical) — the dialog says so rather
   * than implying a change the sync will not apply.
   */
  knowledgeContractChanged: boolean;
  /**
   * BOTH sides carry a knowledge contract — the copy's own snapshot and
   * the author's — i.e. there are corpora the sync's optional
   * author-documents merge (#436) could pull between. The update dialog
   * shows its merge checkbox only when this is true (no corpus on
   * either side → no checkbox). A structural fact, presence only:
   * contract presence is already visible via `knowledgeContractChanged`,
   * and no corpus name or config content rides the payload. Presence in
   * the snapshots is the dialog's proxy for corpus presence — the sync
   * route re-checks the refs (run truth) and skips the merge when the
   * state drifted.
   */
  knowledgeMergeAvailable: boolean;
  /** Credential needs the NEW tools bring (see the interface above). */
  newCredentialNeeds: BuilderUpdateCredentialNeed[];
}

export interface AgentEntry {
  id: string;
  name: string;
  description: string;
  endpoint: string;
  orgId: string;
  /**
   * How the runtime authenticates to the agent's backend.
   * - "none" (default): no auth — the agent endpoint is anonymous and
   *   the runtime falls back to forwarding the user id via
   *   `forwardedProps.user_id` (Agno's anonymous-caller convention).
   * - "jwt": the runtime mints a short-lived HS256 JWT per run with
   *   `sub` = the authenticated user's id, signed with `jwtSecret`, and
   *   sends it as `Authorization: Bearer <token>`. The backend verifies
   *   the signature (shared secret) and uses `sub` to identify the user.
   *   Authorization (what the user can do) stays the backend's job —
   *   tackui only vouches for *who* the user is.
   */
  authMode: AgentAuthMode;
  /**
   * Shared HS256 signing secret for JWT auth (write-only — accepted on
   * POST/PATCH but never returned in GET responses). Must be ≥32 chars
   * (HS256 needs ≥256 bits). Set this to the same value as the agent
   * backend's JWT verification key (e.g. Agno's `JWT_VERIFICATION_KEY`).
   * Blank submit on PATCH preserves the existing value.
   *
   * NOT populated by row mapping — the store maps rows presence-only
   * (`jwtSecretStored`) and decryption happens on demand via
   * `resolveAgentSecret()`. This field holds RESOLVED plaintext runtime
   * material only: the registry's template/builder overrides, a previous
   * on-demand resolution, or a caller that already holds plaintext.
   */
  jwtSecret?: string;
  /**
   * The RAW stored secret exactly as it sits in the `jwt_secret` column
   * (AES-256-GCM ciphertext, or legacy plaintext for pre-encryption
   * rows). Populated by row mapping WITHOUT decrypting — determining
   * presence is cheap, decryption is not, and most reads never need the
   * plaintext. Server-side only (stripped from PublicAgent like
   * `jwtSecret`); decrypt via `resolveAgentSecret()`.
   */
  jwtSecretStored?: string;
  /**
   * Optional JWT `scopes` claim — a list of permission scopes included
   * in the JWT payload when the agent's backend has `authorization=True`
   * enabled (e.g. Agno's AuthMiddleware checks this claim for RBAC
   * gatekeeping). Only needed when the backend requires specific scopes;
   * omit entirely when the backend's authorization is off (the default).
   * tackui sends identity (`sub`); scopes are a backend-specific config,
   * not derived from the tackui user — set them per agent to match what
   * the backend expects.
   */
  jwtScopes?: string[];
  /**
   * Catalog provenance — the agent template this row was installed from
   * (undefined for manually-added agents). Plain provenance, no FK:
   * deleting a template leaves installed copies working.
   */
  sourceTemplateId?: string;
  /** Install-time policy for an installed builder agent's knowledge. */
  knowledgeLocked?: boolean;
  /**
   * Builder provenance (migration 0013). "builder" agents resolve their
   * runtime config from platform env at run time (see AgentOrigin docs).
   * The store defaults absent rows to "manual".
   */
  origin?: AgentOrigin;
  /**
   * The member who created a builder agent (attribution survives
   * membership changes). Undefined for manual/template rows.
   */
  authorUserId?: string;
  /**
   * The AgentOS-side component id for builder agents. Server-side only:
   * the run/edit machinery uses it; it never leaves the server (the
   * AgentOS's address is platform config).
   */
  remoteAgentId?: string;
  dataSourceIds?: string[];
  /**
   * Runner-requirements snapshot for builder agents (powers the pre-run
   * gate). Undefined for non-builder agents.
   */
  requirements?: AgentRequirements;
  /**
   * Snapshot of the template's updated_at at install/last-sync time.
   * With live propagation the template is the runtime's source of truth;
   * this snapshot is the config fallback that tombstone history replay
   * relies on. The sync badge no longer reads it (#446 moved detection to
   * the version stamps below) but the column and its stamps stay — the
   * sync route's compensating revert restores it.
   */
  installedTemplateUpdatedAt?: string;
  /**
   * The agent's OWN AgentOS component's current_version, as of the last
   * config publish this app made for it (builder create, builder PATCH
   * config publish, knowledge attach/detach, sync publish). The #446
   * detection's source-side stamp: the sync badge and the sync route's
   * up-to-date gate compare an installed row's `installedSourceVersion`
   * against the SOURCE row's value here. Stamped ONLY by the publishing
   * paths — never by `updateAgent` — so a meta-only edit (a rename or
   * re-description) moves nothing and badges nothing. Server-side only
   * (never on PublicAgent).
   */
  componentVersion?: number;
  /**
   * The SOURCE component's version recorded on an installed row at
   * install and refreshed at each sync — the other half of the #446
   * comparison (`installedSourceVersion < source.componentVersion` ⇒
   * badge + a pull is possible). Every badge proves a real config
   * version exists to pull, so a sync can never publish a
   * content-identical version. Server-side only (never on PublicAgent).
   */
  installedSourceVersion?: number;
  /**
   * Tombstone (migration 0011): the template this agent was installed
   * from was deleted. The agent stays listed (with a "Removed" chip) so
   * past conversations remain browsable, but it can never run again —
   * runs are 410'd at the route before anything reaches a backend.
   * Presence of the timestamp IS the flag; undefined for live agents.
   */
  templateRemovedAt?: string;
  /**
   * The row's own change marker (NOT NULL DEFAULT now(); every write
   * bumps it). Server-side only (never on PublicAgent). NOTE (#446): the
   * sync badge no longer compares this — it conflates config edits with
   * meta edits, so the badge reads the `componentVersion` /
   * `installedSourceVersion` stamps instead. `updated_at` remains the
   * generic row-change marker.
   */
  updatedAt?: string;
  /**
   * The template is currently deactivated (`is_active = false`) — the
   * reversible kill switch. The sidebar shows a "Paused" chip; runs 402
   * ("is currently unpublished") until re-shown. Tombstones
   * (templateRemovedAt) never carry this — Removed wins. Server-side
   * annotation on GET /api/agents (batch template lookup).
   */
  templateUnpublished?: boolean;
}
/**
 * Agent shape returned by read endpoints (GET /api/agents,
 * GET /api/agents/[id]). Secrets are stripped and replaced with booleans
 * so callers (e.g. the admin edit form) can tell whether a secret is
 * configured without ever receiving the value. Write endpoints
 * (POST/PATCH) still accept the raw secrets.
 *
 * Managed agents (catalog installs, `sourceTemplateId` set) are
 * references to their template, not org-owned config: `endpoint` is
 * stripped — the curator's backend URLs never leave the server.
 */
export interface PublicAgent {
  dataSourceIds?: string[];
  id: string;
  name: string;
  description: string;
  /** Omitted for managed (catalog-installed) agents. */
  endpoint?: string;
  orgId: string;
  authMode: AgentAuthMode;
  /**
   * Whether a secret is stored at all (presence — true also when the
   * stored value is undecryptable). The honest per-state view is
   * `jwtSecretStatus`.
   */
  hasJwtSecret: boolean;
  /**
   * The honest tri-state of the stored secret (none / set /
   * undecryptable) — "undecryptable" means a secret exists but cannot be
   * decrypted (key rotated/lost): the admin UI surfaces a re-save nudge
   * and self-managed runs fail fast instead of going headerless.
   */
  jwtSecretStatus: AgentSecretStatus;
  jwtScopes?: string[];
  sourceTemplateId?: string;
  knowledgeLocked?: boolean;
  /** Builder provenance (absent = "manual"). */
  origin?: AgentOrigin;
  /** Creator attribution for builder agents. */
  authorUserId?: string;
  /** Runner-requirements snapshot for builder agents (run-gate display). */
  requirements?: AgentRequirements;
  /**
   * The agent's current system prompt — builder agents only, read back
   * from the AgentOS component config on GET /api/agents/[id] (the
   * instructions are never stored locally). Omitted when the platform is
   * unreachable — the edit form's blank-preserve wire contract keeps the
   * stored value in that case. Not a secret (unlike jwtSecret): the owner
   * needs to see and tweak it.
   */
  instructions?: string;
  installedTemplateUpdatedAt?: string;
  templateRemovedAt?: string;
  /**
   * The template is currently deactivated (`is_active = false`) — the
   * reversible kill switch. The sidebar shows a "Paused" chip; runs 402
   * ("is currently unpublished") until re-shown. Tombstones
   * (templateRemovedAt) never carry this — Removed wins. Server-side
   * annotation on GET /api/agents (batch template lookup).
   */
  templateUnpublished?: boolean;
  /**
   * The template is plan-gated (`required_plan` set) and the viewer's
   * org plan doesn't satisfy it — the third silently-dead state (along
   * Removed/Paused). Pure curator state, billing-free: the server sends
   * the gate; the client (sidebar) compares it against useBilling()'s
   * plan and renders a 🔒 Pro/Team chip, SaaS-only. Tombstones never
   * carry it — Removed wins. Server-side annotation on GET /api/agents.
   */
  templateRequiredPlan?: RequiredPlan;
  /**
   * The live template's tagline/description, stamped by
   * annotateAgentTemplateState on GET /api/agents for managed
   * (non-tombstoned) agents. Display text propagates live the same way
   * endpoint/auth do at run time — a template edit reaches every
   * installed workspace's UI on the next fetch, with no re-install.
   * Tombstones never carry them (the template row is gone; the agent
   * row's install-time snapshot is all that's left), so clients fall
   * back to `description` there. Paused agents DO get live values —
   * the template row still exists, and freezing text during a pause
   * would make the un-pause transition a visible stale→live jump.
   */
  templateTagline?: string;
  templateDescription?: string;
  /**
   * The live template's icon (emoji), stamped by
   * annotateAgentTemplateState alongside the tagline/description copy —
   * same live-propagation rule: managed (non-tombstoned) agents get it,
   * tombstones and manual agents don't (the client falls back to the
   * first-letter placeholder). The sidebar renders it as the row's
   * avatar glyph (catalog-card treatment).
   */
  templateIcon?: string;
  /**
   * A config sync is available for this agent (#434, detection re-based
   * onto component versions by #446) — the source agent's stamped
   * `componentVersion` is newer than the row's recorded
   * `installedSourceVersion` (the install/last-sync value): a real config
   * version has been published since, and the installer's sealed copy can
   * pull it via `POST /api/agents/builder/[id]/sync`. Meta-only author
   * edits publish no version → no badge. Builder-installed rows only
   * (origin "builder" with `sourceTemplateId`); suppressed when the
   * listing is paused (the sync gate refuses paused rows — updating is
   * moot) or tombstoned. Server-side annotation on GET /api/agents +
   * GET /api/agents/[id] (batched, same one-query-per-call discipline as
   * the other annotations) so the UI badges without a new round-trip.
   */
  builderUpdateAvailable?: boolean;
  /**
   * The structural delta the sync would pull (#435) — computed alongside
   * `builderUpdateAvailable` (same batch, no round-trip) and present only
   * when that flag is. Structural facts only — never instruction text or
   * config content (the seal constraint, see BuilderUpdatePreview).
   * Carried only when both requirements snapshots are parseable; absent
   * previews leave the dialog with the headline, the trust line and the
   * confirm — the sync itself is the source of truth.
   */
  builderUpdatePreview?: BuilderUpdatePreview;
}
