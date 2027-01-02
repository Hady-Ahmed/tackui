# AGENTS.md

## Project Overview

Unified AG-UI frontend — a ChatGPT/Gemini-style chat application for custom agents
speaking the AG-UI protocol. Built on CopilotKit (the 1st-party AG-UI client) with
a pluggable agent registry so any AG-UI-compatible backend can be added with zero
UI code changes.

## Tech Stack

- **Framework:** Next.js 16 (App Router, TypeScript, Tailwind CSS v4)
- **AI Protocol:** AG-UI (Agent-User Interaction Protocol)
- **Client:** CopilotKit v1.62+ (`@copilotkit/react-core`, `@copilotkit/react-ui`)
- **Runtime:** CopilotKit Runtime v2 (`@copilotkit/runtime/v2`)
- **AG-UI Client SDK:** `@ag-ui/client` (for generic AG-UI HTTP agents)
- **Auth:** Better Auth (`better-auth`) — email/password, OAuth (Google/GitHub),
  OIDC SSO (`genericOAuth` plugin), admin roles (`admin` plugin)
- **Tool-result rendering:** `react-markdown` + `remark-gfm` (renders tool
  results as markdown; no raw HTML — safe by default against backend-supplied
  content)

## Commands

```bash
npm run dev          # Start dev server (http://localhost:3000)
npm run build        # Production build
npm run start        # Start production server
npm run lint         # ESLint
npm run test         # Run tests (vitest)
npm run test:watch   # Run tests in watch mode
npm run create-admin # Create/promote an admin user (npm run create-admin <email> <password> [name])
```

Type checking: `npx tsc --noEmit` — not wired into `npm run build` for speed;
run it before pushing. CI runs lint + tsc + test on every PR.

**Env changes require dev server restart** — Next.js reads `.env.local` at
boot and does not hot-reload env vars. Module-level consts in `proxy.ts`,
`lib/auth/auth.ts`, and `lib/net/safe-fetch.ts` are evaluated once at boot.

## Testing conventions

When adding new functionality, add tests alongside it. The suite uses
[vitest](https://vitest.dev) with an in-memory Postgres emulator (`pg-mem`) —
no Docker required, no cleanup between runs (see `vitest.config.mjs`).

- **API routes** — test each exported handler (`GET`, `POST`, `PATCH`,
  `DELETE`) for success, not-found, and validation-failure cases. Construct
  `Request` objects directly and assert on `res.status` + `await res.json()`.
  Use `beforeEach` to clear the DB via the store's public API.
- **Store / library functions** — unit-test each exported function. Cover
  happy paths, edge cases (missing records, duplicates), and zod validation
  rejections.
- **Components** — for effect/wiring coverage the unit layer can't reach,
  use `@testing-library/react` in a `*.test.tsx` file next to the
  component, with `// @vitest-environment jsdom` as its FIRST line (the
  suite stays node by default; only component files opt in). Mock the
  page-data hooks at the module boundary (`vi.mock`), and call
  `cleanup()` in `afterEach` — vitest's `globals: false` disables RTL's
  auto-cleanup. Template: `components/builder/builder-form.test.tsx`.
- **Test files** — place `*.test.ts` next to the file under test (e.g.
  `lib/agents/agent-store.test.ts`, `app/api/agents/route.test.ts`).
- **External calls** — mock with `vi.stubGlobal` (e.g. `fetch` in
  `/api/agents/reachability-probe` tests) or `vi.mock(...)` for module-level
  mocks. Restore in `afterEach`.
- **No production code changes for testability** — the in-memory pg-mem
  emulator + vitest's `isolate: true` handle DB isolation without needing
  test-only exports. pg-mem doesn't support `WITH RECURSIVE` CTEs,
  cross-statement `ROLLBACK`, or pg_catalog index metadata — the tests
  that need those (`pg-runner.test.ts` connect() suite, the
  `withTransaction` rollback test, the migration index test) run against
  a real Postgres via `@testcontainers/postgresql` (`lib/db/
  test-postgres.ts`; Docker required — they SKIP with a console note when
  the daemon is down (local only: on CI a probe failure fails the job —
  a skip must never mask a broken probe), so a Docker-less local
  environment stays green).
- **Testcontainer reaping** — there is NO explicit `container.stop()`
  wiring; the per-file Postgres containers and the ryuk reaper are
  reaped by ryuk itself when the vitest process exits (it waits its
  10s reconnection timeout after the socket drops, then stops the
  session's containers serially). Expect `docker ps` to stay dirty
  ~10–45s after a suite run (reconnection wait plus a few seconds per
  container) — that's the grace window firing late, not a leak;
  dirty past the window is a bug. Watch mode holds containers until
  the process exits, by design. The one edge ryuk cannot cover is a
  hard kill that takes the reaper down with the process group:
  `lib/db/test-postgres.ts` therefore runs a bounded, logged,
  non-fatal sweep before starting its container. Each container
  carries the creating process's pid + start token
  (`tackui.test-pid`, `tackui.test-pid-start`), and the sweep removes
  a Postgres testcontainer older than 1 hour only when that owner is
  provably dead — pid gone, or the pid was reused (start-token
  mismatch). A live owner protects its containers regardless of ryuk
  state. Where `/proc` is unavailable (macOS) the labels are absent;
  like pre-#585 containers and any host where the labels could not be
  read, those fall back to the running-ryuk rule (never removes a
  session with a running ryuk). Never non-testcontainers, never containers
  young enough for a parallel run to own. That threshold must stay
  well above the grace window. Don't tune `RYUK_*` timeouts or add
  stop wiring (#312).
- **Security-critical code** (`lib/auth`, `lib/billing`, `lib/net`,
  `lib/ratelimit`) — test the bypass attempt, not just the happy path.
- **E2E (Playwright)** — `npm run test:e2e` runs the Tier 1 smoke suite
  (`e2e/`) against the real built app: the standalone build, a throwaway
  Postgres container, and a mock AG-UI agent — only the model is faked.
  Harness details and conventions in `docs/e2e.md`. Unit tests stay the
  default; don't add E2E coverage for what a unit test can cover.

## Ground rules

- **Commits:** Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`,
  `chore:` with optional scope) — see CONTRIBUTING.md.
- **Issues, branches & PRs:** features get an issue → a `<issue#>-short-slug`
  branch → a PR that `Closes #N`. The full workflow lives in
  CONTRIBUTING.md ("Workflow: issue → branch → PR") — point there, don't
  duplicate it here.
- **Changelog:** notable changes (features, behavior changes, fixes, security
  work) get a bullet under `## [Unreleased]` in `CHANGELOG.md` in the same
  change that introduces them. Released sections are frozen history. Docs-only
  changes and routine chores are skipped. Entry-writing discipline lives in
  CONTRIBUTING.md.
- **Docs describe product behavior, never business strategy** — no
  marketing channels, no conversion/retention framing; design rationale in
  engineering terms.
- **Don't add `eslint-disable` / `@ts-ignore` / `@ts-expect-error` / `any` /
  bare `TODO` comments** — zero today; see CONTRIBUTING.md.
- When a change touches an area covered by `docs/`, update that doc in the
  same change (see the docs index at the bottom). A new subsystem gets its
  own `docs/<name>.md` + an entry in the index below in the same change.

## Gotchas — do not break these

- **CopilotKit v2 imports are split across subpaths:** import runtime from
  `@copilotkit/runtime/v2`, React components from `@copilotkit/react-core/v2`
  (NOT `@copilotkit/react-core` — that's the v1 root). `CopilotChat` comes
  from `@copilotkit/react-core/v2` (v2 version with `agentId`/`threadId`
  props), NOT from `@copilotkit/react-ui` (the v1 version without those
  props).
- **The chat shell is `h-dvh`, never `h-screen`** — on mobile Chromium
  `100vh` is the large viewport, so an `h-screen` shell grows past the visible
  area and the document scrolls, hiding the composer's bottom behind the
  browser chrome. The document must not scroll on `/app` (only the message
  thread does), and `app/layout.tsx` declares
  `interactiveWidget: "resizes-content"` so the composer stays above the
  on-screen keyboard instead of the page jumping to the top (#617/#618). See
  `docs/architecture.md` → "Mobile viewport and the composer".
- **The mobile composer compact-layout shim in `app/globals.css` is
  load-bearing** — CopilotKit's `ChatInput` forces its two-row `expanded`
  layout at ≤767px, which made an empty one-line composer ~114px tall. The
  `@media (max-width: 767px)` shim moves the add/textarea/send controls onto
  one row (~56px) and is pinned by `app/globals.test.ts` (#620). It only
  moves grid children; the textarea's auto-grow JS still owns height. Remove
  it only if CopilotKit stops forcing expanded on mobile, and check on a
  phone.
- **Enter-to-send is per-input-device, not per-width** — CopilotKit's
  `ChatInput` hard-codes "unshifted Enter sends" with no setting, so
  `ChatShell` passes `input={{ textArea: MobileAwareTextArea }}`
  (`components/mobile-aware-textarea.tsx`). On a coarse primary pointer it
  leaves Enter to the browser (newline); on a fine pointer it delegates, so
  desktop still sends and Shift+Enter is a newline everywhere. Don't drop the
  slot or replace it with a width check — a narrow desktop window must still
  send on Enter (#621). See `docs/architecture.md` → "Mobile viewport and
  the composer".
- **The `app/globals.css` Streamdown table shim is load-bearing** — Streamdown
  1.6.x (pinned transitively by CopilotKit) has an attribute bug that breaks
  chat-table layout, and the shim is the fix. Don't "clean it up" without
  first confirming the installed streamdown is past the bug. Full analysis:
  `docs/architecture.md` → "Chat markdown tables + the Streamdown attribute
  bug".
- **`"user"` is a reserved word in Postgres** — double-quote it in all raw
  SQL (`SELECT * FROM "user"`), including in Better Auth hook queries.
- **Better Auth `databaseHooks` run inside Better Auth's transaction** —
  writes in a hook MUST go through Better Auth's transaction-scoped
  adapter (`getCurrentAdapter(ctx.context.adapter)`), never the app's
  shared `query()` pool. A pool write cannot see the rows Better Auth's
  signup transaction created on its own connection — the first signup's
  `member.userId` FK check fails and rolls back the whole signup (#208).
  See `lib/auth/personal-org.ts`.
- **Agent `id` is server-generated** (12-char random hex) — never
  client-supplied, immutable after creation. The PK is composite `(id,
  org_id)`: the same id can exist in different orgs.
- **Agent `jwtSecret` is write-only** — accepted on POST/PATCH, never
  returned in GET responses (`PublicAgent.hasJwtSecret: boolean` for
  presence, `jwtSecretStatus` for the none/set/undecryptable tri-state).
  A blank submit on the edit form preserves the existing value. Row
  mapping is presence-only (`AgentEntry.jwtSecretStored`) — decrypt via
  `resolveAgentSecret()` only where the plaintext is consumed; the
  encryption-at-rest boundary lives entirely inside
  `lib/agents/agent-store.ts`.
- **SSRF guard on any endpoint-accepting route:** any route that takes a
  backend URL (agent create/edit, catalog templates, reachability probe — or
  any new one) must call `assertSafeUrl()` (`lib/net/safe-fetch.ts`) before
  persisting or fetching. Private IPs are blocked unless
  `ALLOW_PRIVATE_ENDPOINTS=true` (hard-locked ON under SaaS mode). The guard
  only fires on PATCH when `endpoint` is actually in the body.
  **Run-time fetch policy is per-origin** (lib/agents/registry.ts):
  manual/template-agent runs re-run the guard on every redirect hop via
  `fetchGuardedRedirects`; builder-agent runs to the platform are
  deliberately EXEMPT (operator infrastructure — the endpoint is
  recomputed from `AGENTOS_BASE_URL`, not tenant-supplied). "Completing"
  the guard coverage onto builder runs breaks every run under SaaS mode
  — see docs/security.md. Tenant-controlled fetches use the guarded
  dispatcher for the actual socket lookup. AgentOS applies the same rule
  to registry-resolved MCP URLs. Self-hosters intentionally using private
  MCP servers opt in on both services.
- **Rate-limit wiring on new routes:** every new route handler gets a
  per-user limit via `lib/ratelimit` (`checkUserLimit` / `acquireConcurrent`).
  Run-stream routes must exempt stop/connect paths — otherwise
  stopping a run at the concurrent cap 429s and runs become unstoppable. SSE
  response bodies must be wrapped with `wrapStreamWithRelease` so the
  concurrent counter decrements on close/error/cancel. Solo-mode bypass is
  centralized in the middleware — don't add per-route `AUTH_DISABLED` checks.
- **`withKeyedLock` waits are bounded** (`lib/db/keyed-lock.ts`): a
  same-key waiter times out after 30s (default) and the queue caps at
  32 waiters — contended calls reject with `KeyedLockUnavailableError`
  (`code` `KEYED_LOCK_UNAVAILABLE`), and callers holding the lock must
  surface it as retryable (routes map it to a 503 "please try again",
  never the generic 500). An operation that can legitimately exceed 30s
  under contention needs a larger per-call `waitTimeoutMs` (or
  `Infinity`).
- **Mission `running` is claim-only** — a generic `transitionMission` refuses
  `to: "running"` (`MISSION_CLAIM_REQUIRED`); only `claimDueMission` takes the
  lease, and `createMissionCycle` verifies the caller still holds a live lease
  before it spends budget. Never write `running` (or insert a cycle) by hand:
  recovery treats a lease-less running row as a crash, and the per-user
  concurrency cap cannot see it.
- **Knowledge-attached builder agents demand the embedding provider's key
  at run time** — the run gate 402s without it and delivers the saved key
  as the `<provider>_api_key` context item the dispatcher resolves the
  embedder from (deps-only; the gate's delivery and its 402 line both
  dedupe against the model's key demand when they need the same key). The
  demand only exists when `requirementsSchema` declares `knowledge` — the
  zod schema strips undeclared fields on EVERY write AND read (the
  round-trip test pins it), so removing the field silently drops the
  contract and the run gate never fires. See docs/agent-builder.md.
- **Reply citations are server-owned AG-UI events.** Accept them only
  from the Direct Chat or builder dispatcher. Keep them out of client
  run inputs and synchronous thread snapshots. Recheck current
  workspace access to the knowledge corpus on replay before returning
  a saved excerpt. See docs/architecture.md → "Reply citations".
- **Connection-backed toolkits are gated by `requirements.tools[].connection`,
  and the zod schema strips undeclared fields** — the marker travels
  discovery → `/api/tools` → `buildRequirements` → the agent snapshot → the
  run gate, all in the same change. The gate resolves each provider ONCE and
  asks that provider's adapter for its reserved dep keys; the Etsy adapter
  keeps emitting `etsy_keystring` / `etsy_shared_secret` /
  `etsy_access_token` / `etsy_shop_id` and the gate skips those tools in the
  generic credential loop. Removing the field silently disables the gate;
  `/credentials` must not offer a form for these toolkits (the OAuth flow
  owns them). Provider-specific behavior (consent URL, exchange, refresh,
  account lookup, app-form mapping, deps, UI copy) lives in
  `lib/integrations/providers/<provider>.ts` and is registered in
  `providers/index.ts` — don't add provider branches to the store, routes,
  broker, or connections page. See docs/connections.md.
- **Composio Apps use the runner’s verified account and the agent’s app
  selection.** Only the signed-in callback may save a connected account
  after Composio completes identity verification. An agent recipe carries
  app metadata only. The gate owns `composio_accounts`, and AgentOS checks
  its own stored selection against the signed run identity before it
  exposes actions. See [Apps](docs/apps.md).
- **AG-UI protocol spec:** https://docs.ag-ui.com — see
  [Events](https://docs.ag-ui.com/concepts/events),
  [Messages](https://docs.ag-ui.com/concepts/messages), and
  [Build a server](https://docs.ag-ui.com/quickstart/server) for the backend
  contract.
- **Next.js 16 has breaking changes vs prior versions** — read docs in
  `node_modules/next/dist/docs/` before modifying framework-level code.

## Where things live

- `lib/agents/` — agent store (zod-validated CRUD, pg.Pool-backed), registry
  factory (`getAgents`, per-request), `PostgresAgentRunner` (thread
  persistence + in-memory cache bridge)
- `lib/catalog/` — agent template store + install/usage logic
- `lib/integrations/` — provider-agnostic OAuth connection store, readiness
  resolver, token broker, and `providers/*` adapters (Etsy's HTTP/OAuth
  helpers live in `etsy/`)
- `lib/auth/` — Better Auth instance, request context (ALS), solo org
- `lib/billing/` — Stripe subscriptions (inert when billing off)
- `lib/plans/` — plan enforcement gates (short-circuit off SaaS mode)
- `lib/ratelimit/` — two-layer rate limiting (store, limits, middleware,
  stream-wrap)
- `lib/net/` — SSRF guard (`assertSafeUrl`)
- `lib/missions/` — mission store, state machine, wake/quiet-hours
  arithmetic, dossier memory, claim/lease scheduler
- `lib/db/` — shared pg.Pool + versioned SQL migrations (`migrations/*.sql`)
- `lib/tools/` — pure tool-render helpers
- `app/api/` — REST routes (agents, catalog, auth, billing, threads, org,
  health, copilotkit runtime)
- `components/` — chat shell, sidebar, account menu, dialogs, tool renders
- `agent-builder/` — the AgentOS service the agent builder runs on
  (Python/uv, own venv + `uv run pytest`; moved here from the old
  agent-warehouse monorepo — see `docs/agent-builder.md` and the
  `ci-python.yml` workflow, which runs on every main push for the Railway
  gate and on PRs that change the folder)
- `proxy.ts` — cookie gate + per-IP flood protection + rate limiting
- `docs/` — architecture deep-dives (index below)

## Deeper docs

Read the relevant doc before working in one of these areas — they carry the
full how-it-works detail this file deliberately omits:

- **`docs/architecture.md`** — request flow, runtime, conversation history
  contract, thread runner + cache bridge, Streamdown rendering, Sentry,
  extension points
- **`docs/data-sources.md`** — workspace database setup, attached source IDs, credential delivery, and bounded reads
- **`docs/sample-shop-demo.md`** — public demo route, guided Chat, synthetic query results, and simulated Mission approval
- **`docs/chat-attachments.md`** — composer upload flow, file limits, private
  storage, agent delivery, and attachment cleanup
- **`docs/agent-registry.md`** — agent CRUD + REST API, smoke tests, test connection,
  user identity forwarding, per-agent JWT auth, encryption at rest
- **`docs/agent-builder.md`** — the agent builder subsystem: AgentOS platform
  integration, builder create/update flows, run gate + per-run dependency
  delivery, BYOK credentials, connectors, platform-key quota
- **`docs/missions.md`** — the missions subsystem: schema, statuses/state
  machine, wake + quiet-hours arithmetic, dossier memory, claim/lease
  recovery
- **`docs/knowledge-bases.md`** — the knowledge-base subsystem: the entity +
  storage_key identity, the authz matrix, the explicit attach/detach lifecycle
  and the delete cascade, migration/backfill, the route map, the `/knowledge`
  management page
- **`docs/apps.md`** — Composio Apps catalog, personal sign-in, and per-agent action access
- **`docs/connections.md`** — per-user third-party OAuth connections (Etsy
  first): the BYO Seller App model, migration 0024, PKCE authorize/callback,
  the access-token broker, `requirements.tools[].connection` + run-gate
  blockers, the credentials-catalog exclusion, and the `/app/connections` UI
- **`docs/catalog.md`** — templates vs installed copies, install semantics,
  lifecycle/tombstones, run gates, monetization gates + copy policy
- **`docs/auth-and-orgs.md`** — Better Auth setup, access control, orgs,
  members, invitations, email verification
- **`docs/security.md`** — SSRF guard, security headers, rate limiting (both
  layers), concurrent cap + watchdog
- **`docs/saas-mode.md`** — SAAS_MODE/BILLING_ENABLED flags, Stripe billing,
  plan enforcement, marketing pages
- **`docs/e2e.md`** — the Playwright E2E smoke suite: the real-app harness
  (web-server lifecycle, seeding, mock agent), the 8 Tier 1 tests, locator
  discipline, and the breakage-test contract

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
