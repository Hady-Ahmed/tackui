# Agent Catalog

A curated catalog of **agent templates** that workspaces can install.
Share a `/catalog#slug` link to take visitors to a specific agent. When a
visitor selects **Get started**, signup and email verification preserve
the listing. After sign-in, the in-app catalog opens at that agent's card
with its install action and setup requirements.

If the catalog or the installed-agent list cannot load, the catalog offers a
retry. An uncertain Admin catalog save asks operators to reload and check the
saved settings before retrying.

In the Chat sidebar, open **Add agent** → **Browse catalog** to browse
templates for the current workspace.

Builder listings carry their selected [Apps](apps.md) into installed copies. Each runner connects the required personal accounts in Chat.

## Two publication models (migration 0019 — `agent_templates.origin`)

The catalog carries two kinds of listing, and the difference is what an
install MEANS:

- **`platform`** — curator-published **managed-plugin** templates: the
  installed copy is an entitlement/live reference, resolved from the
  template on every request, so template edits propagate to every
  installed org. Published and managed by platform admins
  (`role === "admin"`) via the Catalog section on `/admin` or the
  `/api/catalog` REST API. Everything in "Install semantics" and
  "Monetization gates" below is platform-model machinery.
- **`builder`** — a builder agent published to the catalog by its
  AUTHOR (publish core, #416; the author-side contract lives in
  [agent-builder.md](./agent-builder.md) → "Publishing to the
  catalog"). The listing **live-tracks the author's agent** and never
  copies its config — installs are owned copies (snapshot at install;
  the installer-initiated sync is their only update channel — see
  "Builder-origin installs" below). Rationale:
  builder runs are 100% BYOK (a live reference would execute the
  author's config with other orgs' credentials), the installer owns
  the runtime's data — keys, threads, an isolated component, and
  their corpus copy wherever knowledge resolves — never the recipe
  (installed copies are sealed: config locked, instructions neither
  readable nor editable by the installer), and the author deleting
  their agent must not break installs.

The catalog **list** surfaces (`GET /api/catalog`, the admin `?all=1`
list) are platform-only — `listTemplates()` filters `origin =
'platform'` by default — so a published builder listing cannot look
installable through the managed-plugin path. By-id access
(`getTemplate`, `getTemplateBySlug`) is origin-agnostic. The install
route **branches on the listing's origin**: platform rows install as
managed references ("Install semantics" below), builder rows as owned
copies ("Builder-origin installs" below). The admin PATCH/DELETE keep
refusing builder rows with code `BUILDER_MANAGED` — builder listings
are managed by their author through the publish routes, so the
platform lifecycle below governs only platform rows.

## Model (platform templates — managed-plugin)

- `agent_templates` — global rows (NOT org-scoped) for platform
  listings, managed by platform admins (`role === "admin"` via the
  Catalog section on `/admin` or the `/api/catalog` REST API). Fields:
  `slug` (unique, shareable),
  `name`, `tagline` + `description` (both required — zod-enforced on
  create and PATCH, trimmed; blank catalog cards can't be published;
  the tagline is additionally single-line — `[\r\n]` rejected — since
  its job is a one-line summary, while descriptions are multi-line and
  render literal line breaks),
  `category`, `icon` (emoji),
  `endpoint`, `auth_mode`/`jwt_secret`/`jwt_scopes` (same machinery +
  encryption as agents — see [agent-registry.md](./agent-registry.md)), `required_plan`
  (nullable — `pro`/`team`), `free_daily_quota` + `paid_daily_quota`
  (nullable ints — per-tier rolling-24h run caps, see Monetization
  gates), `sort_order`, `is_active`.
- **Builder-origin columns (0019):** `origin` (`'platform'` DEFAULT —
  pre-0019 rows read as the platform listings they always were),
  `source_agent_id` (the tackui agents row the listing live-tracks; a
  partial UNIQUE index makes one-listing-per-agent a DB invariant and
  doubles as the by-source lookup for publish/unpublish/auto-unpublish),
  `author_user_id` + `author_org_id` (server-stamped at publish — the
  attribution that drives the author and governance branches of the
  unpublish predicate). Builder rows reuse the card-copy columns as
  author-authored listing metadata and carry platform-concept
  placeholders: `endpoint ''`, `auth_mode 'none'`, quotas/`required_plan`
  NULL (builder listings are free in v1 — BYOK means no platform cost).
- **Concurrent template edits serialize.** `updateTemplate` runs its
  read-merge-write in one transaction holding the row's
  `SELECT … FOR UPDATE` lock (same pattern as the credentials PUT): two
  admins editing the same template merge over each other's committed
  state instead of last-write-wins silently dropping an edit (a rename
  racing a secret re-save could write back the stale secret bytes and
  destroy the just-saved secret). A per-key in-process semaphore
  (`withKeyedLock` in `lib/db/keyed-lock.ts`, keyed by template id) is
  acquired BEFORE the transaction opens: writers blocked on the row
  queue in-process holding no pool connection, so a pile-up on one
  template can't exhaust `PG_POOL_MAX` — writers to different templates
  never block each other. The wait is bounded (#153): a waiter gives up
  after 30s (default) or when the same-key queue reaches 32 waiters,
  rejecting with `KeyedLockUnavailableError`, which the PATCH route maps
  to a 503 "please try again" instead of the generic 500 — a wedged
  holder can stall editors briefly, but never parks them forever.
- Installing creates an org-scoped `agents` row via `installTemplate()`
  — but the row is an **entitlement/reference, not a config copy**.
  The runtime resolves endpoint/auth **live from the template** on every
  request (`getTemplatesByIds` batch in `lib/agents/registry.ts`), so a
  template edit (endpoint fix, secret rotation, rename) propagates to
  every installed org with no user action.
- **Display copy propagates live too:** `annotateAgentTemplateState`
  (on `GET /api/agents`) stamps the live template's
  tagline/description/icon onto managed agents
  (`templateTagline`/`templateDescription`/`templateIcon` on
  `PublicAgent`) — the sidebar shows the fresh tagline (hover title:
  tagline + description) on the next fetch. Tombstones are the one
  snapshot case — the template row is gone, so clients fall back to the
  agent row's install-time `description` (and the first-letter avatar
  placeholder, since `templateIcon` is also unstamped). Paused agents
  keep live values (the template row still exists; freezing text during
  a pause would make un-pause a visible stale→live jump). The row's
  copied config (refreshed on every install call) is only the fallback
  that keeps history replay working after a template is deleted
  (tombstones). Provenance: `agents.source_template_id` +
  `installed_template_updated_at` (last-sync snapshot).
- **Fully locked:** any `PATCH` on an agent with `sourceTemplateId`
  returns 400 `AGENT_MANAGED` — name/description/endpoint all come from
  the template. Only Remove (DELETE) is offered. `GET /api/agents`
  **strips `endpoint` for managed agents** — the curator's backend URLs
  never leave the server (the sidebar skips probing them; the `/agents`
  table shows "Managed by catalog" + a Catalog badge). Tombstoned agents
  carry `templateRemovedAt` (see Lifecycle).

## Install semantics

`POST /api/catalog/[id]/install` gated by `canManageAgents` (installing
changes the org's agent list) → `checkTemplateInstall` (plan gate) →
`checkAgentCountLimit` (**skipped on re-install** — no new row) →
`installTemplate()`. The route branches on `template.origin`: builder-origin
listings take the owned-copy flow instead — see
[Builder-origin installs](#builder-origin-installs-owned-copies-412) below
(the platform path below is unchanged).

- **First install** creates the agent row → `201 { installed: true }`.
- **Re-install** refreshes the row's config snapshot from the template
  (id preserved) → `200 { installed: false, updated: bool }`. Invisible
  to users — the catalog card just shows "✓ Added to workspace" (live propagation
  means there is no user-facing update action).
- **Install race is DB-enforced:** two concurrent installs of the same
  template both pass `findInstalledAgentId` (check-then-act), but the
  partial unique index from migration 0015 (`agents_org_template_uniq`
  on `(org_id, source_template_id) WHERE source_template_id IS NOT NULL`)
  makes the second INSERT fail with 23505 — `installTemplate()` catches
  the violation, re-reads the winner (a fresh read sees its committed
  row), and falls back to re-syncing that row, so the org always ends up
  with exactly one installed copy. In the rare case the winner's row is
  still not visible even to the re-read, the route answers 409 —
  retryable, since a retry takes the plain re-sync path — instead of a
  bare 500. Manual agents are unaffected (NULL `source_template_id`,
  NULLs distinct).
- **The installed row can vanish mid-call** (its org deletes the agent
  between the lookup that produced the id and the re-sync's final read —
  or between the fresh install's own INSERT commit and that path's final
  read — nothing holds the row). Both paths surface that as a typed
  error the route maps to 409, retryable: a retry's lookup now returns
  null (the vanished id is gone), so the retry takes the fresh-install
  path and recreates the copy. Previously the missing row surfaced as a
  bare 500.
  Known residual edge: `checkAgentCountLimit` is still check-then-act, so
  N concurrent installs of *different* templates at the cap boundary can
  briefly overshoot the plan's agent cap by N−1 rows — accepted (no data
  corruption, monetization-only, requires simultaneous admin installs).

Catalog card text clamping — tagline clamps to 2 lines and description
to 4 (`ExpandableText` in `components/expandable-text.tsx`: `line-clamp`
+ a Show more/less toggle rendered only when the text actually
overflows, measured at hydration/resize/font-load). Descriptions carry
`whitespace-pre-line` so literal line breaks typed in the admin form
render as breaks (newlines are stored verbatim; HTML just collapses
them in a plain `<p>` — single-line-enforced taglines don't need the
class). Applied on the in-app `/app/catalog` grid and the public
`/catalog` marketing page (server-rendered — the server emits the
clamped `<p>`, the client adds the toggle), so a 2000-char description
can't stretch cards into giant uneven rows. The `/admin` template form
surfaces the zod limits in-field (`maxLength` + live `n/200` and
`n/2000` counters in the hints).

The **Platform templates** editor starts a new template as an unpublished
draft and shows a live catalog card preview. **Connection** contains the
endpoint and authentication. Its check reports **Endpoint reachable** when
the host responds, with the HTTP status available in the result's tooltip.
**Advanced** contains plan access, usage limits, and sort order. Unpublishing
from the list or editor requires confirmation. This hides the listing and
pauses runs for installed copies until the template is published again.
Editing copy preserves publication state, authentication, and ordering when
those fields are omitted from the update.

## Builder-origin installs (owned copies, #412)

Installed builder agents keep the author's chat approval settings, including
the permission for an MCP server when that server is rebound during install
or sync.

Installing a builder-origin listing through the same
`POST /api/catalog/[id]/install` endpoint creates an **owned copy** in the
installer's org — never a managed reference. The copy is a real
`origin = 'builder'` agent row owned by the installer (`author_user_id` =
installer — they own the copy's threads, keys, and corpus, never the
recipe), pointing at a FRESH AgentOS component created from the source
agent's config **as it exists at install moment**. The copy is otherwise
sealed — config locked, instructions neither readable nor editable by the
installer, and never publishable as a listing of its own (#457: POST to
its publish route answers 400 `AGENT_BUILDER_MANAGED`, so an installed
recipe can't be re-shared outside its author's governance) — and the ONLY
update channel is the installer-initiated
**config sync** (`POST /api/agents/builder/[id]/sync`, #434 — full
contract in [agent-builder.md](./agent-builder.md) → "Installer-initiated
config sync"): it publishes the author's current config as the next
version on the copy's existing component and refreshes the local
snapshot, the last-sync stamp, and the recorded source version (#446 —
the component-version pair the badge compares). The install endpoint
itself is untouched by the sync feature: a call that finds an existing
install still answers "already installed" without touching the agent
row.
`installBuilderTemplate()` in
`lib/catalog/template-store.ts` is a sibling of `installTemplate()` — the
platform path is byte-identical.

The sync surfaces in the installer's UI (#435): their /agents row
carries a green "Update available" badge when the source has published
a config version newer than the one the copy recorded (a component-
version comparison, #446 — meta-only author edits badge nothing),
opening a confirm dialog that shows the structural
delta only (model old→new, tool names, an instructions-updated flag,
credential needs) — never instruction text or config content, because
the copy is sealed. The full contract, including the preview's
server-side computation and its accepted imprecision, is in
[agent-builder.md](./agent-builder.md) → "The /agents update
affordance (#435)".

- **Gates** (same order as the platform path): `canManageAgents` →
  `checkTemplateInstall` (builder listings carry no `requiredPlan`, so the
  gate passes — free in v1, BYOK) → `checkAgentCountLimit`, **skipped when
  the org already holds an install** (no new row either way). The shared
  `agentMutate` rate-limit bucket applies to both branches.
- **No re-install concept** — if the org already holds an install, the
  call answers `200 { installed: false, updated: false, kb: null }` without
  touching the agent row (stale client, double-click, API caller all get
  the honest "already installed" answer; the card shows "✓ Your copy is
  installed" and stays that way). If the installer DELETES their copy, the
  next install is a brand-new install snapshotted at the new moment.
- **Ordering & race** — all reads first (source agent row via the
  listing's `author_org_id`, live AgentOS component with `deleted_at`
  gate, current stored config, capability signal + source KB row when the
  config references a corpus), then a re-proof of the listing's live
  state in the SAME transaction as the agent-row INSERT (#499) — the
  route read the listing before the store call ran, and an author-delete
  cascade committing in that gap flips the listing and stamps every
  installed copy, so a copy inserted after the stamp would sit Paused
  forever behind a listing no one can ever re-publish. The re-proof takes
  the listing row's `SELECT ... FOR UPDATE` lock (the row the cascade's
  flip — the cascade's first statement — locks), closing the window in
  both directions: a committed flip makes the re-proof refuse with the
  same 400 "no longer available" posture as the route's own pre-insert
  check, while a cascade that has to wait on the install's lock runs its
  tombstone stamp only after the install commits — the fresh copy is
  stamped like every other install. A guarded INSERT alone would not
  suffice: a plain SELECT cannot see a concurrent uncommitted flip. Then
  KB work + component create under one compensating guard. The INSERT
  lands BEFORE any KB work, so a lost install race (the 0015
  `agents_org_template_uniq` 23505) unwinds nothing: the loser re-reads
  the winner and answers the no-op — the org ends with exactly one row
  and zero stray KB artifacts. A winner invisible to two lookups → 409
  (`TemplateInstallConflictError`); the just-created row vanishing
  mid-call → compensating deletes then 409
  (`TemplateInstallVanishedError`).
- **Compensation** — any failure after the INSERT deletes, in reverse:
  best-effort platform orphan delete (component create failure), corpus
  copy, installer KB row, agent row. A failed install leaves no
  half-copied corpus and no agent with a ref to a missing corpus.
- **The three KB states** are resolved at install time against the author's
  current attachment:
  - **copied** — the listing explicitly shares the attached base, owned
    by the listing author. The service copies the current corpus into a
    new installer-owned base under the shared base's name. An empty
    source creates an empty copy.
  - **empty** — the unlocked listing has an attachment without a valid
    sharing grant. The install creates an empty base named for the listing.
    The installed agent requires the embedding key and uses documents
    the installer adds or a workspace base they select.
  - **none** — no knowledge: a locked listing has no valid sharing grant,
    the config carries no ref, the source KB
    row is gone (the delete cascade kept the author's snapshot
    consistent), or the deployment's knowledge capability is
    disabled/unsupported (accepted degradation — attach would be refused
    anyway). Silent: no KB row, no contract, no messaging. A capability
    TRANSPORT failure is not degradation — it propagates as
    `AgentosError` → 502/503.
- **Config snapshot** — the source component's stored config carried
  through verbatim, re-stamped with the new component id and name (the
  LISTING's card copy — what the installer clicked). The knowledge ref is
  rewritten to the installer's fresh storage key (publishing the author's
  key verbatim would point the copy at the AUTHOR's corpus — a cross-org
  leak) or stripped for the none state.
- **Requirements snapshot** — the source agent's own snapshot carries
  through (it describes exactly the config just read; it is NOT
  re-derived), with the knowledge contract overridden from the install's
  own capability read (copied/empty) or stripped (none). Validated with
  `requirementsSchema` at the write boundary — a snapshot that wouldn't
  parse fails the install loudly, never writes an ungated row. The run
  gate therefore demands the same deps on the copy as on the source.
- **MCP servers** — a builder author can publish only when all attached
  MCP endpoints are approved under **Admin settings → MCP servers**.
  The publish dialog names custom or unavailable servers before the form.
  For eligible agents, the publish form names the approved servers that
  will need a personal token from each catalog user.
  Catalog installs and recipe updates use the platform-approved endpoint
  directly. They do not create a workspace server, copy the author's token,
  or ask installers to map connections. Servers configured for personal
  authentication ask each user for a bearer token. Revoking approval hides
  affected listings, prevents new installs and recipe updates, and pauses
  copies that use the approved endpoint. Approving the same endpoint again
  restores the reference. Older copies keep their original workspace
  mappings until they update and can still repair those mappings.
- **Setup checklist** — builder cards show which provider keys and services
  the listing uses. You can install before connecting them. For installed
  agents, **Finish setup** leads to chat, where missing provider keys,
  personal tokens, and account connections appear together. The checklist
  checks workspace and account state without contacting providers or
  consuming run quota. The run gate rechecks readiness on send.
- **Response** — `201 { agent, installed: true, updated: false, kb,
  kbState, template }` (`200` on the already-installed answer; `kb` is the
  created `KbEntry` or null; `kbState` ∈ `copied | empty | none`). Errors:
  400 "no longer available" when the listing is active but its source is
  gone/unusable (author's agent row deleted in the crash window before
  auto-unpublish, soft-deleted component, unreadable config, missing
  requirements snapshot), 409 for the two transient conflicts, 502/503
  via `agentosErrorResponse` for service failures.
- **Installer card (`GET /api/catalog/[id]`, builder branch)** — any
  signed-in member may read an ACTIVE builder listing (the platform
  branch stays admin-only). The response is `toPublicBuilderListing` plus
  a live `knowledge` preview resolving the three states exactly as the
  install will: `copied` (source KB name + doc count + the embedding-key
  requirement), `empty` (name + requirement — no count), or `none`
  (nothing exposed). Inactive listings answer 404 to members; a
  source-gone listing answers 400; service failures map through
  `agentosErrorResponse`. The in-app installer card fetches this preview
  lazily per card and renders the three states (see "Publish + catalog
  UI" below).
- **Provenance is read-time derived** — no migration: the KB name itself
  is the copied-from anchor; "by \<author\>" derives from the listing's
  `author_user_id` and "\<date\>" from the installed KB row's
  `created_at`. The catalog UI renders the listing-level attribution
  ("by \<author\> · \<org\>", server-derived display names — see
  "Publish + catalog UI"); the installed-copy provenance strings remain
  a UI follow-up.
- **Curator-state linkage is automatic** — `annotateAgentTemplateState`
  stamps live listing card copy + run-gate state onto any row with a
  `source_template_id`, so builder-installed copies get it too: an
  UNPUBLISHED listing makes installed copies 402 `AGENT_UNPUBLISHED`
  (#416's kill switch), re-publishing restores them, and the installed
  rows' names track the listing's card copy.

## Monetization gates (SaaS-only — short-circuit on `!SAAS_MODE`)

- **`required_plan`** (`pro`/`team`): blocks install AND runs for lower
  plans (402 `PLAN_AGENT_LOCKED`). Run-time enforcement in
  `checkCatalogRunGates` catches orgs that downgrade AFTER installing.
- **Per-tier daily quotas** (`free_daily_quota` + `paid_daily_quota`,
  both nullable ints = uncapped): rolling-24h per-user run caps on
  catalog agents (402 `AGENT_QUOTA_EXCEEDED` with `resetsAt`).
  `checkCatalogRunGates` picks the cap by the org's plan — free →
  `free_daily_quota`, pro/team → `paid_daily_quota` (one shared paid
  value; Team members get Pro's personal allowance). Counted via
  `getRunUsage` — `agent_runs ⋈ thread_metadata` filtered by
  `user_id + agent_id + created_at >= now-24h` (no counter tables; the
  event log IS the counter). Counted fresh from the log on every run —
  **no cache, no pre-consumed slots**: the runner only persists runs
  that produced events (`storeRun` in pg-runner), so attempts that never
  reached the backend (backend down, instant fetch failure — no event
  ever emitted) don't consume quota; runs that errored mid-stream do
  (they reached the backend). **User-aborted runs count too** — the
  AG-UI client turns an abort into a persisted `RUN_ERROR` event
  (code: "abort"), so stop button / agent-switch mid-stream / send-
  while-streaming each leave a counted row. Don't be surprised when a
  quota trips "early" — check `agent_runs` for the extra row first.
  Free users are capped at 1 concurrent run (plan limit + "thread
  already running" guard), so turns are sequential — no burst window.
  Manually added agents are never gated.
- **Schema invariants** (zod refinements in `template-store.ts`): a
  plan-gated template has no free tier (`freeDailyQuota` is rejected
  alongside `requiredPlan`), but a paid cap IS allowed on gated
  templates (a Pro-only agent can cap its paid usage). On an ungated
  template, `paidDailyQuota` requires `freeDailyQuota` — without a free
  cap, paid users would be strictly worse off than free users
  (uncapped), which is never intended. And `paidDailyQuota` must exceed
  `freeDailyQuota` when both are set (Pro is the higher tier).
- **Sidebar chip for gated installs** — `annotateAgentTemplateState`
  copies the live template's `requiredPlan` onto
  `PublicAgent.templateRequiredPlan` (curator state, billing-free); the
  sidebar compares it against `useBilling()`'s plan (`planSatisfies`)
  and renders a 🔒 Pro/Team chip when unsatisfied (SaaS-only — self-host
  never gates; plan is null without billing). Covers gated-after-install
  AND downgrade-after-install (same run-time gate state). Sidebar chip
  precedence: Removed > Paused > plan-locked; plan-locked rows are NOT
  muted (recoverable by upgrading — Paused/Removed are listing-side
  states the installer can't lift),
  past chats stay viewable, and the run 402 ("Upgrade to keep using it")
  remains the explainer when they try.
- **Usage-limit copy policy (three rules):**
  1. The quota numbers are never stated in product copy — they appear
     only in the 402 JSON (debugging) and the `[quota]` server log.
  2. Maximal promises are banned — copy never says "unlimited" for
     catalog usage, because a cap added later would contradict what a
     subscriber saw when they paid (a null cap is simply uncapped, never
     described as infinite).
  3. Catalog cards never mention usage limits at all — the card
     describes the agent; the limit surfaces where it's actually
     encountered: the run 402 ("You've reached your usage limit for this
     agent — you can use it again in 5h 12m." + the free-tier-only
     "Upgrade to Pro for more usage." clause; the quota 402 banner also
     carries an inline Upgrade button that opens the upgrade dialog —
     the upgrade path surfaces in the message the user is already
     reading, rather than only behind the account menu). The button only
     renders when an upgrade actually
     helps (free quota exhaustion or a plan-lock; paid plans share one
     quota cap, so pro users who exhaust it get the countdown without a
     button) and the pricing page (Free tier lists "Daily usage limits
     on catalog agents (enough to get a feel)"). Plan-gated cards DO
     state their gate ("Available on the Pro plan") — that's
     installability info, not a usage limit. The disclosure points are
     deliberate: the 402 arrives while the user is actively trying to
     use the agent, so the constraint, the reset countdown, and — on the
     free tier — the upgrade path all surface in the same message.

The chat UI surfaces 402s/410s like 429s (`AgentChat.onError` filter in
`chat-shell.tsx`); any other non-abort run failure surfaces a generic
"Agent failed to respond" banner (raw errors are never shown to users).

## Run gates (both modes — curator state, not billing)

`checkCatalogRunGates` (in `lib/plans/enforcement.ts`, called by the
copilotkit route on every run — including solo mode) applies the
curator-state gates in BOTH modes; the monetization gates above stay
SaaS-only:

1. **Tombstone** (template deleted, or a managed row whose template is
   missing) → 410 `AGENT_REMOVED` — "This agent was removed by its
   publisher. Past conversations remain viewable." The registry still
   resolves tombstoned agents (row config fallback) so connect/history
   replay works; only runs die, at the route, before any backend
   request. There is no ungated-orphan path: a run needs a live
   template or it's blocked.
2. **Deactivated template** (`is_active = false`) → 402
   `AGENT_UNPUBLISHED` — "is currently unpublished." Actor-neutral
   (#432): the same flip is reached by every unpublish authority (the
   author's own unpublish, the auto-unpublish when the author deletes
   their agent, source-org governance, platform takedown) and the run
   path cannot tell them apart — the copy names no actor, so an
   author-caused pause doesn't send the installer appealing to
   platform admins. The reversible
   kill switch: re-show restores, history stays viewable throughout.
3. Then the SaaS-only plan + quota gates (above).

## Mode matrix

| Surface | SaaS | Self-host |
| --- | --- | --- |
| In-app catalog (`/app/catalog`) + install | ✓ | ✓ |
| Template admin (Catalog section on `/admin`) | platform admin | platform admin (first user) |
| Tombstone + deactivation run gates | ✓ | ✓ |
| Plan gate + per-tier quota enforcement | ✓ | ✗ (short-circuit) |
| Builder publish/unpublish routes | ✓ | ✓ |
| Public `/catalog` marketing page | ✓ | redirects to `/app` |

## Lifecycle rules

- **Deleting a template tombstones every installed copy** — the rows
  stay (`agents.template_deleted_at`, migration 0011) so users keep
  browsing past conversations, with a "Removed" chip in the sidebar and
  an endpoint-less, non-runnable agent. The delete confirm fetches
  `GET /api/catalog/[id]` (`installCount`) and warns "N workspaces have
  installed it". Orgs clean up tombstones via the normal Remove (their
  own agent DELETE). Tombstones never count toward the plan's agent cap
  (`countAgents` excludes them). Kill switch for a bad template:
  `is_active = false` (immediate 402 on runs, reversible); deleting is
  the permanent move.
- **Live propagation cuts both ways** — a bad template edit reaches
  every org on their next run. Recovery: deactivate, fix, re-show.
  Secret rotation is painless for the same reason (no re-sync clicks).
- Catalog routes reuse the `agentMutate`/`agentRead` rate-limit
  buckets; template endpoints pass the same `assertSafeUrl` SSRF guard
  as agent create/edit (see [security.md](./security.md#ssrf-guard)).

## Builder listing lifecycle (publish core, #416)

- **Publish** — `POST /api/agents/builder/[id]/publish` (author-only;
  full contract in [agent-builder.md](./agent-builder.md)). First
  publish creates the listing (`origin = 'builder'`, slug derived from
  the name server-side and uniquified `-2`, `-3`, …). The response
  shape (`toPublicBuilderListing`) strips the platform-model fields and
  the author/org attribution. Sealed installed copies are refused
  (#457): the installer is the copy row's author, so the author gate
  alone would pass them — the `sourceTemplateId` seal answers 400
  `AGENT_BUILDER_MANAGED` (before the #439 pre-check and the body
  parse), keeping an installed recipe from being minted into a live
  listing under the installer's name. An installed copy never owns a
  listing.
- **One listing per agent, DB-enforced** — the 0019 partial unique
  index on `source_agent_id`; a losing concurrent publish surfaces 23505
  and re-reads the winner (same pattern as 0015's
  `agents_org_template_uniq`). The slug's own UNIQUE index is the
  second collision axis — the publish loop suffixes `-N` and retries.
- **Cross-org id collisions (#439)** — agent rows are keyed
  `(id, org_id)`, so the same id CAN exist in two orgs while the routes
  resolve the listing globally by `source_agent_id`. Each
  publish-route handler therefore re-proves the resolved listing's
  `author_org_id` against the in-org agent's org (`isListingForOrg` in
  the template store) wherever the caller's org holds an agent with
  the addressed id: a mismatch answers that handler's own no-listing
  posture (GET `{listing: null}`; POST 404; PATCH/DELETE 404) — under
  a twin-in-org collision a foreign-org listing is never readable,
  editable, published over, or unpublished. GET, POST, and PATCH
  require the in-org agent first (404 without it), so their compare
  always runs; DELETE's is conditional — an org without the addressed
  agent (the platform-admin takedown case) skips the compare and falls
  through to `canUnpublish`. The store lookup documents the
  assumption for future consumers; the two agent-delete auto-unpublish
  cascades run the same re-proof before their unpublish/stamp (#498) —
  on a mismatch the listing reads as no-listing: the flip and the #481
  tombstone stamp are skipped and only the local agent delete proceeds.
- **Unpublish (reversible kill switch)** — `DELETE
  /api/agents/builder/[id]/publish`, addressed by the AGENT id: the
  route resolves the listing by `source_agent_id` and flips
  `is_active = FALSE` — the exact machinery the run gate reads, so
  installed copies 402 `AGENT_UNPUBLISHED` until re-published while
  history stays viewable. Installed copies are NOT touched (the rows
  are never tombstoned here — only the author-DELETE cascade stamps
  them, see "Agent deleted" below — but their runs
  402 until re-publication). THREE authorities via `canUnpublish()` in
  `lib/catalog/template-store.ts`: the author (`author_user_id`,
  ownership — survives membership changes), the platform admin
  (`role === "admin"`, moderation), and an admin/owner of the listing's
  `author_org_id` (governance — the org's name is on the listing).
  No-listing and failed-authority answer identically 404 (no existence
  oracle). The predicate is exported so the takedown surface (#415)
  derives from the same code.
- **Re-publish** — POST again after an unpublish: 200, reactivates the
  SAME row and applies the submitted card copy; the slug stays as first
  published (it's the public `/catalog#slug` anchor). POSTing while
  already live is 409 naming the existing listing.
- **Edit listing copy while published (PATCH, #431)** — `PATCH
  /api/agents/builder/[id]/publish`, author-only (same gate + 403/404
  posture as POST, `agentMutate` bucket): the same card-copy body,
  applied to the existing listing row IN PLACE — the slug stays as
  first published (the public anchor), `is_active` is untouched, and
  `updated_at` bumps. Editing copy never unpublishes: live-tracking
  governs CONFIG, not copy, so a one-word tagline fix doesn't impose
  the unpublish pause on installed copies. The card name is listing
  metadata — the source agent's own row is never written (card copy vs
  config). No listing → 404 with the same no-existence-oracle wording
  as unpublish.
- **Agent deleted → the listing auto-unpublishes AND the installed
  copies tombstone (#481)** — BOTH delete paths do this (unless the
  #439 org-match proves a foreign listing — then the cascade reads as
  no-listing and only the local delete proceeds): the builder
  DELETE route and the standard `/api/agents/[id]` DELETE (an org admin
  deleting a member's builder agent from the agents page goes through
  the latter). The flip runs `is_active = FALSE` BEFORE the AgentOS +
  local deletes (the abortable step first: a failure is a retryable 500,
  never a live listing behind a dead source), and the SAME transaction
  stamps every installed copy `template_deleted_at` (#481 — the
  `deleteTemplate()` tombstone machinery, shared through
  `unpublishBuilderTemplate`'s `tombstoneInstalls` option). The stamp is
  delete-path-only: the author is gone, so nobody can ever re-publish
  and an installer copy left "Paused — it may come back" would promise a
  return that can never happen — it lands in the existing Removed state
  instead (same gray chip and copy as a platform-template delete, past
  chats stay viewable, runs 410 `AGENT_REMOVED`). The listing row stays
  (attribution preserved) and re-publishing requires a live agent, so a
  deleted source is not resurrectable through the listing. The plain
  unpublish route never passes the flag — a paused listing may still
  return, so ITS installs stay pausable-and-resumable (the reversible
  kill-switch semantics above are unchanged). The delete confirms
  (#432) warn when the listing is live — the row's styled
  confirm dialog (#484) renders `buildAgentDeleteConfirmMessage`
  verbatim, which appends "Its catalog listing will also be unpublished;
  workspaces that installed it keep their copy in a removed state —
  their agents stop (past conversations stay viewable) and nothing can
  restore them." only on the #414 publish-state read's live
  answer, never on an unknown state.
  The read answers for the AUTHOR OR THE ORG'S MANAGERS (#502 —
  `canManageAgents`, the exact set the standard `/api/agents/[id]`
  DELETE admits), so an org admin deleting a member's published builder
  agent gets the same installer blast-radius disclosure the author does
  — the deleter didn't publish the listing, which is when the warning
  matters most. A state that never landed (still loading, failed read,
  or a plain-member viewer the read still denies) keeps the plain
  confirm — silence is not a false claim.
- **Storage-caps flag (operator decision — deferred)** — installing a
  builder listing copies the source corpus into the installer's org
  (#412), so published listings make per-org vector-storage consumption
  real. No storage cap exists today; one must land BEFORE SaaS-mode
  publishing is promoted publicly (deferred alongside the install flow —
  self-host and solo mode are unaffected: publishing itself stores
  nothing, the corpus copy happens at install time).

## Publish + catalog UI (#414)

The publish flow's designed surface is the catalog itself: a published
listing is visible and installable in-app (`/app/catalog`) and on the
public `/catalog` page (SaaS mode). The author manages the listing from
the agent editor or the agents table.

- **Browse list shape** — `GET /api/catalog`'s default list is the
  CATALOG SURFACE: active platform templates (existing order) followed
  by active builder listings, discriminated by `origin`
  (`CatalogSurfaceEntry` in `lib/catalog/catalog.config.ts`; the
  platform arm is `PublicPlatformSurface`, the public template with
  `origin` narrowed to its only possible value, so the union
  discriminates). Builder entries (`PublicBuilderCatalogListing`) carry
  server-derived attribution DISPLAY NAMES (`authorName`,
  `authorOrgName`) — resolved by `resolveUserDisplayNames` /
  `resolveOrgDisplayNames` in `lib/display-names.ts` (two batched
  lookups per call, IN-lists with individual placeholders); the raw
  `author_user_id` / `author_org_id` never reach the wire. Null when
  the id has no resolvable record — cards render the null-safe
  fallback ("by a workspace member"). `listCatalogSurface()` in
  template-store is the one helper both consumers share. The `?all=1`
  admin list STAYS platform-only (the catalog-admin form is
  platform-only by contract — builder rows answer `BUILDER_MANAGED`
  there); the #416 interim list fence now lives only on the store's
  default (`listTemplates` unchanged — pinned by its own test).
- **The admin list is responsive (#633).** The Catalog section's
  templates list renders the desktop table from `lg` up and one card per
  template below it — the same `hidden lg:block` / `lg:hidden` pair as
  the `/agents` list, moved up from `md` because the six-column table
  needs the room (the admin page's content caps at `max-w-4xl`). Both
  renderings share one actions cluster (`TemplateActions`) and one
  `gateLabel` helper, so the publish toggle's every-row in-flight lock,
  the "Working…" label, the test badge and the Gate text can't drift
  between surfaces. In the table, slug, name, gate, status and actions
  are `whitespace-nowrap` — a long slug no longer forces the name, gate
  and action cluster onto extra lines — while the endpoint column
  truncates (full URL in its `title`).
- **The author's surfaces** — the editor offers **Publish to catalog** on a
  saved, author-owned builder agent and **Manage listing** after it goes
  live. The /agents table also renders the publish
  affordance on author-owned builder rows (`canEditBuilderRow`, the
  exact gate the routes enforce): "Publish…" on a never/un-published
  agent, or the "Published" chip + "Unpublish" for a live listing
  (both desktop row and mobile card). Publish STATE per row is lazy —
  one `GET /api/agents/builder/[id]/publish` per actionable row: the
  author's own rows (the publish affordance's data) and every builder
  row when the viewer manages the org (#502 — the delete confirm's
  installer blast-radius line needs the row's state at ask time; the
  same per-row laziness as the KB page's counts; the route is
  addressed by the AGENT id, so no listing-id handle reaches the UI;
  author-or-org-manager, `agentRead` bucket, answers
  `{ listing: PublicBuilderListing | null }`). A failed state read
  renders a muted retry line — never a silently hidden affordance.
- **The publish dialog** (`components/publish-dialog.tsx`) fetches the
  publish state and the attachment GET
  (`{ kb, canCurate, kbOwnerName }`) in parallel and renders: the
  publish form, the published pane, and the unpublish confirm. Publishing
  lands on the published pane. Its primary **View listing** link opens
  and focuses the exact card at `/app/catalog#slug` in both deployment modes.
  **Edit listing** and **Unpublish** are secondary actions. The form's prefill
  priority: an existing (possibly unpublished) listing's stored card
  copy — an unpublish cycle preserves the author's copy — else the
  agent's own name/description. The published pane's **Edit listing**
  opens that same form pre-filled with the stored copy and saves via
  PATCH (#431) — the card copy is author-authored listing metadata,
  editable while published; 200 closes the dialog and updates the row
  from the response, errors surface in-pane like the form's. The form
  mode is derived from the listing state: a LIVE listing's form PATCHes
  the edit, an unpublished one POSTs the re-publish. The live card preview
  shares the catalog card's name, icon, tagline, description, and byline
  layout. The byline uses the session user and active org. The confirm
  copy states the truth: the listing leaves the catalog and new
  installs stop, installed workspaces keep their copy (nothing is
  deleted) but their agents pause until republish (installed copies
  402 `AGENT_UNPUBLISHED` while unpublished), and republishing turns
  it back on. 409 "already published" lands on the published pane (the
  response names the listing). Focus is managed per the app-wide dialog
  contract (#503): the form panes open on their first field, the
  unpublish confirm on Cancel, Tab cycles within the dialog, and close
  returns focus to the control that opened it.
  Rate-limit bodies surface as-is. The form labels its title field
  **Listing name**. **Share documents** is available when the author owns
  the attached base. **Lock knowledge** is also available without an
  attachment. Both settings start off and save with Publish or Edit listing.
  If the attachment can't be read, the form shows Retry.
- **Document consent (migration 0042)** lives on
  `agent_templates.shared_knowledge_base_id`. Existing listings default
  to private and require explicit per-listing opt-in. The publish route
  verifies the reviewed base is still attached and owned by the publisher.
  Both install and sync recheck the active listing's grant and the
  source base at copy time under the listing row lock. Revocation stops
  future copies and leaves documents previously delivered in place.
  Normal configuration sync is available without a document merge.
- **Knowledge lock (migration 0043)** applies at install time. A locked
  copy with shared documents gets a read-only corpus. A locked copy
  without documents has no attached base or embedding-key requirement.
  The server prevents attachment changes, edits to a locked corpus, and
  optional document merges into locked installs. The lock on an installed
  copy survives edits to its listing. A listing currently marked locked
  also prevents document merges into earlier unlocked installs.
- **Card rendering** — both surfaces share `ExpandableText` (the
  tagline/description clamps) and the `attributionLine()` string
  helper (catalog.config — client-safe). Platform cards keep the
  managed-plugin framing (category, plan badge, "Add to workspace");
  builder cards carry the attribution byline, the owned-copy framing
  ("Install your own copy" CTA; **Installed** once installed — the
  no-op answer's `installed: false` keys the "already
  has its own copy" message, since the install endpoint never re-syncs
  and the sync (#434) is a separate, installer-initiated affordance),
  and the knowledge preview. Installed cards offer **Open in chat** for
  the workspace's own agent. If setup is still needed, the card offers
  **Finish setup** and opens the chat checklist. Personal keys and tokens
  link to **API keys & tokens**. Account sign-ins link to **Connections**.
  The run gate validates dependencies before sending. Installers
  can use **Change knowledge base** on an unlocked catalog card or Agents
  row to pick a workspace base, detach it, or open the documents.
- **The installer card's knowledge preview** — fetched lazily per
  builder card via `GET /api/catalog/[id]` (the live three-state
  resolution; a service read per card, like the KB page's counts).
  `copied` renders the KB name + doc count + "runs with your own
  \<provider\> key" (provider label via `prettySlug` — client-safe,
  no credentials-catalog fetch); `empty` renders the "empty knowledge
  base for your own documents" line + the key line; `none` renders
  NOTHING (absence of knowledge is not a caveat worth a card line —
  and never the source-gone phrase, which belongs to the 400). A
  failed read is a muted retry line (fail-closed); a 400 (source
  gone) renders no knowledge line. The PUBLIC `/catalog` page renders
  attribution + owned-copy framing but NO knowledge preview: the
  preview is live (a service read per card per render) and that page
  is a server-rendered marketing surface — the in-app card is the
  decision surface, and the install resolves the truth at install
  time anyway.

## Catalog moderation (#415)

Builder-origin listings are user-published, so the catalog needs the
minimal flag-and-kill-switch: a report affordance and takedown with
three authorities. No automod, no emails, no queue worker — the
platform-admin list of open reports IS the queue.
In Admin Catalog, select **Reports** to review this queue of
workspace-published listings.

- **Filing a report** — any authenticated member reports a builder-origin
  listing from its in-app catalog card: `POST /api/catalog/[id]/report`
  with a reason preset (`spam | inappropriate | misleading | other` — a
  zod enum) and an optional ≤500-char note (`REPORT_NOTE_MAX`; a note
  that trims to "" stores NULL, never an empty string). The row stores
  the listing id, the reporter (server-stamped from the session, never
  client-supplied), reason, note, `status 'open'`, and timestamps. No
  dedupe by design — every POST is a row; the per-user
  `catalogReport` rate limit (5/min, `CATALOG_REPORT_RATE_MAX`
  overridable) bounds pumping. The dialog
  (`components/report-listing-dialog.tsx`) pins the route's contract:
  no default preset (submit disabled until one is picked), the note
  hard-capped client-side with a live counter, 401 fires the page's
  redirect hook, 429 surfaces the body as-is (retryable), a 201 lands
  on a "Report filed" pane.
- **No-oracle targets** — a report can only originate on the card grid,
  which shows active builder listings only, so the route refuses a
  missing id, a PLATFORM-origin id, and an INACTIVE listing with
  IDENTICAL 404 bodies (`{ error: "Listing not found" }`): a caller
  probing ids learns nothing about which kind of miss they hit.
- **Scope: builder cards only** — platform templates are
  operator-curated and out of moderation scope; the Report control
  renders on builder cards only.
- **Takedown = the existing unpublish, by three authorities** — the
  card-level control and the admin queue's "Takedown listing" both call
  the SAME `DELETE /api/agents/builder/[id]/publish` endpoint the
  publish dialog's Unpublish uses. Who may act is `canUnpublish(viewer,
  listing)` VERBATIM — the #384 canCurate pattern, one predicate, two
  consumers (the route's gate and the UI bit), no drift: the author,
  the platform admin, or an admin/owner of the listing's author org.
  A takedown never deletes anything: the listing leaves the catalog and
  new installs stop, installed workspaces keep their copy (nothing is
  deleted) though their agents pause until re-publication (installed
  copies 402 `AGENT_UNPUBLISHED` while unpublished), and republishing
  turns it back on. The confirm copy (card and queue) states exactly
  that — the #414 contract of record, authority-neutral, because the
  author's own Unpublish is the same endpoint.
- **The derived `canTakedown` bit** — the takedown control renders from
  a server-derived bit, computed ONCE per request in the store
  (`listActiveBuilderListings(viewer)` / the detail route's builder
  branch): `canUnpublish(viewer, listing)` per listing, never derived
  client-side. Present ONLY when a viewer is in scope AND holds an
  authority — a non-authority gets neither the bit nor
  `sourceAgentId` (the AGENT id the takedown route is addressed by,
  trusted to authorities exactly as the admin queue is; stripped from
  every shape a non-authority sees, including the public `/catalog`
  page, which calls `listCatalogSurface()` with NO viewer and never
  carries either field). The author sees the card control too — no
  special-casing: the author's own unpublish IS a takedown of their
  listing.
- **Report bookkeeping** — `catalog_reports` (migration 0020) tracks
  `status ∈ open | dismissed | taken_down` with `resolved_at` /
  `resolved_by` stamps:
  - **Dismissed** — the admin's explicit no-action close
    (`PATCH /api/catalog/reports/[id]` with `{ status: "dismissed" }` —
    the ONLY status settable through the API; 'taken_down' is reserved
    for the automatic resolution so the closed-state semantics can't be
    forged client-side). Platform-admin gated (`role === "admin"`, the
    catalog's global-surface posture); 409 on an already-resolved row
    (the `WHERE status = 'open'` guard makes the close single-shot under
    concurrent admins), 404 missing.
  - **Taken down** — a SUCCESSFUL takedown auto-resolves the listing's
    open reports inside the unpublish transaction
    (`resolveOpenReportsForListingIn` takes the caller's client — the
    listing flip and the report resolution are ONE atomic step,
    whatever authority performed it, the author's own unpublish
    included: the listing left the catalog, which is what every open
    report about it was flagging). `resolved_by` stamps the acting
    user when the caller passes one — every route path does (the
    publish route's takedown affordances AND both agent-delete
    auto-unpublish paths stamp their session user; null is only the
    store's defensive fallback). Only OPEN reports move —
    already-dismissed rows keep their own disposition.
  - Reports never REOPEN when the listing is re-published — a fresh
    report is the re-flag mechanism.
- **The admin queue** — `GET /api/catalog/reports` (platform-admin,
  `agentRead` bucket) returns the OPEN reports oldest-first (FIFO —
  work it top-down), each with the reporter's DISPLAY NAME
  (server-resolved in batch; the raw reporter id never leaves the
  server), reason + note, the listing's name/slug for the card link,
  and the listing's source AGENT id. It renders above the templates
  table in `components/catalog-admin.tsx` as "Open reports (N)" with
  the two per-row actions; a report whose listing row is gone (bounded
  to failure windows — no FK, same convention as
  `agents.source_template_id`; the supported flows never delete a
  builder listing row) renders "Unknown listing" and Dismiss only,
  never a crash.
