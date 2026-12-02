// Agent catalog ("agent templates") — types only, safe to import from
// client components (no runtime config, no DB imports). The store lives
// in lib/catalog/template-store.ts.
//
// A template is a curator-published creation template for an agent.
// Installing copies its config into an org-scoped row of the `agents`
// table — the installed copy is the org's property (deleting the
// template never deletes installed copies). The runtime needs no changes:
// installed agents are ordinary agents to `getAgents()`.

export type TemplateAuthMode = "none" | "jwt";

/**
 * Which publication model a template row belongs to:
 * - "platform" — curator-published managed-plugin templates (the original
 *   model; installed agents are entitlements/live references and template
 *   edits propagate to every installed org).
 * - "builder"  — a builder agent published to the catalog by its author
 *   (migration 0019). The listing live-tracks the author's agent; installed
 *   agents are OWNED COPIES — full builder agents the installer owns and
 *   edits, BYOK, isolated, never re-synced (see docs/catalog.md).
 */
export type TemplateOrigin = "platform" | "builder";

/** Minimum plan required to install/run a gated template. */
export type RequiredPlan = "pro" | "team";

/**
 * Internal template shape (server-side only — carries the decrypted
 * `jwtSecret`). Never leave the server in this form.
 */
export interface AgentTemplate {
  id: string;
  /** URL-safe identifier for shareable anchors (/catalog#slug). */
  slug: string;
  name: string;
  tagline: string;
  description: string;
  category?: string;
  /** Emoji (or short glyph) shown on catalog cards. */
  icon?: string;
  /**
   * The backend URL the runtime resolves live for platform installs.
   * Builder-origin listings carry NO endpoint — the installed copy is a
   * full builder agent whose runtime config resolves from platform env —
   * so the NOT NULL column holds an empty-string placeholder there.
   */
  endpoint: string;
  authMode: TemplateAuthMode;
  /**
   * Shared HS256 signing secret (write-only — never returned by GET
   * responses). Encrypted at rest, same machinery as agents.
   */
  jwtSecret?: string;
  jwtScopes?: string[];
  /** Plan gate — undefined = installable on all plans. */
  requiredPlan?: RequiredPlan;
  /**
   * Rolling-24h per-user run cap for free-plan orgs (SaaS enforcement).
   * undefined = unlimited. Meaningless when requiredPlan is set (free
   * users can't run a gated agent at all).
   */
  freeDailyQuota?: number;
  /**
   * Rolling-24h per-user run cap for Pro AND Team orgs (SaaS enforcement;
   * one shared value — Team members get Pro's allowance). undefined =
   * no cap for paid tiers. Allowed alongside requiredPlan (a gated
   * template can cap its paid usage); on an ungated template it requires
   * freeDailyQuota — without a free cap, paid users would be strictly
   * worse off than free users (uncapped).
   */
  paidDailyQuota?: number;
  sortOrder: number;
  isActive: boolean;
  /** Publication model (migration 0019) — "platform" for all pre-0019 rows. */
  origin: TemplateOrigin;
  /**
   * Builder-origin listings only: the tackui agents row this listing
   * live-tracks (the publish source). The listing never copies config —
   * the install flow snapshots from the live source at install time.
   */
  sourceAgentId?: string;
  /** Builder-origin listings only: the member who published (attribution). */
  authorUserId?: string;
  /**
   * Builder-origin listings only: the org the author published from — the
   * org whose name is on the listing (governance branch of unpublish).
   */
  authorOrgId?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Template shape returned by read endpoints (GET /api/catalog). Secrets
 * are stripped and replaced with a boolean. Write endpoints (POST/PATCH)
 * still accept the raw secret.
 */
export interface PublicAgentTemplate {
  id: string;
  slug: string;
  name: string;
  tagline: string;
  description: string;
  category?: string;
  icon?: string;
  endpoint: string;
  authMode: TemplateAuthMode;
  hasJwtSecret: boolean;
  jwtScopes?: string[];
  requiredPlan?: RequiredPlan;
  freeDailyQuota?: number;
  paidDailyQuota?: number;
  sortOrder: number;
  isActive: boolean;
  /** Publication model (migration 0019). */
  origin: TemplateOrigin;
  createdAt: string;
  updatedAt: string;
}
