# Agent Builder

> **Where the service lives:** the agent builder service's source is in
> THIS repo, under `agent-builder/` at the root (a Python/uv project,
> moved out of the old agent-warehouse monorepo — a location-only move,
> no functional change). Set up its venv with `cd agent-builder && uv
> sync --all-groups`, run its tests with `uv run pytest` (testcontainers
> Postgres: a Docker daemon is needed for the real-Postgres tests — locally
> a down daemon skips them cleanly with a note, while on CI any
> container-start failure fails the job so a skip never masks a broken
> probe), and deploy it as its own
> service (see the Dockerfile in that folder). The compose stacks run it
> as the `agent-builder` service with its own `db-builder` Postgres —
> both network-internal; the app is the only host-facing interface.

When a model provider rejects a saved runner key, Chat links to API keys &
tokens and can retry the accepted message. The model wrapper recognizes HTTP
401 from Agno model errors and Gemini’s structured `API_KEY_INVALID` reason.
AgentOS sends a fixed error code and keeps the provider response off the
run stream. Permission failures, rate limits, and platform credentials
follow their own error paths.

Phase 1 "create your own agents" — any signed-in org member can build an
agent on the agent builder service (identity/name, model picker, tool
palette, MCP connectors) without touching the admin `/agents` page. The
definition lives in the builder's shared multi-tenant store; tackui keeps
a normal agent row that resolves to it at run time. This doc covers the builder
subsystem: the two-place agent shape, the create/update flows, the run
gate, per-run dependency delivery, and the BYOK credentials + connector
stores. For the general registry mechanics see
[agent-registry.md](./agent-registry.md); run-path security in
[security.md](./security.md).

## The one rule

**The agent declares requirements; whoever runs it brings the
credentials — at run time, never stored in the definition.**

A builder agent's definition carries only *what it needs*: a model
(provider + id + platform tier + declared dep key + registry binding
name), tool names with their credential requirements, and connector
ids. Keys and tokens are never written into the definition. At run
time the runner's own BYOK keys (per-user `credentials` table) and the
org's connector config (`connectors` table) are resolved fresh and
delivered per-run as AG-UI context items. Nothing is cached agent-side,
and nothing is persisted on the AgentOS.

## Where an agent lives (two stores)

A builder agent exists in two stores at once:

1. **The AgentOS component store** — the versioned config the dispatcher
   rehydrates at run time (the "brain"). Lives in a separate service
   (the shared AgentOS). tackui is a client of
   this store over HTTP.
2. **tackui's `agents` table** — provenance + the org-facing row the
   sidebar lists. Carries `origin: "builder"`, `author_user_id`,
   `remote_agent_id` (the AgentOS-side component id), and a
   `requirements` JSONB snapshot.

**Trust boundary:** tackui = policy, AgentOS = execution. tackui decides
*who* runs *what* (auth, run gates, quota) and vouches for the runner's
identity with a JWT; the AgentOS executes and never persists
credentials — BYOK keys and connector tokens arrive per-run inside the
AG-UI `context` array and are read by the dispatcher for that run only.

## Platform configuration (`lib/config/agentos.ts`)

Boot-time consts (restart after env changes):

- `AGENTOS_ENABLED` — `!!AGENTOS_BASE_URL`. Unset ⇒ the builder is
  disabled: builder create/update routes return 503 and the UI shows a
  disabled state (see below). Stale builder agents (a self-hoster who
  removed the env) resolve to nothing rather than half-running.
- `AGENTOS_BASE_URL` — the agent builder deployment, no trailing slash.
- `AGENTOS_JWT_SECRET` — the shared HS256 secret both tackui (minting)
  and the AgentOS dispatcher (verifying) use. Required when the URL is
  set; the mismatch (`AGENTOS_MISCONFIGURED`) is surfaced as a loud boot
  warning (`logAgentosWarnings()`, called from instrumentation) instead
  of a throw, because non-builder agents are unaffected.
- `builderEndpoint(remoteAgentId)` — `{AGENTOS_BASE_URL}/agui/{id}`,
  `null` when disabled.

**No SSRF guard applies on builder routes** — the outbound URL is
platform config, not user-supplied (contrast the admin agent routes,
which run `assertSafeUrl`; see [security.md](./security.md#ssrf-guard)).

## Trust posture — nothing builder-shaped is client-trusted

The builder form sends names and ids only; everything security-relevant
is re-derived server-side at create/update time:

- **`platformTier`** is re-derived from the AgentOS models catalog
  (`GET /platform/models`). The client sends `model: {provider, id}`
  only. The flag is **dormant** for builder runs today (they are 100%
  BYOK — see the run gate), but it stays server-derived so Phase 3
  publishing (which wakes the platform-key free tier) never inherits a
  client-trusted input. A forged `platformTier: true` must never come
  from the wire.
- **Model `dep_key` and binding `name`** also come from the same catalog
  (server-side; the wire the client sends stays `model: {provider, id}`).
  A vendor may offer several API *doors* — agno's `openai` module ships
  the chat-completions class (`openai-chat`) and the Responses class
  (`openai-responses`), each under its own slug. Both doors share the
  same key because AgentOS declares the same `dep_key` for both.
  AgentOS declares separate keys for Azure OpenAI and Claude on Microsoft
  Foundry. The same model id may exist under different API doors. The stored
  component config carries `model: {id, name}` and agno's registry
  disambiguates same-id doors by the class name. Both fields are
  REQUIRED on the snapshot: a keyed model without a declared dep key is
  a stale snapshot — the schema rejects it at read time and the run gate
  refuses the run with a 402 telling the member to re-save the agent in
  the agent builder. The gate never guesses a dep key: slug math is
  exactly what breaks for door slugs, and a guess would demand a key
  nobody can save — or, worse, skip the demand entirely and let the
  platform's env-key fallback spend the platform's credential on a
  member run.
- **Tool `parameters`** (json-schema) come from the AgentOS tools
  catalog (`GET /platform/tools`); the client sends tool names only,
  validated against the live catalog at create/update time (an unknown
  name is a 400 — a stale client is user input).
- **Connector names** are validated against the org's connector store at
  create time (a typo'd name must not be storable); the run gate
  re-checks at run time. The stored config references connector **ids**
  — the platform connector registry's keys (see
  [security.md](./security.md#credentials--connectors-stores-builder-subsystem))
  — and the requirements snapshot carries **`{id, name}` pairs**: the id
  is the stable reference (ids are globally unique; names are org-scoped
  and collide across orgs) and the dispatcher matches the run wire's
  `mcp_connectors` keys against the config's id list. Snapshotting the id
  makes delete-and-recreate visible: a recreated connector gets a new id,
  the stored config still declares the old one, and the run gate 402s
  (demanding a re-save) instead of delivering a token the dispatcher will
  refuse mid-run. The run gate resolves the snapshot's ids with
  `getConnectorsByIds`; the PATCH route blocks a preserved connector whose
  id no longer resolves (409, "deleted or re-created… include connectors").
  Both routes also re-register the referenced
  connectors with the platform registry (belt-and-braces over the
  push-first sync at connector save — see
  [security.md](./security.md#credentials--connectors-stores-builder-subsystem)).

A note on concurrent first-time connector creates (accepted, document-only):
two simultaneous creates of the same-named connector in one org collapse to
a single local row — the store is an `ON CONFLICT (org_id, name)` upsert, so
the second write wins the row. Each request pushes its own registry entry
first (push-first ordering), so the losing request's registry entry can
linger under an id that nothing references. That orphan is harmless by
construction: registry entries are URL-only (tokens are per-run deliveries,
never stored there) and the dispatcher resolves attach URLs by the id the
local row carries, which is always the winner's. No code path reads a
registry id that isn't in a local row.

An unknown model (`provider:id` not in the catalog) is a
`BuilderValidationError` → 400. The picker is populated from the same
endpoint, so a mismatch means a stale client or tampering.

## Wire contract with the agent builder

JWT (HS256, proven in the phase-0 spike):

- **Service tokens** (`mintServiceToken()` in `lib/agents/builder.ts`) —
  minted per request, 600s TTL, `sub: "tackui-service"`,
  `scopes: ["app:superadmin"]`. Gates component CRUD + platform routes.
  AgentOS pins admin ownership to this fixed identity.
- **Run tokens** (minted in `lib/agents/registry.ts`) — per run,
  `sub` = the running user's id, `scopes: ["app:user"]` (the
  dispatcher's run-only scope), and — for builder agents only —
  `agent_id` = the target component's id (`remoteAgentId`). The
  dispatcher refuses (403) a claim-bearing token addressed at a
  different component, so a legitimately-minted token only works for
  the component it was minted for; tokens without the claim (legacy
  mints, service tokens) keep running — fail open on absence, fail
  closed on mismatch. Gates `POST /agui/*`.

Component CRUD (Agno stock `/components` router):

| Call | Notes |
| --- | --- |
| `POST /components` `{name, component_id, component_type: "agent", description?, config, stage: "published", set_current: true}` | create → 201 ComponentResponse; `component_id` is tackui's `remoteAgentId` |
| `POST /components/{id}/configs` `{config, stage, set_current, guard: {latest_version}}` | publish a new config version; 409 = a concurrent edit landed first (reload + retry) |
| `PATCH /components/{id}` `(name/description)` + `guard: {current_version}` | metadata update with CAS guard |
| `DELETE /components/{id}` | soft-delete |
| `GET /components/{id}` + `GET /components/{id}/configs/current` | guard source + the instructions source for partial patches |

Stored config shape (the spike-proven contract — `model` is `{"id": ...}`
ONLY; extra fields break registry rehydration; the history flags must
always be present because sessions live Agno-side):

```json
{
  "id": "<component_id>",
  "name": "...",
  "model": { "id": "<model-id>" },
  "instructions": ["<system prompt>"],
  "add_history_to_context": true,
  "num_history_runs": 10,
  "tools": [{ "name": "...", "parameters": { "json-schema": "..." } }]
}
```

`agentosRequest()` is the single HTTP entry point: fresh service token
per call, 10s timeout (the AgentOS is same-host infrastructure — a hung
call should fail the builder request, not hold it), 502 on
unreachable/401/403, 503 when the platform is disabled, and AgentOS
error statuses otherwise (`AgentosError.status` drives the route
response).

**Error copy discipline.** The HTTP client discards upstream error bodies
and builds a user-facing message from the status and the action. Admin
routes can add local recovery details, such as whether the providers
half of a catalog update was already saved. Transport and unexpected
application failures reach Sentry through the shared error reporter with
sanitized stack locations and operation labels.

The 4xx message also splits on the body kind (#285): a multipart call's
4xx is the upload path's permanent rejection — the copy ("The agent
builder couldn't accept this upload. Check the file and settings — if
they look right, this format may not be supported yet.") points at what
to check and never advises a refresh/retry, because retrying the same
upload can never succeed. JSON calls keep the generic rejected-request
copy, whose refresh advice is real for stale-catalog surfaces, and the
transient statuses (a 5xx, or a 408/429 timeout/rate-limit) keep the
try-again copy for both body kinds — there the advice is correct. In
neither branch is the service's own text quoted back: the
message is tackui's pre-written copy, selected from the status alone
(uploads carry the embedding key, so a service response must never be
echoed — not in the UI, not in logs).

## The Models and Tools admin tabs

What the agent builder offers is a **deployment decision**, made in one
place with zero code: the platform admin lists model ids under providers
(a provider is enabled exactly when it lists at least one — there is no
separate toggle) on the **Models** tab of `/admin`
(`/admin?tab=models`) and ticks toolkits on the **Tools** tab
(`/admin?tab=tools`; both render `components/platform-admin.tsx`,
gated to platform admins only — `role === "admin"`, identical to
`/admin`; org owners/admins must not set platform-wide policy, and the
catalog is global so who edits it must be too). Everything else on the
page is derived from the AgentOS's discovery
scan and rendered read-only (class names, credential contracts, function
lists), so nothing editable
can desynchronize the stack.

Both tabs are **one mounted component**: switching between Models and
Tools keeps every draft (and the unsaved-changes guard) alive, while the
page only changes which section is visible (the inactive one stays
mounted and `hidden`). The single Save bar sends the full state of each
changed catalog. When both change, AgentOS validates both before writing
them in one transaction and advancing one revision. Upgrade AgentOS
alongside the web app to use this combined write. Older AgentOS versions
use the individual catalog endpoints and can report a partial save.
After a timeout, reload the catalog to confirm what saved before retrying.
The expanded provider shows any server key needed for Test. Builder runs
use the runner's own credentials, so model configuration can be saved
even when the server key is missing.

- **TackUI proxies the AgentOS admin API** — the page uses
  `GET/PUT /api/admin/platform/catalog`, `GET /api/admin/platform/model-lookup`,
  and `POST /api/admin/platform/test-model`,
  which mint the service token server-side. The AgentOS JWT secret
  never reaches the browser.
- **Model editing is a per-provider row editor** — **Browse models** loads
  the provider’s live list on demand and lets an admin search by name or ID.
  It supports OpenAI, Anthropic, Gemini, DeepSeek, Groq, and OpenRouter using
  the agent builder's server key. OpenRouter also offers its public catalog
  without a key. OpenAI, Anthropic, and Groq respect their server-side base
  URL overrides. A listing is discovery information. Use Test to check a
  specific model ID and API variant. **Add custom ID** is available for
  every available provider, including private models and Azure deployments.
  Provider documentation links are available independently of live lookup.
  Each ID is an editable input with inline
  Test/remove, multi-line pastes split into rows, and `Clear all` empties a provider's
  rows in one click (rendered only when ids exist, no confirmation —
  nothing persists until Save). Grammar
  `model-id[:key=value …]` (bare ids inside a provider's own
  block). The UI no longer advertises the dormant `:tier` segment, but
  the parser still accepts it for Phase 3 publishing, and stored values
  round-trip exactly. The AgentOS validates entries against its own
  model classes. If it rejects an entry, the admin page asks the user to
  review the selected models and attributes before trying again.
- **A provider's enabled state is derived from its model ids** — the
  header shows a status dot + count label (● n models / ○ off; shape and
  text carry the state, not just color) instead of a checkbox. Adding
  the first id enables the provider, removing the last disables it, and
  the PUT body derives `enabled` from the rows — so the two states the
  backend guards reject (enabled with no ids; ids under a disabled
  provider) can't be constructed from this UI. The backend guards stay
  as defense-in-depth; the derivation lives in the pure helper
  `components/platform-admin-catalog.ts`.
- **Test button** — one "hi" completion straight to the provider through
  the platform's own env key. The provider panel says which server
  variable enables Test, or whether Admin testing is unavailable for the
  provider. **Passed** means the provider accepted the model request, and
  failures show the reason. Try the model in an agent to verify the full
  chat flow.
- **Full-state replace:** PUT sends every provider/toolkit row; writes
  bump the AgentOS catalog revision and the registry rebuilds on the
  next request — changes go live without a restart. Disabling an
  offering that still has enabled rows clears them; disabling a
  provider/toolkit the deployment can no longer produce (an agno
  upgrade dropped it) is accepted as the legit dead-row clear — enabling
  one is a 400. "No longer available" provider rows render non-editable
  and offer no "Add custom ID" — their ids can only be cleared (per-row
  ✕ or Clear all), which saves as `enabled: false` and clears the row.
- **Soft warnings on a successful save:** the PUT response can carry a
  `warnings` array — the platform's soft notes (skipped rows, normalized
  entries). Hard failures 400 with full detail; warnings are the
  in-between. The proxy passes them through, and the admin page renders
  them in an amber "Saved with notes" banner that stays until the admin
  dismisses it (or the next save) — a soft note the admin never saw
  would surface later as a member's agent failing to run. The save
  outcome (green notice, amber notes, or a red failure) is scrolled into
  view when it appears: the Save bar is sticky at the bottom, so a save
  from deep in the catalog must not strand the confirmation above the
  fold while the green notice's 8s clock runs (#631).
- **Toolkit availability takes effect on Save.** The **Enabled** filter
  and count use the saved catalog. A changed row shows **Will enable on
  save** or **Will disable on save**. The disable warning explains that
  agents using the toolkit will lose access to its tools after saving.
- **Toolkit search matches names and capabilities.** Cards use readable
  names and indicate when a toolkit needs an API key, other credentials,
  or a connected account. **Details** keeps the toolkit ID, function names,
  and credential fields available for troubleshooting.
- **Tool gating is deliverable-gated:** a toolkit whose credential envs
  have no delivery path (a cred-shaped env with no matching constructor
  arg) stays visible but can't be enabled.
- The underlying AgentOS surface is `GET /platform/available` (the
  discovery scan) + `GET/PUT /platform/catalog/{models,tools}` +
  `POST /platform/test/model` + the connector registry
  (`GET /platform/connectors`, `PUT|DELETE /platform/connectors/{id}`) —
  admin-scope only, documented in the service's README
  (`agent-builder/README.md`).

## The tool palette — the platform tools catalog

The tools a builder may attach are NOT hardcoded in tackui. They come
from the AgentOS `GET /platform/tools` catalog — **discovery-driven**:
the AgentOS scans its installed agno modules at boot and the platform
admin ticks checkboxes on the Tools tab (`/admin?tab=tools`; see
[The Models and Tools admin tabs](#the-models-and-tools-admin-tabs) below). tackui proxies the
enabled subset to the browser via `GET /api/tools`. Adding a tool = an
agno import on the AgentOS + one checkbox — zero tackui code, not even
env.

The scan walks the local `agent-builder/toolkits/` package before
`agno.tools`, so the platform can own a stock toolkit's function set under
the same provider slug when the vendor toolkit is stale. `toolkits/dalle.py`
does this for `DalleTools`: agno's stock class pins the retired
`dall-e-3`/`dall-e-2` models, while the local class keeps the `dalle` slug,
the `dalle_api_key` credential contract, and the single `create_image`
function but calls current OpenAI GPT Image models. Chat displays the image
with a preview and download backed by private object storage. A Mission
still receives an `agentos-asset://` URL for `save_artifact` to resolve.
The toolkit defaults to
1024×1024 JPEG output so generated art usually stays under common
listing-image upload budgets (Etsy rejects images over 1 MB) instead of
blocking a mission on oversized PNGs. The stock agno class
(and `nano_banana`, which exposes the same function set) dedupe away as
skipped duplicates.

Native Gemini image models request both text and image output. AgentOS
also reads native image output from configured OpenRouter models and
OpenAI Responses image-generation tool results. For an OpenAI Responses
Direct chat, the operator can configure the provider's image generation
tool with `request_params={"tools":[{"type":"image_generation"}]}` on a
supported model. Reserve that request override for Direct chat where it
owns the tool list. The image toolkit is available when a builder agent
needs image generation alongside other tools.

The toolkit count the discovery scan logs at boot (`discovery: N model
providers, N toolkits available on this deployment`) differs by
environment: dev advertises one more toolkit than production. The dev
dependency group's `testcontainers[postgres]` pulls in the `docker`
SDK (docker is a core dependency of testcontainers — the
`[postgres]` extra is empty — so any dev-group install gets it), so
`agno.tools.docker` imports and constructs in a dev venv; the
production image ships no dev group (`uv sync --frozen --no-dev`),
that import fails there, and the scan skips the toolkit. The mismatch
is log-cosmetic — nothing is broken, and no test pins either count,
so don't chase the number or harden a pin against the dev group.

Per tool the catalog carries `name`, `label`, `description`,
`requiresKey` (the AG-UI context dep key of the FIRST credential — null
for keyless toolkits), **`toolkit`** (the provider slug the credentials
are saved under), and **`credentials`** — the full credential contract:
`[{depKey, label}]`, one per constructor argument the toolkit takes.
Single-key toolkits (tavily) carry exactly one; multi-credential
toolkits (the X toolkit: consumer key/secret + access token/secret)
carry several. The dep keys follow the `<provider>_<field>` convention
and the credentials catalog (`lib/credentials/catalog.ts`) derives the
provider's saved-field list from them.

`platformFallback` (the AgentOS deployment carries an env key for the
tool) remains dormant. A missing tool credential returns a 402 and the
snapshot retains the catalog flag.

Tackui never re-derives any of this — the snapshot stores what the
catalog said at create/update time, and the run gate reads only the
snapshot (see the run gate section). The builder UI loads the palette
per request; when the fetch fails the form disables rather than
validating against a stale palette.

`components/builder/builder-config.ts` mirrors the wire shape client-side
(`BuilderToolOption`; the only cap is the connectors' 10). The server
re-validates with zod. There is no hardcoded tool list — `BUILDER_TOOLS`
was removed. **Tools are uncapped** (a single toolkit carries 30+ tools;
a 10-tool cap made large toolkits unusable — the user's agent, their
keys, their budget, and the palette now groups by toolkit with an info
note on the Tools header explaining the context/cost tradeoff), while
`BUILDER_CONNECTORS_MAX` keeps the tools cap's 10 for MCP servers.

### Chat tool approvals

Each selected app, toolkit, and MCP server has a bulk permission. Open **Actions**
for an app, expand a toolkit, or open **Tools** for an MCP server to set **Allow
automatically** or **Ask first** on individual items. Clear an item's checkbox
to exclude it. A bulk change applies to every included item in that group,
including items hidden by search. The bulk selector shows **Mixed permissions**
when included items differ. Existing agents without saved permissions and new
selections use automatic execution by default.

**Ask first** stops before the call runs and shows its inputs on the Chat
approval card. The user can approve or deny each pending call. AgentOS
continues an approved call with its original arguments and rechecks the current
permission. For an App it also checks that the same personal account is still
connected. A denial skips the action and shows **This action was denied.** in
the tool details. If the saved call is no longer available, the user can ask
the agent to try again.

The builder saves approval settings with the published component and the local
requirements snapshot. Protected runs use an AgentOS endpoint that requires
the saved settings to match the policy in the signed run token.

## Create flow — `POST /api/agents/builder`

Member-accessible (any signed-in org member; unlike the admin
`/api/agents` routes there is no `canManageAgents` gate). Rate-limited
via the `agentMutate` bucket. Order of checks:

1. Auth (401), `checkUserLimit` rate limit, JSON + zod validation (400).
2. **Plan enforcement (SaaS only):** `checkAgentCountLimit` — the org's
   agent cap counts builder agents like any other (free = 3). 402 with
   `PLAN_AGENT_LIMIT` on the cap.
3. **AgentOS round trips first** — models catalog + tools catalog
   fetched in parallel; failures here are 502/503 *before anything is
   written*. Then `resolveBuilderModel` (unknown model → 400) and
   connector existence (missing → 400).
4. **Two-phase create with compensation:** the local row is written
   first (provenance + the sidebar-facing record — endpoint =
   `builderEndpoint(remoteAgentId)`, `authMode: "jwt"`,
   `jwtScopes: ["app:user"]`, origin/author/remote/requirements), then
   the AgentOS component is created. When the result is uncertain, TackUI
   checks the new component ID and keeps the local row if AgentOS confirms
   a published version. Otherwise the local row is deleted. A best-effort
   platform delete covers an unconfirmed remote write, and the create error
   reaches the user through `agentosErrorResponse`.
5. Success → `201 { PublicAgent }`.

`requirements` is written at create from the definition tackui itself
built: `{ model: {provider, id, platformTier, requiresKey}, tools: [{name,
requiresKey, provider, platformFallback, credentials}], connectors:
[{id, name}] }` (`buildRequirements()`) — the tool rows carry the full
credential contract so the run gate can enforce all-or-nothing delivery
of multi-credential toolkits, and the model's `requiresKey: false` (a
keyless provider like ollama) tells the gate to demand no key at all —
the provider is excluded from the credentials catalog, so a demanded
key would be unsatisfiable. **The snapshot must survive the store's zod
round-trip** — `requirementsSchema` declares `model.requiresKey`
(optional, NOT defaulted: absent must stay absent so the gate's
"undefined = legacy = keyed" contract holds), and the store round-trip
test pins both directions. An undeclared key would be silently stripped
by zod on every write *and* read, turning the keyless fix into dead
code while every test stays green.

Generic `/api/agents/[id]` PATCH **rejects builder-origin rows**
(`AGENT_BUILDER_MANAGED`) — their runtime config lives in the AgentOS
component, so editing endpoint/authMode/jwtSecret here would write
fields the registry ignores while desyncing the local name/description
from the AgentOS component with no sync path. The builder route owns
every edit for these rows (strictly the author — no admin override). DELETE on the generic
route still works (it soft-deletes the remote component).

The run request routes through `runWithRunnerContext` whenever the gate
resolved a builder run (keyed on `reservedDepKeys`, not on whether any
items were delivered) — so even a keyless-model agent with an empty
stash gets the registry's exact-set strip of client-supplied reserved
dep keys, not just the mechanical regex layer.

The AgentOS stored config is the source of
truth; the snapshot only powers the pre-run gate so run requests need no
AgentOS round-trip.

## Update flow — `PATCH /api/agents/builder/[id]`

Author-only (`authorUserId === user.id` — no admin override; members can
READ via the org's `GET /api/agents`, only the author edits/deletes).
Non-builder agents and deleted components are not addressable here at
all (404, not 403 — no existence oracle for foreign rows).

- **Instructions send only when they differ from the stored ones.**
  Instructions live in the AgentOS component config, not the local row;
  `GET /api/agents/[id]` reads them back for builder agents and the
  edit form prefills the field. The PATCH carries `instructions` only
  when the edited value differs from the prefilled one (and a blank
  field omits it — preserve), so a zero-edit save produces an empty
  patch: the form skips the request entirely and just navigates to
  chat, and the service publishes no config version (#388). When
  instructions *aren't* in the patch, the route reads the current
  config from the AgentOS; if that config has no instructions (empty
  array — builder agents always carry a system prompt, min 1 char at
  create), PATCH returns **409** ("Cannot update the agent without its
  current instructions.") rather than silently wiping the prompt. An
  AgentOS read *failure* surfaces as 502/503 instead.
- Config changes (instructions/model/tools/connectors) re-derive the
  requirements snapshot — model tier, tool credential contracts +
  parameters (same trust posture as create); model, tools, connectors
  replace wholesale when present. If the agent's stored model has left
  the catalog, a config patch can't proceed without re-resolving it
  (400).
- **Publishing is presence-based, not value-based.** `configChanged` —
  the trigger for a config publish — is decided from which config
  fields the body *carries*: `instructions`, `model`, `tools`,
  `connectors` and `knowledgeBase`. Recipe fields republish the config, unpatched
  fields preserved from the stored config/snapshot — a row that predates
  the snapshot contract 409s instead. A knowledge-only change can apply
  directly to the current config when the snapshot exists. Carried values are
  never compared against the stored config, and the `current_version`
  CAS guard serializes concurrent edits — it does not dedupe same-value
  patches. A non-form caller (a script, a second API client) that
  re-sends the values it just read back therefore publishes a new
  version with a content-identical config — that is the contract, not a
  bug; to save without publishing, send a PATCH that carries no config
  fields (name/description-only is fine — the meta write never bumps
  the version). Content-identical means the fields it sent: derived
  parts — tool parameters, connector ids, the model binding — re-resolve
  from live catalog state on every publish. The edit form complies
  client-side: its payload builder
  elides every unchanged field (#388/#393), so form saves publish only
  genuinely-changed config.
- **Two-phase update, local row first, compensating revert** when the
  AgentOS half fails — the local projection never leads the AgentOS.
  Config publishes are guarded with the component's `current_version`
  as `latest_version`; a 409 from the AgentOS means a concurrent edit
  landed first (reload + retry). One `GET /components/{id}` before any
  writes serves as the guard source for both writes. On a failed config
  publish the revert re-derives the requirements snapshot from the
  platform's CURRENT config (`deriveRequirementsFromConfig`,
  best-effort — falls back to the pre-patch snapshot when the platform
  is unreachable): after a 409 the platform serves the concurrent
  editor's config, and restoring the pre-patch snapshot would gate the
  wrong credential. The same derivation heals a snapshot-less row with
  the platform's actual config.
- Metadata changes (name/description) PATCH the component with a
  `current_version` guard.

## Delete flow — `DELETE /api/agents/builder/[id]`

Author-only (same 403/404 rules as PATCH). The AgentOS soft-delete is
**best-effort**: when it fails, the local row is still removed (the
registry stops resolving it → no more runs) and the orphaned component
is logged for platform-side cleanup; a 404 (already deleted) is fine.
Delete before AgentOS-vs-local ordering is inverted vs. create: the
AgentOS call comes first precisely because its failure is tolerable
here. Before both deletes, the route **auto-unpublishes the agent's
catalog listing** (#416) — see "Publishing to the catalog" below: a
live-tracking listing must not stay published behind a deleted agent,
and the flip runs first because it is the abortable step (a failure is
a retryable 500 with nothing else done, never a live listing behind a
dead source). The standard `/api/agents/[id]` DELETE (org admins
deleting a member's builder agent from the agents page) auto-unpublishes
with the same ordering and failure posture.

## Publishing to the catalog (#416 — publish core)

The editor's **Publish to catalog** action uses the saved agent. Save pending
changes first. Once the listing is live, the same action becomes **Manage
listing**. Only **Save changes** stays visible while scrolling the editor.
The publish form labels the catalog title **Listing name**. See [the catalog UI](./catalog.md#publish--catalog-ui-414) for the card
preview, document sharing, and install actions.

A builder agent can be published to the catalog as a **builder-origin
listing** (`agent_templates.origin = 'builder'`, migration 0019). The
listing live-tracks the agent (no config copy — the install flow
snapshots at install; see
[catalog.md](./catalog.md#two-publication-models-migration-0019--agent_templatesorigin)
for why installs are owned copies). The store half lives in
`lib/catalog/template-store.ts` (`publishBuilderTemplate`,
`updateBuilderTemplate`, `unpublishBuilderTemplate`, `canUnpublish`).

### `POST /api/agents/builder/[id]/publish` — author-only

Gate chain: 401 → `agentMutate` rate limit → `getAgent(id, user.orgId)`
(404) → non-builder/no `remoteAgentId` 404 (not addressable here at
all — no existence oracle for foreign rows) → **`authorUserId ===
user.id` else 403** — the exact predicate PATCH/DELETE use, with **no
platform-admin and no org-admin override**: publication stays with the
creator (org admins get governance via unpublish, below). **Sealed
installed copies are refused right after the gates (#457, 400
`AGENT_BUILDER_MANAGED`)** — installs stamp the installer as the copy's
author, so the author gate alone would pass them, and a pre-seal POST
minted a live listing carrying the original author's recipe under the
installer's name, outside the author's governance (their unpublish
can't reach it, the plan gates don't ride along, the sync lineage
re-roots). The refusal precedes the #439 pre-check and the body parse —
an installed copy never owns a listing; the sync route is its only
sanctioned channel. The #439
org-match pre-check follows: the listing resolves
globally by `source_agent_id`, so one whose `author_org_id` differs
from the addressed agent's org answers the 404 — the
`alreadyPublished` 409 below names the existing listing (and a
re-publish reactivates it), and a cross-org id collision must do
neither to a foreign-org row. Then the publishable-state bar (the same
AgentOS-is-truth reads as create; failures are 409 with actionable
copy — fix it in the builder):

- `getAgentosComponent` — 404 on `deleted_at` (like PATCH); platform
  failures map through `agentosErrorResponse` (502/503).
- `resolveBuilderModel` against `fetchAgentosModels` — 409 "model is no
  longer available" when the snapshot's model left the platform catalog.
- `getAgentosCurrentConfig` instructions non-empty — 409 "no
  instructions"; a missing requirements snapshot → 409 "incomplete
  configuration".

Body: `{ name, tagline, description, icon? }` (`builderPublishBodySchema`
— the platform card shapes verbatim; `icon` optional → the first-letter
fallback; platform-model fields are stripped, not rejected — a client
can't smuggle an `endpoint`/`authMode`/`requiredPlan` onto a builder
listing). No SSRF guard: nothing here accepts a backend URL.

Statuses (all three documented, all three tested):

- **201 `created`** — first publish; slug derived from the name
  server-side (NFKD-stripped, dashed, 64-capped) and uniquified `-2`,
  `-3`, … under the slug UNIQUE constraint.
- **409 `alreadyPublished`** — re-publishing an agent whose listing is
  LIVE. Not a silent 200 no-op: the author may not know a listing is
  live (a concurrent publish, a stale client), and the response names
  where it lives (`/catalog#slug` + the listing object) so the UI can
  route there.
- **200 `republished`** — re-publishing after an unpublish: reactivates
  the SAME row and applies the submitted card copy (author-authored
  listing metadata, wholesale replace; icon absent clears it). The
  **slug stays as first published** — it is the public `/catalog#slug`
  anchor, stable across renames and unpublish cycles.

Concurrency is DB-enforced: the 0019 partial unique index on
`source_agent_id` makes one-listing-per-agent an invariant; a losing
concurrent publish re-reads the winner and surfaces its CURRENT state
(same-agent race → 409/200 per the winner's state; a plain slug
collision → the `-N` retry loop). Provenance (`author_user_id`,
`author_org_id`) is server-stamped from the session, never
client-supplied.

Operator flag: no storage cap exists yet. Publishing itself stores
nothing, but the install flow copies corpora into installer orgs
(#412) — a storage cap must land before SaaS-mode publishing is
promoted publicly (deferred with the install batch; see
[catalog.md](./catalog.md#builder-listing-lifecycle-publish-core-416)).

### `PATCH /api/agents/builder/[id]/publish` — author-editable listing copy (#431)

The card copy is author-authored LISTING metadata, editable while the
listing is LIVE — live-tracking governs config, not copy, so a one-word
tagline fix must not impose the unpublish pause on every installer's
agent. Same gate chain and 403/404 posture as POST (401 → `agentMutate`
rate limit → agent 404s → the author-only 403, no admin override), the
same `builderPublishBodySchema` body, applied to the existing row IN
PLACE by `updateBuilderTemplate`: the **slug stays as first published**
(the public anchor), `is_active` is untouched, `updated_at` bumps, and
**the card name never touches the agent's own row** (card copy vs
config). No listing → 404 with the exact DELETE wording ("This agent
has no published listing." — the same no-existence-oracle line).
Deliberately NO publishability re-check: the config-resolution gate is
POST's create/re-publish bar, not a copy edit's. No SSRF guard (no URLs
accepted). The publish dialog's published pane routes here via its
"Edit listing" control.

### `DELETE /api/agents/builder/[id]/publish` — three authorities

The reversible kill switch: `is_active = FALSE` — the exact machinery
the catalog run gate reads (installed copies 402 `AGENT_UNPUBLISHED`
until re-published, history stays viewable, installed copies untouched
— the rows are never tombstoned, but their runs pause until
re-publication). Addressed by the AGENT id
(not a listing id): the route resolves the listing globally by
`source_agent_id` — NOT through `getAgent(id, user.orgId)` — because a
platform admin's active org doesn't contain the author's agent, and the
listing row is the resource the authorities are evaluated against.
#439: when the caller's org DOES hold an agent with the addressed id,
the listing's `author_org_id` must match that agent's org
(`isListingForOrg`) — else the 404 no-listing line, since the
authorities are the LISTING's and a cross-org id collision must not put
the caller's in-org agent's identity behind them. An org without the
agent (the platform-admin takedown case above) falls through unchanged.
That skip is the takedown's constraint too: a platform admin whose
ACTIVE org holds a twin of the addressed id is denied 404 before
`canUnpublish` is consulted — the documented fail-closed posture (under
a collision the source agent's identity is ambiguous, and taking the
foreign listing down waits until the collision is resolved manually).

`canUnpublish(listing, user)` (exported from the template store so the
takedown surface #415 derives from the same predicate) allows exactly:

1. **The author** — `listing.authorUserId === user.id` (ownership;
   survives membership changes, same semantics as `agents.author_user_id`).
2. **The platform admin** — `user.role === "admin"` (moderation).
3. **An admin/owner of the listing's `author_org_id`** — the `member`
   table query, same shape as `canManageAgents`' org-admin branch
   (governance — the org's name is on the listing).

Everyone else — including a plain member of the source org and an admin
of a DIFFERENT org — gets **404, identical to the no-listing response**
(no existence oracle: an unrelated actor learns nothing about the
listing). Unpublishing an already-unpublished listing is idempotent
(200). The route rides the `agentMutate` bucket; no SSRF guard (no URLs
accepted).

## Installer-initiated config sync (#434)

### `POST /api/agents/builder/[id]/sync` — installer-initiated config sync (#434)

The ONE update channel an installed builder copy gets. Installed copies
are sealed — the installer cannot read or edit the recipe — and before
this route the only update path was delete + reinstall, which orphaned
their threads (`thread_metadata` is keyed by the dead agent id) and
stranded their curated corpus wiring. The sync publishes the author's
CURRENT component config as the next **VERSION** on the installer's
EXISTING component — the agent row and component id never change, so
threads survive (in-flight runs complete on the old immutable version),
the installer's knowledge block survives, and old versions remain as
history. The route is addressed by the INSTALLER's agent id (the row the
update lands on), beside the `[id]/publish` subresource — the same
agent-addressed family pattern; the install endpoint is untouched (its
"already installed" no-op answers without touching the row — no
interplay with this route). **Never automatic, never background**: this
route is the only sync writer, always installer-initiated.

Gate chain (4xx, actionable copy, no existence oracles):

1. 401 → `agentMutate` rate limit → `getAgent(id, user.orgId)` (404).
2. **Non-install row 404** — the sync acts on an OWNED COPY: rows that
   aren't `origin === 'builder'` with a `remoteAgentId` AND a
   `sourceTemplateId` (the author's own builder agents, manual agents,
   platform installs) are not addressable here at all.
3. **Author-only 403** — `authorUserId === user.id`, the SAME predicate
   as Remove/builder DELETE (the installer owns their copy, so the
   builder-family author gate just works; no admin override).
4. **Source gates, all "no update available" (409)** — the listing row
   missing, the author's agent row deleted, the source component
   soft-deleted, or the resolved source not being the listing's
   author's agent (#439 — the route trusts the listing's claimed
   `(source_agent_id, author_org_id)` pair; the org side is by
   construction of the org-scoped `getAgent` lookup, the author side is
   checked) each answer `409 "No update is available for this
   agent."` (the caller is the row's author, so no oracle is at stake;
   409 is the house posture for state-blocked actions with actionable
   copy — the publish routes' model). The listing not live → 409 "the
   listing is currently paused" — a paused row is already unusable;
   updating it is moot.
5. **Up-to-date 200 no-op** — the row's recorded `installed_source_version`
   >= the source row's stamped `component_version` (or either stamp is
   missing — no honest comparison, #446) → `{ updated: false, agent }`,
   no version bump. The same comparison the read-path detection computes,
   verbatim. Checked before the model gate: an up-to-date row has nothing
   to pull, so the author's model leaving the catalog is not the
   installer's problem to answer.
6. **Model gone 409** — `resolveBuilderModel` against the platform
   catalog: the author's model left it → `409 "The author's latest
   version uses a model that's no longer available — ask the author to
   update the listing."` NOT "pick it in the builder" — the installer
   cannot edit a sealed copy.

Sync mechanics (the builder PATCH's publishing primitives, reused — no
service change): read the author's current config via their
`remoteAgentId` (`getAgentosCurrentConfig`, the same read the builder
PATCH path uses for the author's own edits), then
`updateAgentosConfig` on the installer's `remoteAgentId` guarded with
the INSTALLER's component `current_version` (a 409 = a concurrent edit
landed first → "reload and try again", with a compensating local revert
under the same two-phase local-first posture as PATCH). After a lost response,
the sync confirms the exact new version and config before deciding whether to
revert the local stamps. The local half —
the synced requirements snapshot AND both stamps — the
`installed_template_updated_at` timestamp (kept for the compensating
revert) and the recorded `installed_source_version` (#446) — land in ONE
transaction (`applyBuilderInstallSync`), so the row
can never claim "up to date" while carrying the old snapshot (the
silent-ungate hazard: the stale snapshot's run gate misses a dep the new
config declares). One inherited window, shared with PATCH's identical
posture: if the DATABASE fails while the compensating revert runs, the
row keeps the new stamp/snapshot over the old platform config until the
next sync — the failure is logged loudly, but the guarantee is
best-effort under a broken datastore, not transactional.

Transplant / never-transplant:

| | |
|---|---|
| **Transplants** | the author's instructions, model, tools, connectors — their current config, verbatim |
| **NEVER transplants** | the knowledge block — the config's `knowledge.name` ref points at the INSTALLER's own corpus, and the embedder contract must stay matched to their existing vectors (switching embedders would silently corrupt retrieval). The author's ref is stripped and the installer's own ref (read from their current config — run truth) re-attached; the local `requirements.knowledge` is the installer's, byte-identical |
| **Also refreshed** | the local requirements snapshot (minus knowledge, per above — the author's own snapshot carries through, exactly as the install snapshots it), `installed_template_updated_at` bumped to the source's current `updated_at`, and `installed_source_version` recorded from the source component's current version (the #446 pair the badge compares) |
| **Untouched** | display metadata (name/description — it already live-tracks the listing card via `annotateAgentTemplateState`), the KB rows, threads, the installer's credentials, old versions |

The sync does NOT re-resolve anything about knowledge (the install's
three-state resolution covers installs; a DELETED source KB needs no
handling here — the knowledge block never transplants). The config's
identity fields are re-stamped for the copy (`id` = the installer's
`remoteAgentId`, `name` = the row's name — the component identity the
install created it with).

### The optional author-documents merge (#436)

The source listing must share the author's currently attached base.
The installer must be able to manage the destination base. Both rules
are checked server-side before any documents copy. The installer can
change the base their agent searches from **Change knowledge base** in
Agents or on the installed catalog card when knowledge is unlocked.
For a locked install, configuration updates preserve the installed
attachment and document contents. Document merges are unavailable when
either the listing or the installed copy is locked.

The request body may carry `{ mergeDocuments: true }` — the update
dialog's checkbox (default UNCHECKED: the corpus is the installer's
property; additions to it are opt-in per update even though they are
additive). When the flag is set and BOTH sides hold a knowledge corpus
ref at sync time, the sync additionally pulls the AUTHOR's current
corpus into the INSTALLER's existing one — the SAME service call the
install-time copy uses (`copyKnowledgeCorpus`), with the dedupe mode
set: adds-only rows whose derived `content_hash` identity is already in
the target skip, `linked_to` stays the installer's storage key (no new
KB entity, no ref change), and the same session-lock +
REPEATABLE-READ discipline serializes the merge against every other
writer (full semantics in
[knowledge-bases.md](./knowledge-bases.md), "The sync-time
author-documents merge"). Full-mechanics notes:

- **The embedder gate is WEB-side, before any copy — and FAIL-CLOSED
  (#450).** The two knowledge contracts the gate compares are both
  knowable only here: the installer's RESOLVED contract (the row's stored
  snapshot, or the capability-signal re-freeze in the crash-window case)
  and the author's snapshot contract. The service owns the vectors but
  cannot verify either corpus's embedder — vector rows carry no model
  stamp — so there is deliberately NO service-side backstop and no
  invented heuristic. The gate refuses unless BOTH contracts are known
  AND matching: a KNOWN mismatched pair answers `409 "The author switched
  embedding models — your copy keeps its own."`, while EITHER contract
  unresolvable (the installer's ref whose snapshot carries no contract
  while the capability signal is disabled, or the author's snapshot
  without its contract) answers its own `409` — an unverifiable merge
  could be the exact mixed-embedder corruption the gate exists to
  prevent, so unknown means refuse, never proceed unverified. Both 409s
  answer before any vector row is copied AND before any sync write lands;
  the dialog surfaces the copy verbatim (the state-block 409 path) and
  the installer can retry with the box unchecked. (The dialog gates on
  both snapshots for checkbox visibility — presence, not verifiability —
  so an unresolvable contract can reach the route only from a hand-built
  request or a snapshot drift since the dialog opened; refused either
  way. The drift half is narrowed at the UI (#463): a checked confirm
  re-reads the agent's own row (GET /api/agents/[id] — the same annotate
  the listing runs, one-row payload) and refuses the flagged request
  locally when the fresh row no longer reports the merge as available;
  after a local refusal — or a state-block 409 that still reaches the
  route with the flag set — the dialog also asks the parent to refresh
  its rows (#470, fire-and-forget, no toast: nothing synced), and the
  page resolves the open dialog's row against the refetched list, so
  the dialog re-renders from the FRESH row, a checkbox that is no
  longer offered clears itself, and the accepted staleness frame
  completes — the route's refusal
  remains the backstop for hand-built requests and
  for the crash-window sub-case where the presence signal still reads
  available while the contract is unverifiable.)
- **The merge runs BEFORE any sync write** — after every refusal gate
  (the up-to-date no-op, the listing/author/model gates, the embedder
  gate), before the local snapshot write and the config publish. A failed
  merge therefore answers 503 ("nothing was changed") with NOTHING
  landed — no half-merge stranded behind a bumped stamp (a merge that ran
  after the sync's writes could never be retried: the bump makes the
  next sync answer the up-to-date no-op). The merge is idempotent
  service-side, so the one inherited window — merge landed, then the
  config publish 409s on a concurrent edit — leaves the installer's own
  corpus correctly richer and the retried sync converges with nothing
  double-copied. The same ordering puts the merge ahead of #446's
  versionless-source refusal (answered later in the request): a
  `{mergeDocuments: true}` sync against a live component reporting no
  version lands the adds-only copy and only then answers 502 — harmless
  by the same idempotence (the retried sync re-merges nothing and
  completes once the version reads back).
- **A state drift is a silent no-op**: the checkbox visibility rides the
  requirements snapshots (a proxy for corpus presence); the route
  re-checks both config refs (run truth). A corpus deleted since the
  dialog opened — or a zero-row source corpus (the service's 404) —
  merges nothing while the sync still lands.
- **Rate limiting**: the existing `agentMutate` bucket covers the
  route — no new limiter (the merge is part of the same request).

**DEPLOY LOCKSTEP**: this feature spans the SERVICE (`agent-builder` —
the dedupe mode on the corpus-copy machinery) and the web half
(checkbox + route). A web deploy shipping the merge flag against a
service predating it breaks the merge: the old service IGNORES the
unknown `dedupe` field and runs the PLAIN copy, whose existing-target
409 surfaces as the merge-failure 503. Service + web deploy together —
per the standing ops note, never split this release.

Dialog contract (#435 + #436): the checkbox renders below the
structural-facts list — unchecked by default, labeled "Also add the
author's new knowledge-base documents (adds only — never removes
yours.)", shown only for a listing with an explicit grant and when `knowledgeMergeAvailable` (both snapshots
carry a knowledge contract — presence, not equality: a mismatched pair
is exactly the merge request the route refuses with the embedder copy;
no corpus on either side → no checkbox). The facts list does NOT change
— the merge is an action, not a preview fact. Checking it makes the
confirm POST include `{ mergeDocuments: true }` (with the JSON header);
unchecked, the POST stays body-less — #434's wire shape, absent not
false, so an old route sees an unchanged request.

Detection (the read path, #446): `builderUpdateAvailable` is stamped by
`annotateAgentTemplateState` on GET /api/agents and
GET /api/agents/[id] — the badge fires when the row's recorded
`installed_source_version` is OLDER than the source agent's stamped
`component_version`, computed batched (one extra agents query per call
alongside the one template query) where the annotate layer already has
the listing. Suppressed when the listing is paused (the sync gate
refuses paused rows) or tombstoned — the UI (#435) badges without a new
round-trip.

The comparison is component VERSIONS, not timestamps (#446): both sides
of the pair are integers carried on the `agents` row (migration 0021).
The source side (`component_version`) is stamped ONLY by the paths that
actually publish a config version — builder create (the initial
version), the builder PATCH's config publish, knowledge attach/detach
(a KB switch is runtime-relevant and correctly badges), and the sync's
own publish onto an installed copy. A meta-only author edit (rename,
re-description) runs `updateAgent` and bumps `updated_at` but publishes
no version, so it moves no stamp and badges nobody — that conflation
was the #446 bug: under the old `updated_at` rule, a retitle badged
every installer and accepting the sync published a content-identical
version on the installer's component. With versions, every badge proves
a real, not-yet-pulled config version exists, so a sync can never
publish a content-identical version. The stamp is learned by re-reading
the component after a successful publish (the publish response carries
no version). An installed copy can never be published as a listing
itself (#457's publish seal), so its own stamp serves the row's version
history only — it is still maintained by the same paths (install stamps
the initial version; the sync stamps after its publish).

The recorded side (`installed_source_version`) is written at install
(the source component's `current_version` the install snapshot already
read) and at each sync (the source component's `current_version` the
route reads at the top of the request). A sync whose platform read
comes back with NO version on a live component refuses with 502 before
any write — recording the neutral floor there would pin the row's
recorded stamp below its real position forever (the badge could never
clear); the retry re-reads. A fresh install never badges on day one —
the one exception is an install under a versionless platform read
(`current_version: null` on a live component — a platform contract
violation): the install floors the captured version to 0 and may show
one false "update available" badge; it self-heals on the first sync,
which records the real value.
The `installed_template_updated_at` timestamp stamp is STILL maintained
at install and sync — the sync route's compensating revert restores it —
but no detection reads it anymore.

Migration 0021 backfill: a SQL migration cannot know AgentOS-side
versions, so the columns start honest.
`component_version` is NULL for every existing row — the honest
"never published under the version regime"; the badge's rule requires
both stamps present, so nothing badges until the source's first
post-migration config publish stamps it.
`installed_source_version` is NOT NULL DEFAULT 0 — the default IS the
backfill (every existing row floors to 0), and it is load-bearing
beyond the backfill: migrations run at pod boot, so during a rolling
deploy an old pod can still serve installs against the migrated schema;
its INSERT omits the column and the default (not NULL) keeps those rows
comparable — below any real version, so the first post-migration
publish badges them and their next sync records the real value. Net:
no retroactive badges for pre-migration drift, no dead-end row that can
never be compared, and badges fire exactly when a real post-migration
config version exists to pull.

### The /agents update affordance (#435)

The installer's OWN rows (the same `authorUserId === viewer` predicate
the sync route enforces) show a green "Update available" badge-button on
both /agents surfaces (the desktop table row and the mobile card) when
`builderUpdateAvailable` is stamped — an opportunity state, deliberately
NOT a sidebar chip (the sidebar's Removed > Paused > plan-locked chip
precedence is for problem states), and colored green (the connected
chip's family) rather than the problem states' zinc/amber. The flag is
server-suppressed for paused/removed rows and a missing source, so the
row's own state surfaces keep explaining themselves.

The badge opens the sync-confirm dialog (`components/
builder-update-dialog.tsx`), which renders the STRUCTURAL delta the sync
would pull: `builderUpdatePreview`, computed by
`annotateAgentTemplateState` alongside `builderUpdateAvailable` (same
batched read — the source requirements are one more selected column; no
AgentOS round-trip, the source config is never read). **The seal
constraint carries into the payload**: it may only hold structural
facts — model old→new, tool names added/removed, flags, key-contract
names, all already visible at run time in the chat transcript — never
instruction text or any config content. Pinned twice: a
template-store test asserts the preview carries no instruction string
and performs no config read, and a dialog test asserts no config content
renders anywhere.

Preview facts and where they come from:

- **Model old→new, tools added/removed** — the diff of the two
  requirements snapshots the annotate layer already holds (the
  installer's own + the source agent's current), compared with the
  knowledge field excluded from both (knowledge never transplants).
- **"Instructions updated"** — INFERRED, never read: the source's
  version stamp moved (#446 — a real config version was published) and
  every requirement-visible part is identical, so the instructions are
  the only builder-editable change left. No claim when the visible parts
  changed too — the delta never guesses. Accepted imprecision (the
  version genuinely moved — the badge is #434's own detection): the
  author attaching/detaching their own knowledge corpus also satisfies
  the inference (the knowledge field is excluded from the diff), as does
  a publish whose net content round-trips (A→B→A); the sync there lands
  as a real version pull, never a silent no-op.
- **Knowledge line** — flags the AUTHOR's knowledge contract differing
  from the copy's, with copy that says the copy keeps its own corpus
  and embedder: a fact, not an applied change (the sync never
  transplants knowledge).
- **Credential needs** — only for tools the sync ADDS, resolved exactly
  as the run gate resolves contracts (a present `credentials` array is
  authoritative, else the single `requiresKey` dep; the provider label
  from the tool's `provider` or derived from the dep key). The gate
  ignores `platformFallback` (tier dormancy), so a keyed tool is a
  genuine need either way. Each need renders "adds X, which needs a Y
  key — Manage API keys & tokens", linking to /app/credentials; the run gate stays
  the runtime backstop.

The preview is attached only when BOTH snapshots parse (fail-closed — a
stale blob degrades to badge-without-preview, the same posture as the
store's read). Confirm → the sync route: 200 closes with the page-level
"Your copy is up to date." toast and refetches the list (the stamp
bumped, so the badge and its preview recompute). The dialog routes
409s by the route's `code`: only the mid-air conflict (code
`AGENT_SYNC_CONFLICT` — a concurrent write won the version guard
between opening the dialog and confirming) surfaces the issue's race
copy "The author's agent changed since you opened this — review and
try again."; every OTHER 409 is a state block with the route's own
actionable copy (source gone, listing paused, the author's model off
the catalog — the model copy is pinned verbatim by #434) surfaced
verbatim with the button re-enabled; every non-409 error surfaces the
route's copy in-dialog (the #431 form pattern); 401 re-enters auth
(the publish dialog's convention).

One zero-facts confirm state exists and is accepted: a connector-only
author edit moves the stamp and the connector ids but leaves every
preview fact unchanged (model identical, tool sets identical —
connectors are not in the dialog's fact list), so the dialog renders
headline + trust line + confirm with no facts. Honest (no false
claim), and the same accepted-imprecision family as the meta-only-edit
badge above.

## Run gate — `lib/agents/run-gate.ts`

In Chat, missing credentials and connections have separate actions that
open the relevant provider's setup. **Back to conversation** restores the
same thread with the draft ready to send again.

`checkBuilderRunGate(user, agentId)` is called by the copilotkit route
for **every** run request, before anything reaches a backend. Only
builder agents (`origin === "builder"` with a requirements snapshot) are
gated; anything else gets the empty resolution (catalog agents have
their own gates in `checkCatalogRunGates`). The gate runs in **two
phases** so refusal can never cost the user anything they didn't get:

### 1. Gate phase — one aggregated 402

All checkable blockers are collected into a **single** 402
(`AGENT_REQUIREMENTS_MISSING`, `error` = the joined human explanations)
so a user sees everything wrong at once. This phase consumes nothing:
a refused run burns no quota and holds no concurrent slot (the gate
runs before `acquireConcurrent`).

- **Model:** the runner has no key for the model's provider → "add your
  own {OpenAI|OpenRouter} key to run it."
- **Tool:** any field of the tool's **credential contract** is missing
  from the runner's saved fields → "add your own {Tavily} key / {X}
  credentials to run it." The contract is **all-or-nothing**: a partial
  match delivers nothing (a partial contract would pass the gate and
  fail mid-run). Snapshots written before multi-credential support
  treat the single `requiresKey` dep as the contract.
- **Connector:** a required org MCP connector is not configured →
  "an org admin needs to add it before it can run." Connectors resolve
  **by id** (snapshot `{id, name}` pairs): a connector that was deleted
  and re-created keeps its name but gets a new id, so the gate 402s and
  asks for the agent to be re-saved in the agent builder. A connector
  whose saved token can't be decrypted is also a blocker ("token can't
  be read — re-enter it") — it is never treated as tokenless. Missing
  connectors
  are always blockers — there is no platform fallback for connector
  credentials in any mode.

Builder models and tools use the runner's own credentials by default.
The optional **Free via OpenRouter** model supplies the deployment's
OpenRouter key for its fixed binding. Tool, app, connector, and knowledge
credentials follow their usual requirements. The catalog's
`requirements.model.platformTier` and tool `platformFallback` flags remain
dormant. Free router runs use their own quota, independent of plan tiers.

Requirement 402s apply in **both** SaaS and self-host modes. Only the
platform-key quota (phase 3) is SaaS-only.

### 2. Resolve dependencies — per-run AG-UI context

Collects the context items the run needs, shape `{description, value}`
(both strings — the AG-UI `Context` wire type). One item **per field of
each credential contract** — a multi-credential toolkit delivers all of
its dep keys:

| dep key | value |
| --- | --- |
| `openai_api_key` / `openrouter_api_key` | the runner's decrypted `api_key` field (when the model needs one) |
| `tavily_api_key` | the runner's Tavily `api_key` field (when a keyed tool runs) |
| `x_consumer_key`, `x_consumer_secret`, `x_access_token`, `x_access_token_secret` | the runner's X toolkit fields (one item each) |
| `mcp_connectors` | JSON string `{connector_id: {token}}` for the org's configured connectors referenced by the agent — **ids only, no URLs**; the platform resolves attach URLs from its own registry |

These keys are **server-resolved only** — the registry middleware strips
any client-sent context item with a reserved dep key before merging the
stash (see "Credential keys are server-authoritative" below). The gate
also returns the exact set of dep keys it delivered (`reservedDepKeys`);
the registry strips client items against that set on top of the
mechanical regex, so multi-field contract deps can't be forged either.
The AgentOS enforces the same boundary from its side: the dispatcher only
attaches wire `mcp_connectors` whose **ids** the component's stored config
declares, so the namespace stays closed even if a tackui bug reopens it.

Runner keys are delivered as context items in both SaaS and self-host modes.
For **Free via OpenRouter**, TackUI injects one deployment key with its own
reserved dependency name. AgentOS accepts that key only for the fixed
free-router binding.

### 3. Quota phase — consume the platform-key quota (DORMANT)

This phase runs **after** the copilotkit route has acquired a concurrent
slot (`acquireConcurrent`), not inside the gate. When the run is
platform-key, it counts against the org plan's `platformDailyQuota`
(see [saas-mode.md](./saas-mode.md#plan-enforcement-saas-only)). Over
quota → 402 `PLATFORM_QUOTA_EXCEEDED` with the reset countdown (free
plans get an "Upgrade to Pro for more usage." clause), and the route
releases the freshly-acquired slot before returning. On self-host the
quota check short-circuits entirely (the operator pays the platform key
bill themselves; the self-host sentinel is `null` anyway).

The tier phase remains dormant. `platformKeyRun` is always `false`;
`consumeBuilderRunQuota` is a no-op for BYOK and free router runs.

The split exists because the two phases have different cost models: a
requirement 402 must be free (nothing consumed, nothing held), but the
quota must only burn once a run is actually admitted past the concurrent
cap — otherwise a user at their cap would 429 *and* lose a daily run.
Runs that fail mid-stream legitimately consume (the platform key was
spent).

## Registry integration — `lib/agents/registry.ts`

The builder branch of `getAgents()`:

- Recomputes the endpoint from `AGENTOS_BASE_URL` at run time (so a URL
  change takes effect without rewriting rows) and skips the agent
  entirely when the platform is disabled or the endpoint can't be built
  — stale builder agents resolve to nothing rather than half-running.
- Auth is the AGENTOS **user** token: minted per run, HS256 signed with
  `AGENTOS_JWT_SECRET`, `sub` = the running user, `scopes: ["app:user"]`,
  and `agent_id` = the target component id (`remoteAgentId`) — the
  dispatcher verifies that claim against the addressed component and 403s
  a mismatch (a minted run token only works for its own agent). The
  stored row carries no `jwtSecret` for builder agents, so a
  platform secret rotation is transparent.
- Template live-resolution doesn't apply (builder rows have no
  `sourceTemplateId`), so the stored row's own fields are the resolved
  ones — with the endpoint/jwtSecret overridden from platform env as
  above.

**Context-injection middleware:** the `HttpAgent` middleware
(`agent.use()`) is synchronous, so the dependency resolution cannot
happen inside it. Instead the copilotkit route pre-resolves the items
(the run gate needs them anyway — they gate the run) and stashes them
via `runWithRunnerContext(user, contextItems, fn)`, a dedicated
`AsyncLocalStorage` (kept separate from the user ALS so "who is running"
and "what to inject" stay orthogonal). The middleware then reads the
stash synchronously inside the middleware callback and merges the items
into `RunAgentInput.context` (plus `forwardedProps.user_id` as for all
agents).

**Credential keys are server-authoritative.** Before merging, the
middleware strips any client-sent context item whose `description`
matches a reserved dep key — the mechanical namespaces (`mcp_connectors`,
`<provider>_api_key`, `mission_context`, `mission_callback_token`) plus,
inside a builder-run scope, the run gate's
exact delivered set (`getReservedDepKeys()`, which covers multi-field
contract deps like `x_consumer_key`). Those keys reach the backend as
dependencies the dispatcher trusts, so a client-supplied value would
bypass the run gate's org scoping entirely (SSRF / credential
injection). The stash is appended last, so server-resolved items win
collisions. Arbitrary non-reserved client context still flows. This
applies to EVERY agent, builder or not.

Missions reuse the model and tool catalogs and this credential resolver.
The Mission run endpoint builds a fresh AgentOS execution agent from the
Mission configuration and checks selected functions after discovery and
on approval resume. See [Mission tool approvals](missions.md#tool-approvals).
After a Mission is deleted, the worker's service token can call
`DELETE /platform/missions/:missionId/sessions/:threadId`. AgentOS verifies
the session's execution agent ID before deleting the session and its runs.
A missing session is a successful no-op, so the worker can safely retry.

### Direct chat and the free router

Direct chat uses the same enabled AgentOS models and credential contracts as
the builder. Selecting a catalog model resolves to the runner's saved
provider key, including adapters that share one vendor API key. The dispatcher
creates a fresh Agno agent for each turn. With automatic web search on, it
offers a server-owned DuckDuckGo tool to both the free router and personal
models. The model chooses whether to call it. The tool runs at most twice
per reply, returning up to five results per call and waiting at most six
seconds per call. Search failure returns a tool error so the model can
still answer. If the provider rejects tool calling before a reply begins,
AgentOS retries once with the same model and tells the user that search
was unavailable for that reply. See [Reply citations](architecture.md#reply-citations).

To offer **Free via OpenRouter** in Direct chats and Builder, set
`DIRECT_CHAT_OPENROUTER_API_KEY` on the TackUI server and restart it. Set
the same key on the Mission worker to run Missions using it. In Builder and
Missions it is a selectable model. Each picker explains that OpenRouter
chooses a free model for each reply and that rate limits apply.

The saved model contains the router's identity, never the key. TackUI sends
the deployment key through the authenticated run context. AgentOS uses the
fixed `openrouter/free` route without paid model fallbacks. TackUI allows
10 free runs per account per 24-hour window in each app or worker process.
OpenRouter also enforces a shared account rate limit on upstream model calls.

## Platform-key quota — `lib/ratelimit/platform-quota.ts`

`consumePlatformKeyQuota(userId, max)` — a per-user counter over the
same sliding-window store as every other limit (in-memory,
single-instance; swap for Redis when multi-instance). Rolling 24h
window (matches the catalog daily-quota window), stable key
`platformKeyDaily:{userId}` so it can't collide with a named limit.

- Consumed after the run is admitted past the concurrent cap — a run
  that fails mid-flight still counts (the platform key was spent); a run
  refused by the gate phase or 429'd at the concurrent cap does not
  (requirement checks run before slot acquisition, quota consumption
  after it).
- `max` comes from the plan's `platformDailyQuota` (null/unlimited is
  short-circuited by the caller).
- `resetAt` = when the oldest run in the window falls out; the 402
  surfaces it as a countdown.

## BYOK credentials — `lib/credentials/credential-store.ts`

The runner's per-user keys for LLM providers and keyed tools. This is
where the "one rule" is satisfied: agent definitions declare
requirements; runners keep their keys here.

**Azure OpenAI** and **Claude on Microsoft Foundry** have separate entries
in **API keys & tokens**. Azure OpenAI Chat and Responses share the Azure
OpenAI entry. Save the key for the Azure resource that hosts each model.
Existing agents with the old shared Azure requirement pick up the
service-specific requirement automatically. A previously saved Azure key
stays in its original entry. To use either of the new entries, save the
correct key there.

For self-hosted Azure OpenAI, set `AZURE_OPENAI_ENDPOINT` in the
AgentOS service environment. For Claude on Microsoft Foundry, set
`ANTHROPIC_FOUNDRY_BASE_URL` to the resource's Anthropic endpoint.
In Docker Compose, pass these variables to the `agent-builder` service
through an override. In **Admin → Models**, use **Add custom ID** under the
appropriate provider and enter the Azure deployment name. The endpoint
lives in the service environment because the catalog's inline attribute
syntax does not accept URLs. Runners save the matching resource key in
**API keys & tokens**.

- **Catalog — derived, never hardcoded** (`lib/credentials/
  catalog.ts`): the provider list comes from the agent builder service at
  request time. LLM credential providers come from the distinct
  `dep_key` values in `GET /platform/models` (keyless providers like ollama
  are skipped); tool providers come from the tools catalog's
  **`toolkit` slug**, with the mechanical `<provider>_api_key` dep-key
  derivation as the fallback for slug-less shapes. Each entry carries
  `kind` (drives the run gate: llm keys satisfy model requirements, tool
  keys satisfy tool requirements), `keyName` (the first credential's
  AG-UI context dep key — the AgentOS dispatcher reads it), `label`
  (the credential provider’s display name), and **`fields`**
  — the named constructor arguments the connect form renders
  (`{key, label}[]`; multi-credential toolkits list several, their dep
  keys follow `<provider>_<field>`). Adding a tool or model provider to
  the platform automatically adds it here. When the platform is
  unreachable, `fetchCredentialsCatalog` degrades to
  `{catalog: null, catalogError}` — never throws, so saved rows still
  render. The knowledge extension degrades independently: a failed
  knowledge-signal fetch drops only the embedding provider's row (a
  server warn makes it observable) and sets `knowledgeDegraded: true` on
  the fetch result — GET relays the marker so the API-keys page can show
  a one-line transient notice — while the rest of the catalog, and every
  other provider's key-saving, stays live. The marker also reshapes
  PUT's unknown-provider failure: with the catalog incomplete, a missing
  provider answers a transient 503 (try-again copy) instead of the
  permanent-looking `Unknown provider` 400 — during the window the route
  can't tell a row that would have existed from a genuinely unknown
  provider, so both get the retryable answer (the accepted cost); with a
  healthy catalog the 400 stays byte-identical, and a provider that IS
  in the degraded catalog saves normally.
- **The store is catalog-agnostic:** it accepts any slug-shaped provider
  (`providerSchema` is a loose slug regex) and a `kind` the route passes
  from the catalog. This is what makes provider removal graceful — see
  the DELETE semantics below.
- **Write-only surface:** `GET /api/credentials` returns field NAMES
  only (`hasKey: true` + `fields: string[]` + `updatedAt`) alongside the
  live derived catalog (`catalog: null` + `catalogError` when the
  platform is unreachable — saved rows always render from the local DB,
  only new keys are blocked); the plaintext is accepted on `PUT` and
  never returned — same boundary discipline as `agents.jwtSecret` and
  connector tokens. `PUT` takes `{provider, fields: {name: value}}` and
  is **fail-closed** on three counts: the provider must exist in the
  LIVE catalog (a stale/offline platform → 503, no key saved), unknown
  field names are rejected (a typo would silently never deliver, even
  blank ones), and the saved map must cover the full contract — a
  partial contract would pass the run gate and fail mid-run. The save
  is all-or-nothing per provider. **Completeness is position-aware:**
  for a NEW provider every declared field must be submitted non-empty;
  for an UPDATE blank/omitted fields KEEP the stored values
  (`getCredentialDecrypted` provides the merge source — an undecryptable
  row is treated as absent, forcing full re-entry), so rotating one
  field of a toolkit doesn't require re-typing the rest. A wholly-blank
  update is rejected (the schema requires ≥1 non-blank value) — a no-op
  write would silently look like a rotation.
- **AES-256-GCM at rest** (`enc:v1:<iv>:<ciphertext>:<tag>` via
  `lib/crypto/encrypt.ts`, encrypted at the write boundary — same
  mechanism as agent JWT secrets; plaintext fallback exists only in solo
  mode (`AUTH_DISABLED=true`) — boot refuses without `DB_ENCRYPTION_KEY`
  everywhere else). A failed decrypt
  (rotated key) logs and treats the key as absent.
- **Per-run delivery:** the decrypted field maps (`getCredentialSecrets`
  → `Record<provider, Record<field, secret>>`) are consumed exclusively
  by the run path and delivered as AG-UI context items (one per contract
  dep key) — never persisted AgentOS-side, never cached agent-side.
  Rotating a credential = saving the fields again; the very next run
  uses the new values.
- **Per-user scoping:** rows are keyed `UNIQUE (user_id, provider)`;
  no FK to the Better Auth runtime table (same convention as
  `agents.org_id`), deletion cleanup is app-side.
- **Deletion never locks a key in:** `DELETE /api/credentials/[provider]`
  accepts ANY saved provider string — including one that has since left
  the platform catalog (the UI flags it "No longer supported" but the
  delete button stays active). 404 only when nothing is saved for that
  provider. The route is not gated on the platform being reachable —
  deletion is a local-DB operation.
- Rate-limited via the `credentialMutate` bucket (20/min).

The builder page surfaces the key state as badges (model/tool rows) and
inline connect forms — one password input per field of the provider's
contract, save gated on every field being filled (a partial contract
can't be saved). The dedicated **`/app/credentials` ("API keys & tokens") page**
(`components/credentials-page.tsx`, linked from Account settings) is the
management surface: saved rows always render (multi-field rows show the
field count) and carry an **Edit** button that opens the contract's form
in place (one row edits at a time; blank inputs mean "keep the current
value" — the row's Save enables once ≥1 field is filled; rows flagged
"No longer supported" hide Edit, since their contract no longer exists);
add-rows come from the live catalog per request (no cache) and also
include providers whose saved fields no longer cover the contract (the
platform added a field → "incomplete — add the missing fields"
re-connect path); when the platform is unreachable a banner explains
that saved keys are unaffected and only new keys are blocked; a saved
provider that left the catalog shows "No longer supported" and stays
deletable — while the knowledge signal is degraded the badge is
suppressed — Edit stays hidden — instead (a row the incomplete catalog
can't see is unreadable, not removed; the transient banner above the list
carries that state), so the permanent-looking copy never contradicts it.

## Apps

The builder’s **Apps** section selects Composio apps for a chat agent. Connected apps appear first, and search includes apps the author has yet to connect. **Selected only** shows the apps included in the agent. The stored component carries app slugs and labels. The requirements snapshot carries the same selection, including when a recipe is copied into the catalog. Chat blocks before the run when the runner needs to connect one of those apps. When the model first looks up an action, AgentOS opens a Composio Session scoped to the selected apps and the runner's verified connections. It closes the Session after the run. [Apps setup and run boundary](apps.md).

## Data sources

Attached agents can save explicit requests for 101–500 rows as one paged chat result. The AgentOS tool returns a reference to the saved rows, which Chat uses for the table, chart, and CSV. See [larger results](data-sources.md#request-a-larger-result).

Workspace admins connect databases from **Data sources** and can write optional guides for them. The builder's **Data sources** picker can preview a guide and attaches a saved connection to an agent by ID. The run gate verifies the attachment in the current workspace. AgentOS adds the shared database discovery and read tools and gives the model any saved source guides as reference before its first tool call. Users can request tables and interactive bar or line charts from the attached data in Chat. See [Data sources](data-sources.md).

## MCP servers — `lib/connectors/connector-store.ts`

The org-level MCP server registry ("connect an MCP server"). Admins
configure once per org; builder agents reference connectors **by stable
id** (`AgentRequirements.connectors` holds `{id, name}` pairs — the id is
the stable reference, the name is display-only), and
the run path delivers `{connector_id: {token}}` per-run as the
`mcp_connectors` context item — **no URLs on the wire**. Attach URLs
resolve server-side from the platform's connector registry
(`platform_connector`): the platform stores the id→URL mapping (pushed
and verified at save time), the wire carries only tokens, and a
connector id the component's config doesn't declare is refused
(fail-closed) — see `lib/agents/run-gate.ts` and the security docs.

- **Org-scoped:** rows keyed `UNIQUE (org_id, name)`. Writes are
  org-admin gated (`canManageAgents`); reads are member-accessible so
  the builder's connector palette can render. `GET /api/connectors`
  never returns tokens (`hasToken` booleans only).
- **Token semantics on PUT:** omitted → preserve the stored token
  (edit-URL-without-retyping-secret); `""` → clear it; string →
  encrypt + store. Implemented in the SQL upsert (CASE on the raw
  param); the admin form mirrors it (blank field = omit, "Clear token"
  checkbox = `""`).
- **Name vs id:** the org-facing **name** is the human reference
  (URL/payload-safe pattern `^[a-z0-9][a-z0-9_-]*$` (case-insensitive),
  max 100, immutable after creation — renames create a new connector). The
  **id** (server-generated 12-hex) is what agent configs, the wire
  payload, and the platform registry key on. Both the name and the URL
  schemas are single-sourced from the connector store and enforced at
  the route's input boundary (before the SSRF guard and the
  platform-registry push): a non-slug name or non-http(s) URL is a
  clean 400 with no side effects, never a completed push that the
  store then rejects (which would orphan a registry entry). URLs are
  http(s)-only
  (`file:`/`ftp:`/`data:` have no legitimate use — they're fetched by
  the AgentOS at run time) **and** must pass `assertSafeUrl` — private/
  internal addresses are a 400 (`ALLOW_PRIVATE_ENDPOINTS=true` opts out
  for self-host; SaaS mode hard-locks the guard on). The URL is also
  pushed to the platform registry (push-first, then the local commit).
- **Token encrypted at rest** (same AES-256-GCM mechanism); a failed
  decrypt degrades to "no auth" rather than failing the org. Tokens are
  never stored platform-side.
- **Delete** confirms the builder-agent breakage (the run-gate copy
  agents hit after a connector they use is removed: "an org admin needs
  to add it before it can run" — the gate 402s).
- Rate-limited: writes via the `connectorMutate` bucket (20/min), reads
  via `agentRead` (60/min).
- **AgentOS-side enforcement:** the builder also writes the referenced
  connector **ids** into the stored component config; the dispatcher
  refuses wire `mcp_connectors` keys outside that list. Config carries only
  connector IDs. The MCP transport checks the resolved addresses before
  opening a socket. Self-hosters with private MCP servers set
  `ALLOW_PRIVATE_ENDPOINTS=true` on AgentOS and TackUI. Hosted deployments set
  `SAAS_MODE=true` on both services to force the guard.
- **Upgrade note (pre-registry agents):** components created before the
  connector registry carry connector *names* in their stored config.
  After the registry redesign deploys, the wire carries ids and the
  dispatcher filters against the declared list — such agents silently
  run without their connectors until re-saved in the builder. If you
  upgrade a deployment that predates the registry, re-publish
  (re-save) every builder agent that uses connectors.

**Platform-approved servers.** In **Admin settings → MCP servers**, platform
admins maintain a directory of endpoint URLs, display names, setup
instructions, and the authentication mode for catalog agents. Workspace
owners and admins can still configure workspace connections for their own
agents. Publishing checks those saved workspace endpoints against the approved
directory. A catalog copy uses a separate platform directory ID in its
AgentOS config. A keyless endpoint is usable immediately. A token-protected
endpoint uses a bearer token saved by the runner in **API keys & tokens**. The
publisher’s workspace token is kept in their workspace. Removing approval
pauses catalog copies that use the directory ID and keeps workspace
connections in place. Re-approving the same URL restores the original ID.

Manage MCP servers from the workspace switcher. In solo mode the Agents page
links to the same workspace surface. Set a name and a Streamable HTTP
endpoint URL, and add a bearer token if the server requires one. **Test
connection** lists the tools exposed by the saved server. The builder's
**MCP servers** picker links to that page in a new tab so an existing agent
draft stays open. It shows **Workspace token saved** when a shared token is
available. The publish form lists the approved endpoints for which each
catalog user will need to add a personal token. OAuth account connections
such as Etsy stay in Account settings and are personal to each user.

Removing a server may stop agents and missions that use it. A replacement
has a new ID, so it must be selected in the affected builder agents or
mission plans. For catalog copies created before direct approved endpoints, use **Set up MCP servers** to reconnect
the existing recipe.

## Database (migrations `0013_agent_builder.sql` + `0014_credential_fields.sql`)

- `agents` additions: `origin` TEXT NOT NULL DEFAULT `'manual'`
  (`'manual' | 'template' | 'builder'`), `author_user_id` TEXT,
  `remote_agent_id` TEXT, `requirements` JSONB, plus a partial index on
  `remote_agent_id` where not null. `author_user_id` is attribution that
  survives membership changes.
- `credentials` table: `id` PK, `user_id` (no FK — Better Auth runtime
  table), `provider` (validated app-side by zod), `kind`,
  `UNIQUE (user_id, provider)`. Migration 0014 replaced the single
  `secret` column with a `fields` JSONB map (field name → AES-256-GCM
  ciphertext) — the multi-credential model: one row per provider, each
  field encrypted individually; the backfill wraps every existing secret
  as `{"api_key": <secret>}` via `jsonb_build_object` (the injection-safe
  literal build), then drops the column.
- `connectors` table: `id` PK, `org_id`, `name`, `url`, `token`
  (ciphertext, empty = no auth), `UNIQUE (org_id, name)`.
- Migration `0019_builder_publish.sql` (publish core, #416) adds the
  catalog side: `agent_templates.origin` (`'platform'` DEFAULT) +
  `source_agent_id`/`author_user_id`/`author_org_id` and the partial
  UNIQUE index on `source_agent_id` (one listing per agent).
  Migration 0042 adds the listing's optional document grant. See
  [Knowledge bases](./knowledge-bases.md#sharing-documents-in-the-catalog).

## UI surface

- **One management page: `/agents`** (`app/agents/page.tsx`). Three agent
  kinds, one surface, the correct form per kind:
  - **Builder agents** — created and edited via the embedded builder form
    (`components/builder/builder-form.tsx`, extracted from the old
    standalone page; the `/app/builder` routes were removed). The add
    panel defaults to "Create a new agent"; org admins can flip the panel
    to "Connect an existing agent" (custom endpoints). Members always get
    the builder form — building is member-accessible.
  - **Custom endpoint agents** — the endpoint/JWT inline form, org-admin
    gated (the backend `canManageAgents` on POST/PATCH/DELETE enforces
    the same line).
  - **Catalog installs** — curator-managed; no local edits ("Managed by
    catalog" in the Endpoint column). Builder rows show "Built with the
    agent builder" there; builder rows carry no Test button (no
    client-visible endpoint to probe).
- **Access model:** every signed-in member can open `/agents`, see the
  workspace's agents, and edit/delete **their own** builder agents
  (author-only — the backend PATCH/DELETE 403 anyone else; org admins
  get no override). Custom agents, connector management, and deletes are
  org-admin gated.
- The builder form starts with name, description, and instructions. The
  optional **General Assistant** preset fills these fields with editable
  defaults. **Create a starter agent** in an empty chat workspace opens
  the form with this preset applied.
- The model picker
  (populated from `GET /api/models` — the server-side proxy to the
  AgentOS `/platform/models` catalog) groups models by provider. It
  defaults to a model whose provider has a saved key when possible. The
  starter preset also selects the model when the catalog offers only one.
  When the selected model needs a key to chat, the picker explains how
  to get one and links to the provider's key page where available. The
  **Add key** button opens the inline form. The agent can be saved before
  the key is set up.
- The tool palette (loaded from `GET /api/tools`
  — the server-side proxy to the AgentOS `/platform/tools` catalog —
  with key-state badges) + connector palette. `GET /api/credentials`
  and `GET /api/connectors` feed the badges.
- **Tool palette is toolkit-grouped** (`ToolkitRow` + `BuilderToolRow`
  in the form component). The palette renders one row per toolkit —
  checkbox + toolkit label + "N tools" count + key badge + expand
  chevron — collapsed by default, because a single toolkit (GitHub)
  carries 30+ tools and a flat list floods the palette. Checking a
  toolkit selects all its tools; unchecking selects none; a partial
  selection (edit-mode snapshots carry partials) shows the checkbox's
  indeterminate state. Expanding (the chevron) drills in to the
  toolkit's individual tools as simple checked rows — full name +
  description clamped at two lines with a "Show more / Show less"
  toggle that renders only when the text overflows (the shared
  `ExpandableText`), and a blue border on checked rows (the same
  visual language as the platform-admin `ToolRow`). Each tool row is
  still one `<label>` (click anywhere toggles), and the checkbox
  carries an explicit `aria-label` so its accessible name is the tool
  name rather than the whole description read aloud. Expanding is pure
  disclosure (#628): the chevron and the toolkit name expand/collapse
  without touching the selection — a first expand never seeds the
  toolkit's tools. The toolkit checkbox and the individual tool rows are
  the only selection controls.
- **The key badge lives at the toolkit level.** All tools in a toolkit
  share one credential contract (single-key toolkits have one field;
  multi-credential ones like X have several), so the badge derives
  once per toolkit — from any member — and the toolkit row's Connect
  button opens the same `KeyForm` as before. The form renders below the
  builder's action row, so opening it scrolls it into view and focuses
  its first field (#629); a repeat Connect click re-reveals it without
  remounting, so a half-typed key is never dropped. Exception: the degenerate
  "Other tools" group (orphan tools with no toolkit slug) can mix
  credential contracts, so its header carries no badge — each tool row
  inside derives and owns its own badge and Connect flow.
- **Palette search:** a search input filters both levels — a toolkit
  matches on its slug/label (searching "github" surfaces the toolkit
  even though the individual tool labels are like "Create an issue"),
  a tool matches on its label/description — with its own "No tools
  match" state, distinct from the empty-catalog copy. The rendered
  groups are built from the filtered tools
  (`groupToolsByToolkit(filterTools(...))`), so a toolkit row's
  select-all — and the first-expand seed — only ever touch the tools
  the filter shows: checking a toolkit under an active filter selects
  exactly the visible subset (the "N tools" count reads that subset
  too), never the rows the search hides. Filtering is display-only
  beyond that: selections live in the form state, so a row hidden by
  the search keeps its slot in the payload. Toolkits render in
  alphabetical order and each toolkit's tools alphabetically within it
  (`groupToolsByToolkit`), regardless of the upstream allowlist's
  append order.
- **No tools cap, with an info note:** tools are uncapped (a 10-tool
  cap made large toolkits impossible to add — the user's agent, their
  keys, their budget). A small ⓘ icon on the Tools header carries a
  hover tooltip explaining that many tools increase the context sent
  with every run (slower responses, higher cost). The connectors cap
  stays at 10.
- **Disabled state:** when `GET /api/models` or `GET /api/tools` fails
  because the platform is unreachable, the form renders a notice banner
  and disables submit — the definition would be validated against a
  stale palette otherwise.
- **Empty ≠ unreachable:** the platform catalogs are **empty by default**
  — the AgentOS exposes nothing until the platform admin enables
  providers/toolkits on the Models / Tools admin tabs, so a
  reachable-but-empty catalog is a *configuration* state with its own
  copy ("The agent builder has no tools yet — a platform admin can
  enable them on the Tools tab."), never the error banner. Create stays disabled
  while the model catalog is empty (the model field is required); edit
  is unaffected — the model is only sent when it changes. Copy always
  says "the agent builder", never "your" — SaaS end users don't own the
  builder infrastructure, and possessives imply they do.
- **Edit mode:** prefills from the requirements snapshot, including the
  **current instructions** — the instructions are never stored locally;
  GET /api/agents/[id] reads them back from the AgentOS component config
  for builder agents (best-effort: an unreachable platform omits the
  field, and the blank-preserve PATCH contract keeps the stored value).
  Instructions are not a secret — the owner sees and tweaks them like
  every other field. Non-author/non-builder agents can't reach the edit
  form (the /agents table only renders Edit for the author; the backend
  403s the same).
- **Plan-cap 402:** the create route's `PLAN_AGENT_LIMIT` 402 opens the
  upgrade dialog for admins (checkout is org-admin gated) and shows the
  error + a pointer to their org admin for members.
- Creating an agent opens it in chat. In edit mode, **Save changes**
  stays visible while scrolling and confirms the save in place. **Open
  in chat** becomes available when the editor has no unsaved changes.
  Tools and connectors start collapsed and show selection counts.
- The chat sidebar's **Add agent** menu can open the create form. For
  builder agents the viewer authored, a pencil opens the edit form
  directly. The pencil is visible on the active agent and on touch
  devices, and appears on hover or keyboard focus on other editable rows.
  **Close editor** returns focus to the Agents list. **Back to chat**
  preserves the original conversation even after closing the editor.
  **Open in chat** resumes it when editing that conversation's agent.
- **`/admin`** (`app/admin/page.tsx`) — the platform admin page with
  **Catalog** (`/admin`), **Models** (`/admin?tab=models`), **Tools**
  (`/admin?tab=tools`), **MCP servers** (`/admin?tab=mcp-servers`), and
  **Users** (`/admin?tab=users`). The tabs scroll horizontally on narrow
  screens. Models and Tools
  render `components/platform-admin.tsx` in place with one shared Save. The
  active tab is URL state and the gate/loading branch is shared. The
  account menu's single Admin settings entry opens `/admin`; the builder's
  admin-only link opens the Models tab directly. See the section below.

## Knowledge — the service half (#233) + the run-time attach (#234)

Builder agents can own a knowledge corpus — uploaded files, pasted text,
URLs — embedded into pgvector. The service half is the MANAGEMENT half
(the `/platform/knowledge/*` routes tackui's server proxies with its
service token) and the dispatcher's RUN-TIME attach (a component's corpus
feeding its own agent's runs, below). The tackui-side proxy/server work
shipped in #235; the builder UI's Knowledge section and the run-gate 402
shipped in #236.

### Storage and isolation

All corpora live in ONE shared pgvector table, `public.builder_knowledge`
(the builder's `DATABASE_URL` Postgres, public schema — beside the catalog
tables; the vector extension is loaded lazily by the first table creation).
The content list rows (name/status/size/dates) live in agno's
`ai.agno_knowledge`. Each corpus is a named agno `Knowledge` instance, its
name the addressing key tackui supplies — an opaque string, attached
verbatim, never derived or shape-validated service-side (#373; legacy
corpora keep their `kb-<component_id>` names, knowledge bases carry their
`kb-<kb_id>` storage keys) — built with `isolate_vector_search=True`: agno stamps
`linked_to=<name>` into every chunk's metadata on insert and injects that
filter server-side into every search — callers cannot opt out, so corpus B's
search can never return corpus A's chunks. List and delete go through the
same instance and are scoped the same way.

Two mechanics close agno's shared-table gaps (pinned by
`tests/test_knowledge.py` — sync AND async search isolation, list scoping,
delete scoping across corpora):

- **The corpus stamp** — content ids are `generate_id(content_hash)` and the
  hash covers name/description/metadata/bytes but NOT the Knowledge
  instance's name. On a shared table, byte-identical uploads into two
  corpora would collide onto one id (the contents row's `linked_to` flips to
  the last writer), `skip_if_exists` would skip the second ingest, and
  `delete_by_content_id` (not `linked_to`-filtered) would strip the other
  corpus's vectors. The upload route stamps the corpus name into the
  upload's metadata before hashing, making ids corpus-unique and all three
  paths corpus-scoped by construction.
- **The payload digest** — the content hash feeds on the upload's
  filename and explicit name but NOT its bytes (agno's recipe), so a
  re-upload with the same name and filename but changed content would
  silently dedupe against the old document. The service builds
  `CorpusKnowledge`, a subclass whose `_build_content_hash` composes a
  `sha256(bytes)[:16]` digest after agno's base hash for every `file_data`
  upload (file or pasted text): same name + same filename + different
  bytes → distinct ids; identical bytes dedupe as before; the same bytes
  under different names stay separate. URL ingest keeps its recipe — its
  bytes are fetched server-side after the id is pinned, and the submitted
  URL is the identity (#260). The author-facing consequence: re-uploading
  a document or pasted text under the same name with edited content lands
  as a NEW entry with the same display name — the superseded row stays
  until deleted, so delete the old row to remove it from the corpus
  (dedupe still applies to byte-identical re-uploads). Applies to uploads
  from this release
  forward; knowledge shipped with no traffic, so no existing ids are
  affected (#307).
- **Fresh instances per call** — the Knowledge instance (and its embedder)
  is constructed per request, never shared or cached: the embedder carries a
  per-call API key, and a shared instance would race keys across concurrent
  requests. The cost is one vector-store round-trip per construction (the
  probe that creates the table on first use); accepted deliberately. The
  first-use probe is a check-then-create, so two concurrent first-use
  constructions on a fresh deployment can race, and the loser's DDL fails
  in one of two flavors: the duplicate-table server error (42P07) when the
  winner's DDL already committed, or — when the two DDLs overlap — a
  unique violation on a catalog unique (name, namespace) index (23505; on
  pg16 the loser's row type in pg_type collides first,
  `pg_type_typname_nsp_index`, and the concurrent `CREATE EXTENSION`
  dies on `pg_extension_name_index`). The build layer absorbs those
  provably-benign name conflicts with a single retry (the winner created
  the object) and lets every other failure — including any data-level
  unique violation — propagate to the degrade paths. A management route
  answers any construction failure as a clean 503, mirroring the
  dispatcher's strip+warn posture on the run path.

Uploads land in the shared bucket (`user_id` NULL): pgvector's user scope
matches `user_id = X OR user_id IS NULL`, so every scoped runner's search
retrieves the org corpus. An unscoped search (`user_id=None`) sees
everything — agno's documented semantic; per-user overlays at run time are
a follow-up concern.

### Embeddings — BYOK, no platform fallback

- The embedding KEY is the creator's own, passed per upload as the required
  `embedding_key` form field. It is used for the embedding calls only —
  never persisted, never logged (nothing in the knowledge API logs a request
  body or form value). A missing key is a clean 400; there is deliberately
  no env-key fallback (no silent platform-key spend).
- The embedding MODEL is platform infrastructure, fixed per deployment by
  `KNOWLEDGE_EMBEDDER` (`<provider>:<model>`, default
  `openai:text-embedding-3-small`; v1 provider: OpenAI only). The vector
  column's dimensions are typed at first table creation, so rotating the
  model after content exists requires re-uploading it.
- A malformed `KNOWLEDGE_EMBEDDER` fails AT USE TIME (clean 503,
  operator-readable, never echoing the configured value) — knowledge is
  optional infrastructure and must not take boot down. Unset falls back to
  the default.

### Routes (admin/service-token scope only)

Anonymous 401, valid `app:user` token 403 (the scope mappings' `METHOD /*`
catch-alls; the inventory is pinned in `tests/test_auth_lockdown.py`):

| Route | Behavior |
| --- | --- |
| `GET /platform/knowledge/config` | `{enabled, provider, model}` — never errors; a disabled answer adds `reason`, a generic client-safe classification (`unreachable` / `extension-missing` / `extension-not-installable` / `embedder-unavailable` / `embedder-misconfigured` — that last one with empty provider/model), so tackui distinguishes "knowledge off" (and why) from "service unreachable"; an enabled answer carries no `reason` |
| `GET /platform/knowledge/{component_id}` | `[{"id","name","description","status","statusMessage","size","createdAt","updatedAt"}]` — epoch seconds; `description`/`statusMessage` null when absent; failed/processing rows included (status chips); unknown corpus = `[]` (component existence is tackui's truth to gate) |
| `POST /platform/knowledge/{component_id}/content` | Multipart: exactly one of `file`/`text_content`/`url` + required `embedding_key` + optional `name`/`chunk_size`/`chunk_overlap`; `202 {id, name, status: "processing"}`; a changed-bytes file/text re-upload under the same display name lands as a second row (#307 — delete the superseded one; URL ingest keeps its URL identity — see #337); processing runs as a background task OFF the event loop (agno's PDF/DOCX parsing must not stall concurrently streaming runs). URL uploads are https-only, single-page, hardened-transport only (#251 — see the validation list below) |
| `DELETE /platform/knowledge/{component_id}/content/{content_id}` | Idempotent (`{ok: true}` on unknown ids); a foreign-corpus id is 404 |
| `DELETE /platform/knowledge/{component_id}` | Deletes the ENTIRE corpus (every content row + vectors) — the KB delete cascade's service-side step; idempotent the same way (unknown/empty corpus = `{ok: true}`); a 503 means rows were kept as retry anchors. Detach NEVER calls this — a corpus survives its agents' detaches; only the KB's own deletion removes it |
| `POST /platform/knowledge/copy` | Body `{source, target, dedupe?}`: copies every contents + vector row of `source` into `target` in ONE transaction — zero embedding calls; rows copy verbatim except identity, `linked_to`, and the contents rows' corpus stamp (the shared tables' content-hash PKs forbid verbatim ids; the copy re-derives them per target). `source == target` 422; missing `source` 404 (a corpus exists only as its rows); existing `target` 409 in the plain mode; DB failure 503 with nothing written. Response `{"target", "copied", "dropped"}` — `copied` = vector rows moved; `dropped` = source-side orphan vector rows skipped (chunks whose `content_id` matches no contents row — reported, never synthesized; pathological sources only, the service's own writes can't produce them) (#420). `dedupe: true` (#436) is the builder-sync MERGE: `target` is the INSTALLER's existing corpus (allowed to exist — even an empty-slot name), rows whose derived identity (the same `_copied_identity` derivation the install copy ran) is already present skip by the target contents id OR the vector `content_hash`, adds-only (nothing in the target is ever removed), `dropped` stays the exact orphan count (the deduped rows are subtracted separately); the same advisory lock + enforced REPEATABLE READ discipline — the dedupe probes are the merge transaction's first, post-grant reads. The embedder contracts are NOT verified service-side (vector rows carry no model stamp — the web sync route gates the embedder contracts — known AND matching — before calling). Deploy lockstep: an old service ignores the field and runs the plain copy (existing-target 409) |

Upload validation is fail-closed at the route: no/|>1 sources, missing or
blank `embedding_key`, unsupported format (allowlist
`.pdf .csv .xlsx .xls .docx .pptx .json .md .txt` — the 400 lists the
formats; agno's own fallback would ingest garbage chunks from unknown
extensions), an upload over 10 MB, a `name` over 300 characters (the cap
applies post-derivation too: a multipart filename or the URL derives the
display name when no explicit `name` is sent — #265 — and the raw
multipart filename / URL feeding the content hash is bounded by the same
400-rejection even when an explicit short `name` masks it (#287); a 400, not a
silent truncate, because the content hash feeds on the name and
truncation would rewrite the dedupe identity), a
non-absolute/non-`http(s)` URL (shape
only — the SSRF decision is tackui's client-side guard plus the fetch
transport's per-hop check), a non-https URL (#251 — the fetch transport
pins every redirect to the submitted origin, scheme included, so an
`http://` submission that redirects to `https://` could never be
fetched), a sitemap-shaped URL (#251 — detected with agno's own
`is_sitemap_url` predicate; a sitemap means a site crawl, the opposite
of the one-page ingest decision #260), a document-format URL (#251 —
the hardened page reader fetches pages, not documents; download the
file and use the file upload), invalid chunk
params (`chunk_overlap < chunk_size`), and chunk params on a URL upload
(#269 — the URL reader owns its chunking, so the values could never
apply; a 400 beats a silent
ignore) are all 400s — and URL ingest answers a clean 503 when the
hardened reader cannot even be constructed (a stripped install), never
a silent factory-default fetch. Error precedence (#306) is request-shape
first for the whole family, on healthy and stripped installs alike: the
name/raw-input caps (#265/#287) and the chunk-params-on-URL refusal (#269)
run before the hardened reader is constructed, so an invalid request
answers the same 400 whether the install is healthy or stripped; the
reader's 503 fires only once the request itself is valid.

**URL ingest rides one hardened transport (#251).** The upload attaches
`WebsiteReader(max_links=1, public_only=True)` to the Content, which
routes agno's read through its `public_fetch` module instead of the raw
`follow_redirects=True` crawl loop: DNS is resolved fresh at every hop
and EVERY answer must be a global address (fail-closed — covers
loopback/RFC1918/link-local/CGNAT/TEST-NET and IPv4-mapped forms
wholesale); the connection pins
the validated IP while Host/SNI carry the hostname (DNS rebinding
between check and connect is dead); redirects must stay on the
submitted origin (scheme + host + port tuple equality), capped at 4
requests (3 followed redirects); the body is capped at 4 MB, identity
content-encoding is required, userinfo URLs and non-standard ports are
rejected, and the whole fetch has a 30s deadline. One known upstream gap
is tracked, not hidden (#297): RFC 6052 NAT64 embeddings (`64:ff9b::/96`)
classify as global under Python 3.12's `ipaddress` — tackui's own
route-time guard (`isPrivateV6` in `lib/net/safe-fetch.ts`) now decodes
the form and classifies the embedded IPv4, but agno's Python transport
still inherits the CPython gap (tracked upstream — exploitability
depends on the deployment's NAT64 topology). Every `::ffff:`
IPv4-mapped form behaves correctly. The RFC 8215 local-use prefix is
handled differently (#303): `64:ff9b:1::/48`-based forms are
blanket-blocked rather than decoded — the prefix is local-use by
definition, so no legitimate public-bound traffic can use it — while
decode-and-classify applies only to the well-known `64:ff9b::/96`. The background task
runs agno's ASYNC load path (`_aload_content` → `async_read` →
`afetch_public_page`); the sync `read` twin carries the same
`public_only` gate. `max_links=1` is moot on this path (one page is
structural) but stays pinned against a future `public_only` flip — the
#260 one-page rationale. YouTube URLs ride the same reader (agno's
`YouTubeReader` is never selected on this path — its transcript library
targets fixed YouTube endpoints and is not part of this service's
ingest).

### Deployment note

Knowledge storage uses the same Agno Postgres engine factory as component
and session storage. Standard `postgres://` and `postgresql://` DSNs
use Psycopg 3 and pooled connections are checked before reuse.

The builder's Postgres must be a pgvector image (`pgvector/pgvector:pg16` in
both compose stacks, and in the test suite's testcontainer): plain Postgres
has no vector extension to load, and the capability probe reads
`pg_available_extensions` — a plain-Postgres deployment answers
`enabled: false` rather than failing uploads.

The connecting role needs more than a pgvector image (#257): the extension
must already be installed, or the role must hold the privilege to install
it. The probe proves installability per capability request — it attempts
`CREATE EXTENSION IF NOT EXISTS vector` and rolls the transaction back
(already installed it is a no-op needing no privilege; a GET never persists
DDL — the lazy first-use install keeps that job) — so a self-hosted
non-superuser role answers `enabled: false` with the
`extension-not-installable` reason instead of enabled-then-every-route-503s.
A construction that still hits the privilege wall (a probe/privilege race,
or a run sliding past a stale capability answer) surfaces an actionable 503
on the management routes and a run-without-retrieval degrade on the run
path.

### Run-time attach — the dispatcher (#234)

A stored config references its corpus **by name**:
`"knowledge": {"name": "<storage_key>"}` — an opaque string tackui writes at
attach time by resolving the knowledge base's row to its storage key (legacy
corpora keep their `kb-<component_id>` keys, so existing refs resolve
unchanged — see the lifecycle rules in the tackui-half seam notes).
Left in place, agno's rehydration resolves the name through the registry —
and this service registers NO knowledge instances (they are per-run,
key-carrying objects, the same rule as keyed toolkits) — so agno logs
`Knowledge '<name>' not found in registry, skipping` and the run proceeds
**silently without knowledge**. The dispatcher refuses that posture
(`dispatcher.plan_per_run_knowledge`, mirroring `plan_per_run_tools`):

- **Strip before rehydrate** — the `knowledge` key is removed from the
  stored config before `Agent.from_dict` (agno's registry lookup never
  happens; the fail-open skip is unreachable), and the fresh Knowledge
  instance is attached to the rehydrated agent afterwards
  (`agent.knowledge` — agno builds its knowledge search tool from that
  attribute per run; `search_knowledge` stays agno's default True — agentic
  retrieval, not prompt injection: `add_knowledge_to_context` stays
  untouched).
- **Per-run key, deps-only (BYOK-only)** — the attach builds a FRESH
  Knowledge instance per run with the runner's embedding key, resolved from
  that run's dependencies (`<provider>_api_key`, v1 `openai_api_key`)
  through the shared `resolve_from_deps` funnel with deliberately NO env
  fallback — the platform's `OPENAI_API_KEY` is the platform's key and must
  never embed for a member run. Two concurrent runs on one agent each get
  their own instance (a shared one would race embedder keys). The
  vector-store DSN is the same `app.state.db_url` the knowledge routes
  resolve, threaded from the run route into
  `build_agent_for_run(..., db_url=...)`; the construction rides the same
  off-loop `anyio.to_thread` hop as the rest of agent construction.
- **Degradation is strip + warn, run without retrieval** — a run arriving
  without the key, a misconfigured `KNOWLEDGE_EMBEDDER`, or an unreachable
  vector store all degrade the same way: strip, warn naming the component,
  run without retrieval. A management route 503s on these conditions
  because it cannot do its job at all; a run can always do its job without
  retrieval. tackui's pre-run gate (its issue adds the knowledge 402) is
  the primary guard — the service-side strip is belt-and-braces for runs
  that slip past it.
- **The stored name IS the corpus name** — attached verbatim, never
  derived, rewritten, or shape-validated (#373): the corpus was uploaded
  and `linked_to`-stamped under exactly this string, so addressing anything
  else would land on an empty (or foreign) corpus. There is no derivation
  and no drift concept: a name not matching the legacy
  `kb-<component_id>` shape is a legitimate KB-scoped storage key, not an
  anomaly — it attaches silently.

Pinned by `tests/test_dispatcher_knowledge.py`: the fake
`build_knowledge_for` seam for the key/strip/name decisions (with an
`Agent.from_dict` spy making the strip observable), plus a real-retrieval
test proving the attached instance searches the corpus the uploads landed
in (FakeEmbedder at the provider seam, the pgvector testcontainer).

### The tackui half (#235 — this repo's routes and lifecycle)

The tackui side owns everything user-facing around this store. The server
half shipped in #235; the builder UI's Knowledge section and the run-gate
402 shipped in #236.

- **Knowledge clients (`lib/agents/builder.ts`)** — the four service calls
  ride the shared `agentosRequest` (fresh service token, sanitized
  `AgentosError`): `fetchKnowledgeConfig` (the capability signal — a 404
  degrades to `{enabled: false, unsupported: true}`, so a service that
  predates knowledge reads as unsupported, NOT unreachable; a transport
  failure still throws; an `enabled` answer naming no embedder is
  rejected as a malformed payload — 502 — instead of poisoning the
  attach write with a snapshot that can't parse; in the credentials
  catalog BOTH failures degrade the knowledge extension independently —
  the models/tools catalog stays live and every provider stays saveable,
  only the knowledge row is absent until the signal recovers),
  `fetchKnowledgeList` (camelCase rows, zod-validated),
  `uploadKnowledgeContent` (multipart), `deleteKnowledgeContent` (idempotent).
  `agentosRequest` grew a FormData branch: a form body passes through
  UNTOUCHED with no Content-Type header (fetch derives the multipart
  boundary) — never base64 a file into JSON — and a form body's 4xx/5xx
  responses skip detail extraction entirely (the ingest's body carries
  the embedding key; an echoing error body must not reach the logs). A
  form body's 4xx additionally throws the upload-specific copy — what to
  check in the file and settings, never a refresh/retry (#285, a
  permanent rejection must not pretend to be temporary); a 5xx keeps the
  try-again copy.
  The config ref names the corpus by its storage key — tackui resolves the
  knowledge base's row to that key and the service attaches it verbatim
  (#373), so ref and corpus agree without a by-construction derivation;
  legacy corpora keep their `kb-<component_id>` keys, so existing refs
  resolve unchanged.
- **Proxy routes — the agent-addressed curation surface, DELETED (#376)** —
  `app/api/agents/[id]/knowledge/` once carried GET (list) + POST (upload)
  + `[contentId]` DELETE, the #235 corpus-curation proxies (uploads and
  deletes never published a config — pointing an agent at a KB was already
  the explicit attachment route below). With the KB registry directly
  addressable (#374) the builder form curates the ATTACHED KB through the
  KB's OWN routes (`app/api/kb/[id]/content` — see the KB-addressed routes
  bullet below), and the agent-addressed twins were removed wholesale:
  the routes, their tests, and the `resolveAgentCorpusName` corpus-address
  resolution they existed to feed. The cheap curation gates those routes
  pioneered (content-length cap before buffering, exactly-one-of, the
  format allowlist, the 10 MB cap, URL shape + https-only +
  `assertSafeUrl`, chunk params as integers with `overlap < size`, URL
  rejects chunks #269) live UNCHANGED on the KB content routes (which ride
  the same dedicated `knowledgeMutate` bucket — 20/min, corpus curation
  legitimately bursts with multi-file drops).
  The capability signal keeps its own two read-only proxies, neither
  author-gated and both in the
  `agentRead` bucket: `app/api/agents/[id]/knowledge/config/route.ts`
  (the edit-mode section's URL — the `[id]` is deliberately unread, the
  capability is deployment-wide) and the deployment-level
  `app/api/knowledge/config/route.ts` (#282 — the same proxy minus the
  dynamic segment, for create mode, which has no agent id
  to address).
- **Explicit attachment (`app/api/agents/[id]/knowledge/attachment/route.ts`
  + `lib/agents/kb-attachment.ts`, #375)** — pointing a builder agent at a
  KB is a first-class agent edit, not a side effect of document curation:
  `PUT` attaches the KB named by the body's `kbId` (or switches in ONE
  publish when the agent is attached to a different KB), `DELETE` detaches,
  and `GET` (#376) answers `{kb: <KbEntry|null>, canCurate: boolean}` —
  the edit page's attachment read, so the form's picker and live view
  learn the attachment from the ref's own truth, with the viewer's
  curation bit derived from the same membership logic `resolveCuratedKb`
  gates on (200 for an unattached agent — "none" is an
  ANSWER, not a miss; a dangling ref whose KB row is gone also reads
  `{kb: null, canCurate: false}`, and the picker's attach converges it; a config-read
  failure maps through `agentosErrorResponse` and NEVER renders as
  "unattached" — fail-closed, the same posture as the capability signal).
  PUT/DELETE authz = the agent's author (the builder PATCH semantics — 403
  anyone-but-author, no admin override); rate limits ride the builder
  PATCH's `agentMutate` bucket (an agent edit, not corpus work). The
  publish machinery (`publishKnowledgeRefDiff`) reuses the builder PATCH
  flow's ordering: current config read → diff → local snapshot write →
  guarded `updateAgentosConfig(current_version)` publish → compensating
  local revert on failure (a 409 is the "just updated by someone else —
  reload" copy). The ref is the KB row's `storage_key`, attached VERBATIM
  — never derived from the component id (a derivation would re-point the
  agent at a corpus its KB row doesn't name). The snapshot freezes
  `knowledge: {provider, model}` from ONE capability-signal read per
  attach; a knowledge-disabled deployment refuses with 400. The embedder
  contract does NOT change on a switch — the embedder is deployment-wide
  (`KNOWLEDGE_EMBEDDER`), so switching KBs swaps the corpus, never the
  contract. No-op semantics are exact: a re-attach of the
  currently-attached KB (and a detach of a ref-less config) publishes
  nothing. Attachment is STABLE: an empty attached KB stays attached (the
  run gate still demands the embedding key; retrieval returns nothing
  until documents land), and detach never deletes — the KB row and its
  corpus survive, reattachable by any agent. The delete-the-docs reflex
  of the old lifecycle is gone: removing a KB from an agent never removes
  documents. Atomicity vs the KB delete cascade: PUT takes the target
  KB's attachment lock (`kbAttachmentLockKey` —
  `knowledge_base:<org_id>:<storage_key>`, `withKeyedLock`, bounded
  waits) across the KB re-verify (a cascade may have deleted the row
  while the request waited → 404) and the publish, so a ref can never
  land on a corpus the cascade is deleting; the cascade holds the same
  lock across its scan → detach → delete. A bounded-wait lock failure
  surfaces as a 503 "please try again". Detach addresses no KB, so it
  races the world at the publish's CAS guard like every other agent edit.
- **KB-addressed routes (`app/api/kb/`, #374)** — the KB registry
  (migration 0018) becomes directly addressable: `GET/POST /api/kb`
  (org list / create), `GET/PATCH/DELETE /api/kb/[id]` (detail = KB row
  + corpus doc list + the used-by list — the config-ref scan mapped to
  `{id, name}` per agent, so the KB page's delete-confirm dialog can
  list every attached agent; rename; delete), and the content twins
  `GET/POST /api/kb/[id]/content` +
  `DELETE /api/kb/[id]/content/[contentId]` —
  the agent-addressed curation surface's logic verbatim, addressed by
  the KB row's `storage_key` (resolved by the store; routes never
  derive it). Authz (the batch's pinned matrix): reads = any org
  member; curate/rename/delete = the KB owner + org admins
  (`canManageAgents`'s set — platform admins and org owners/admins);
  403 for any other authenticated member; 404 for missing or
  foreign-org rows (no existence oracle). KB DELETE is the ALL-OR-NOTHING
  detach cascade (#375 — `cascadeDeleteKnowledgeBase` in
  `lib/agents/kb-attachment.ts`): inside the KB's attachment lock, every
  builder agent whose CONFIG names the `storage_key` is detached first
  (the ref-truth scan, then a ref-less publish per agent — ANY failed
  publish aborts the whole deletion; already-published agents stay
  detached, which is safe and converges: the retry's scan no longer finds
  them), then the corpus is deleted service-side (the new
  `DELETE /platform/knowledge/{name}` route), then the row. The interim
  check-then-act 409 guard is gone — it had no lock, so a concurrent
  attach could re-reference the corpus between its scan and the delete.
  A concurrent agent-edit 409 during the cascade surfaces as 409 with
  delete-flavored copy ("retry the deletion"); a bounded-wait lock
  failure as a 503. The used-by LIST on the detail GET rides the
  ref-truth scan (`listKbUsedBy`) in its DETAIL scope, narrowed to
  knowledge-enabled builder agents — every candidate whose current
  config's `knowledge.name` equals the storage key — while the
  cascade's scan drops the narrowing (#382): every builder agent with a
  remote id is a candidate, because the detach crash window
  (contract-less local + ref-in-config) is exactly the state a delete
  must not strand. A failed config read PROPAGATES in both scopes
  (fail-closed: the usage answer must not understate, and the cascade
  must not run on an unreadable answer). The full subsystem doc — the
  entity, the authz matrix, the lifecycle, the migration/backfill, the
  route map, and the `/knowledge` management page — is
  docs/knowledge-bases.md. The content routes
  carry the agent-addressed gates verbatim (content-length pre-parse
  gate, 10 MB cap, format allowlist, exactly-one-of file/text/url,
  https-only + `assertSafeUrl` for URL uploads, chunk params with
  `overlap < size`, URL + chunk refused at the first gate) and the same
  embedding-key contract — the ACTOR's saved key for the
  capability-named provider (the curator executing the upload), riding
  the multipart body only. They are pure corpus curation: NO
  attach/detach runs behind them — pointing an agent's config at a KB
  is the explicit attachment route. Rate limits:
  reads ride `agentRead`, content mutations `knowledgeMutate`, KB
  create/rename/delete a dedicated `kbMutate` (20/min).
- **The embedding key is the author's saved key for the provider the
  capability signal names, resolved server-side** — the route reads
  `GET /platform/knowledge/config` and resolves the key with the run gate's
  dep-key math (`<provider>_api_key` → vendor via `providerForDepKey`, field
  via `fieldForDepKey`; v1: `openai` / `openai_api_key` — #254). A signal
  that names no provider (knowledge off / an unsupported deployment / a
  misconfigured `KNOWLEDGE_EMBEDDER`) keeps the pre-capability OpenAI slot —
  no embedder exists to be provider-correct about, and those uploads fail
  downstream (the service's own gates)
  regardless of which slot was read. An author without the named provider's
  key cannot upload: 400 with copy naming that provider and pointing at the
  API-keys page. The key rides in the multipart body ONLY — never in a
  response, a log line, or an error detail (the ingest's error path skips
  upstream-detail extraction entirely, so even a service echoing form input
  in validation errors can't leak it). The credentials catalog grows an
  entry for the embedding provider
  when knowledge is enabled and no model carries it (otherwise the key could
  never be saved — dead knowledge).
- **Where the lifecycle USED to live (`app/api/agents/[id]/knowledge/lifecycle.ts`)** —
  the pre-#375 lifecycle made the stored config reference the corpus while
  ≥1 doc existed: the first upload published a config WITH the ref, deleting
  the last doc published WITHOUT it, guarded by a best-effort post-delete
  corpus-list read that a background-ingest race could outfox. That
  `ref ⇔ docs` invariant and its machinery (`ensureKnowledgeAttached`,
  `maybeDetachKnowledge`, `withoutKnowledge`) are DELETED — attachment is
  the explicit route above, and curation routes never publish. What
  remains in `lifecycle.ts` is `resolveCuratedAgent` alone (the author
  gate the attachment route's PUT/DELETE/GET share) — `resolveAgentCorpusName`,
  the agent-addressed curation routes' corpus-address resolution, died
  with those routes (#376); the KB content routes resolve the corpus
  through the KB store instead.
- **Config-publishing PATCHes preserve the ref** — the builder PATCH route
  reads the current config on every config-publishing PATCH and carries
  the knowledge ref through VERBATIM (#375: the ref lives ONLY in the
  stored config — the snapshot carries the contract, never the corpus
  name — so preserving it means reading it, not deriving it; a derivation
  from the component id would re-point the agent at a corpus its KB row
  doesn't name). The snapshot keeps its contract exactly while the ref is
  present; a config that no longer carries the ref drops the snapshot's
  contract (one consistent detach); the crash-window divergence (a ref
  with no local contract — the snapshot write landed, the publish didn't)
  keeps the ref AND re-freezes the contract from the capability signal so
  the run gate regains its key demand. The 409 revert re-derives from the
  platform's current config with the same rules. If that re-freeze's
  capability signal reads disabled, the ref is kept with no contract —
  the degenerate state: the run gate demands no embedding key and the
  run executes with no retrieval until a re-attach (which refuses while
  the deployment has knowledge off) or the signal's restoration.
- **Snapshot field** — `AgentRequirements.knowledge?: {provider, model}`,
  optional WITHOUT a default in `requirementsSchema` (absent stays absent —
  the run gate reads PRESENCE as "this agent embeds with the author's key");
  the store round-trips it both directions (pinned in tests).
- **Run gate (#236)** — `checkBuilderRunGate`'s gate phase reads the
  snapshot's `knowledge.provider` and demands the embedding key exactly the
  way the dispatcher resolves it: the dep key is
  `<provider>_api_key` (dispatcher.py's
  `resolve_from_deps(deps, f"{embedder_cfg.provider}_api_key")`, deps-only —
  no platform-env fallback), so the gate delivers
  `{description: "openai_api_key", value: <saved key>}` as a run context
  item and reserves the dep key against client-sent context. BYOK-only:
  embedding spend rides the runner's own key, so `platformKeyRun` stays
  false and the (dormant) quota phase never fires. Dedupe against the model
  demand: when the model already demanded the SAME dep key (an OpenAI model
  + OpenAI knowledge), one blocker line covers both — the aggregated 402
  never shows the identical remedy twice. When the dep keys differ (an
  OpenRouter model + OpenAI knowledge), delivery is per-need: BOTH keys
  ride the run, and the knowledge demand gets its own
  `This agent uses knowledge — add your own <Provider> key to run it.`
  line. A final by-description dedupe over the delivered context items
  (#255) makes single delivery structural rather than pairwise: whatever
  demanded a dep key — the model, the knowledge contract, or a tool
  contract — exactly one item rides the run (the first delivery
  survives, matching the model-wins convention above). Without knowledge
  in the snapshot the check is a passthrough.
- **The builder form's Knowledge base picker** stages attachments with
  the rest of the settings. Creating an agent includes the selected KB
  in the initial config. In edit mode, **Save changes** applies attach,
  switch, or detach in the same guarded config publish as other edits.
  The builder PATCH accepts `knowledgeBase: {id, expectedId}`. A null
  `id` detaches, a null `expectedId` means the viewer reviewed an
  unattached agent, and an omitted field preserves the saved attachment.
  The route holds the target corpus lock through save and rejects a
  concurrently changed attachment with `KNOWLEDGE_ATTACHMENT_CHANGED`.
  **Check current attachment** refreshes the saved reference while
  keeping the unsaved selection and the rest of the draft. When only
  the attachment changes, the builder preserves untouched model and
  tool definitions in the stored config.
- The document count and **Manage documents** link follow the picker's
  selection before save. The link opens that base on `/knowledge` in a
  separate tab. Members without curation access see **View documents**.
  The count refreshes when focus returns to the editor and while
  documents are processing. Changing the selection cancels the old
  summary request. The editor also shows the embedding key requirement
  without repeating the same missing-key notice from the model field.

## Not in Phase 1

- **The platform-key free tier** — dormant: the tier flags,
  `platformFallback`, and the daily platform-key quota machinery all
  stay wired (snapshot fields, quota route wiring, plan limits).
  **Free via OpenRouter** has its own deployment setting and run quota.
- **Knowledge — the knowledge phase is complete** — the service's
  management routes shipped (#233), the dispatcher's run-time attach
  shipped (#234), the tackui server half shipped (#235): the knowledge
  clients, the author-gated attachment lifecycle, the
  `requirementsSchema.knowledge` snapshot field, and the
  credentials-catalog extension (the agent-addressed curation proxies
  #235 also shipped were retired by #376 — curation addresses the KB
  directly). The builder UI's Knowledge section and
  the run-gate 402 shipped (#236) — see the two #236 bullets in the
  Knowledge section above.
