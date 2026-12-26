// Agent catalog ("agent templates") — types + pure card helpers, safe to
// import from client components (no runtime config, no DB imports). The
// store lives in lib/catalog/template-store.ts.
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
  /** Builder listings only. The author explicitly approved this base for this listing. */
  sharedKnowledgeBaseId?: string;
  /** Default knowledge policy for future installs of this builder listing. */
  knowledgeLocked?: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * Builder-origin listing as the catalog's BROWSE surfaces deliver it
 * (#414): the publish-route responses (`toPublicBuilderListing`) keep
 * attribution server-side — a listing response names the listing, not its
 * owner — but a catalog card shows "by <author> · <org>", and the
 * attribution columns are ids, so the browse shapes carry server-derived
 * DISPLAY NAMES instead. Null when the id has no resolvable record (a
 * legacy/deleted member); the card renders its null-safe fallback. The
 * ids themselves never leave the server.
 */
export interface PublicBuilderCatalogListing {
  id: string;
  /** URL-safe identifier for shareable anchors (/catalog#slug). */
  slug: string;
  name: string;
  tagline: string;
  description: string;
  icon?: string;
  origin: "builder";
  requiresMcp?: boolean;
  setupRequirements?: string[];
  /** Display name of the member who published (server-derived). */
  authorName: string | null;
  /** Display name of the org the listing was published from. */
  authorOrgName: string | null;
  /**
   * Moderation bit (#415) — server-derived per request from
   * `canUnpublish(viewer, listing)` VERBATIM (one predicate, two
   * consumers: the unpublish route's gate and this bit — no drift):
   * true for the author, the platform admin, or an admin/owner of the
   * listing's author org. Present only when a viewer is in scope AND
   * holds an authority — the in-app card renders its takedown control
   * from it. The public marketing surface (no viewer) never carries it.
   */
  canTakedown?: boolean;
  /**
   * The AGENT id the takedown route is addressed by
   * (`DELETE /api/agents/builder/[id]/publish`) — present ONLY alongside
   * `canTakedown`: takedown authorities are trusted with it (the same
   * trust the reports queue rides), and it is stripped from every shape
   * a non-authority sees, including the public page.
   */
  sourceAgentId?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * The "by <author> · <org>" attribution line for catalog cards, null-safe:
 * an unresolvable display name falls back to the honest collective ("a
 * workspace member") rather than a raw id or an empty "by ". Pure string
 * helper, shared by the in-app grid and the public page (#414).
 */
export function attributionLine(
  authorName: string | null,
  authorOrgName: string | null,
): string {
  const author = authorName ?? "a workspace member";
  return authorOrgName ? `by ${author} · ${authorOrgName}` : `by ${author}`;
}

/**
 * The browse-surface shape of a platform template: the public template
 * with `origin` narrowed to its only possible value here — the browse
 * list is built from listTemplates, which is platform-only by default
 * (the #416 fence, pinned by its own store test), so a surface platform
 * entry is always platform-origin. This is what makes CatalogSurfaceEntry
 * a proper discriminated union: `entry.origin === "builder"` narrows.
 */
export type PublicPlatformSurface = Omit<PublicAgentTemplate, "origin"> & {
  origin: "platform";
};

/**
 * One entry of the catalog's browse surfaces (GET /api/catalog's default
 * list, the public /catalog page): active platform templates + active
 * builder listings, discriminated by `origin`. Platform cards render the
 * managed-plugin framing; builder cards render the owned-copy framing
 * plus attribution.
 */
export type CatalogSurfaceEntry = PublicPlatformSurface | PublicBuilderCatalogListing;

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
