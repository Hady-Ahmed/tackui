# Security

The security model: SSRF guard, security headers, rate limiting, and the
related hardening details. Encryption-at-rest for agent JWT secrets is
covered in [agent-registry.md](./agent-registry.md#encryption-at-rest-for-agent-jwt-secrets);
auth internals in [auth-and-orgs.md](./auth-and-orgs.md).

Sentry telemetry uses outbound allowlists. Request bodies and headers, user
identity, raw provider text, breadcrumbs, and attached files are excluded
before SDK transport.

App action requests go only to Composio’s fixed HTTPS API. A signed run supplies the builder runner's or Mission owner's identity, the saved configuration limits the selected apps, and TackUI resolves each personal account from verified ownership. AgentOS filters Mission discovery results and rechecks the saved action permission and pinned version before dispatch. See [Apps](apps.md#run-boundary).

Workspace data sources use write-only credentials and a short-lived grant tied to the runner and AgentOS component. Tenant-supplied database hosts are checked at setup and again at the AgentOS socket. The shared query toolkit compiles bounded reads and relies on the database login's grants for data visibility. See [Data sources](data-sources.md#runtime-and-storage).

Larger query results and oversized SQL statements are saved with the signed workspace identity and the verified runner and conversation. TackUI resolves the actor from the session for each page, download, or rerun and refuses deleted conversations. AgentOS checks ownership and expiration before returning a saved result or SQL file. Page, CSV, and SQL responses are private and uncached. The internal AgentOS routes for reading results, rerunning queries, and downloading SQL require the service token. For a rerun, TackUI uses the original stored tool arguments, verifies the agent's current source attachment, and reloads the workspace credential. AgentOS checks shared rate, concurrency, and retention limits before opening a larger source read.

For an expired result, AgentOS can return the latest run and expiry timestamps. TackUI checks that the original conversation still exists for the authenticated owner before returning them to Chat.

## SSRF guard

`lib/net/safe-fetch.ts` — `assertSafeUrl()` blocks endpoints that resolve to
loopback/private/link-local/multicast IPs (IPv4 + IPv6, including
IPv4-mapped), preventing server-side requests to internal services or
cloud-metadata endpoints.

- **Applied on every route that accepts an endpoint URL:** `POST /api/agents`
  and `PATCH /api/agents/[id]` before persisting the endpoint; the
  reachability probe (`POST /api/agents/reachability-probe`) before fetching;
  catalog template create/PATCH. The install route does not re-check — it
  copies the endpoint from the already-validated template row.
- **Checked at connection time.** Manual and catalog agent runs, reachability
  checks, and artifact URL fetches use the same public-only Undici dispatcher.
  Its DNS callback validates all answers and gives the socket those numeric
  addresses. TLS and the HTTP Host header retain the original hostname.
  Agent and artifact redirects use the same dispatcher at every hop, with a
  cap of five. Reachability checks return the first response. A 3xx without
  a `Location` header is returned as-is. Agent listings stay available when
  an endpoint goes down. A run to that endpoint reports a backend error and
  records its cause server-side.
- **Builder agents are exempt from the run-time guard — by trust, not
  oversight.** The SSRF guard defends against TENANT-supplied URLs; a
  builder agent's endpoint is recomputed from `AGENTOS_BASE_URL` at
  resolution time — operator infrastructure, the same trust tier as the
  DB connection string. Under SaaS mode the platform lives on a PRIVATE
  network (Railway private service), which the force-on guard would
  refuse by design — routing builder runs through the guard made every
  builder run die with `UnsafeUrlError: hostname resolves to a private
  address`. Builder runs use plain `fetch`; manual/template agents keep
  the guarded wrapper. A tenant still cannot reach the private network
  through the guard: every URL they can influence (manual endpoints,
  template endpoints, probe URLs) is guarded at save time and at request
  time.
- **Fail-closed DNS.** An empty, unresolvable, or non-public destination
  fails before the socket opens. A hostname with mixed public and private
  answers is refused.
- **Blocked ranges** (beyond RFC 1918/loopback/link-local/multicast):
  carrier-grade NAT 100.64.0.0/10 (cloud internal services), IETF protocol
  assignments 192.0.0.0/24, benchmark 198.18.0.0/15, TEST-NET documentation
  ranges (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24). IPv4-mapped IPv6
  is decoded in ANY textual form (dotted `::ffff:127.0.0.1` and hex
  `::ffff:7f00:1` alike) via a full 8-group expander; an unparseable IPv6
  literal is refused (fail-closed).
- **Opt-in:** `ALLOW_PRIVATE_ENDPOINTS=true` for self-hosters running backends
  on the same host. Defaults to `false`.
- **SaaS hard-locks it ON:** `SSRF_GUARD_FORCE_ON` (= `SAAS_MODE`) prevents a
  misconfigured `ALLOW_PRIVATE_ENDPOINTS` from exposing the host's private
  network to tenants. `SSRF_REJECTION_MESSAGE` is mode-aware: SaaS users get
  "not permitted on the hosted service", self-hosters get the opt-in hint.
- **PATCH semantics:** the guard only fires when the `endpoint` field is in
  the body — editing other fields on an existing private-endpoint agent works
  without the flag. The request-time guarding above applies the same rule
  to runs regardless of how the row was written.
- **Error masking:** probe error messages are masked in the response (raw DNS
  errors can leak internal hostnames); the full error is logged server-side
  through the bounded `logError` seam (see
  [architecture.md](./architecture.md) — every thrown-value log under
  `app/api/` and `lib/` is capped to the shared 300-char slice).
- **AgentOS error sanitization:** `AgentosError` (lib/agents/builder.ts) never
  carries internal platform names, request framing, or raw response bodies in
  its `message` — SaaS users see "The agent builder is unavailable right now —
  please try again shortly." when the service is down, not "AgentOS is unreachable
  (fetch failed)". The upstream validation text rides in a separate `detail`
  field that only admin-gated routes (`/api/admin/platform/*`) surface; see
  docs/agent-builder.md for the contract tests.
- **Admin model lookup** accepts a discovered provider slug. The upstream
  destination comes from a provider definition or the deployment operator's
  base URL configuration. The service uses server credentials, disables
  redirects, bounds upstream responses, and omits upstream error bodies.

## Credentials & connectors stores (builder subsystem)

The agent builder
([agent-builder.md](./agent-builder.md#the-one-rule)) introduces two
secret stores whose boundaries are worth stating explicitly:

- **BYOK credentials** (`lib/credentials/credential-store.ts`, migration
  0013) — per-user keys for LLM providers and keyed tools. **AES-256-GCM
  at rest** (`enc:v1:<iv>:<ciphertext>:<tag>` via `lib/crypto/encrypt.ts`,
  encrypted at the write boundary; plaintext fallback when
  `DB_ENCRYPTION_KEY` is unset, same mechanism as agent JWT secrets).
  **Write-only surface:** `GET /api/credentials` returns field NAMES
  only (plus a `hasKey` boolean); the plaintext is accepted on PUT and
  never returned — same boundary discipline as `agents.jwtSecret`. PUT
  update semantics mirror the connectors' position-aware merge: blank or
  omitted fields keep the stored values when a row exists; a new
  provider requires the full contract (all-or-nothing). That merge is
  SERIALIZED: the read-merge-write runs in one transaction holding the
  provider row's `SELECT … FOR UPDATE` lock, so two concurrent
  single-field rotations can't read the same base and silently drop
  each other's field (the last-write-wins lost update). The
  serialization is pool-safe: a per-key in-process semaphore
  (`withKeyedLock` in `lib/db/keyed-lock.ts`, keyed by user+provider)
  is acquired BEFORE the transaction, so writers blocked on the row
  queue in-process without pinning a pool connection (same mechanism as
  `updateTemplate` — see [catalog.md](./catalog.md) "Concurrent template
  edits serialize"). The wait is also bounded (#153) so a wedged lock
  holder can't accumulate waiters forever: a waiter times out after 30s
  and the same-key queue caps at 32, failing fast with
  `KeyedLockUnavailableError`, which the routes surface as a 503
  "please try again" instead of the generic 500. The
  decrypted key is consumed exclusively by the run path and delivered
  per-run as an AG-UI context item — never persisted AgentOS-side, never
  cached agent-side. Rows are scoped `UNIQUE (user_id, provider)`; no FK
  to the Better Auth runtime table (same convention as `agents.org_id`).
- **Knowledge embedding key — the same key, a new consumer with a new
  boundary.** A knowledge upload embeds the document with the AUTHOR's
  saved `openai` key (`api_key` field), resolved server-side by the
  knowledge POST route (`getCredentialSecrets(userId)["openai"]?.["api_key"]`)
  and sent to the builder service as the multipart `embedding_key` field.
  The key is resolved server-side — never to the browser — and lives in
  the request body ONLY: it is never returned in a response, never logged
  (a credential-read failure logs the error message, never the fields),
  and never appears in an error detail. The run path consumes the same
  key per-run as the `openai_api_key` dependency (the dispatcher resolves
  it with deliberately no env fallback — see
  [agent-builder.md](./agent-builder.md#knowledge--the-service-half-233--the-run-time-attach-234));
  the upload path is the only other consumer. An author without the key
  cannot upload (a curation prerequisite — the key is demanded at
  upload time, not hidden behind the run gate). The KB-addressed upload
  routes (`POST /api/kb/[id]/content`, the KB-first-class batch) run the
  same boundary with two deltas: the key is the ACTOR's saved key (an
  org admin curating another member's KB spends their own key, not the
  owner's), and the provider/field pair comes from the capability signal
  via the same dep-key math the run gate uses (vendor/field, not a
  hardcoded `openai` slot). Everything else — multipart-body-only
  transport, never-logged, never-echoed — is identical.
- **Connectors** (`lib/connectors/connector-store.ts`) — org-scoped MCP
  server registry. Writes are org-admin gated (`canManageAgents`); reads
  are member-accessible (rate-limited via the `agentRead` bucket) so the
  builder's connector palette can render. Tokens are write-only
  (`hasToken` booleans in GET responses) and encrypted at rest (same
  AES-256-GCM mechanism). PUT token semantics: omitted → preserve the
  stored token, `""` → clear it, string → encrypt + store. The connector's
  server-generated **id** is the reference key in agent definitions and on
  the run wire (names are org-scoped and collide across orgs; ids are
  globally unique).
  **The connector URL runs `assertSafeUrl`** — an admin pointing a
  connector at a private/internal address is a 400 (the AgentOS fetches
  connector URLs at run time with the org's token attached; http(s)-only
  alone doesn't stop `https://169.254.169.254/`).
- **Third-party OAuth connections** (`lib/integrations/connections.ts`,
  migrations 0024 + 0026, adapters in `lib/integrations/providers/`) —
  per-user provider app credentials and OAuth tokens (Etsy is adapter #1).
  Both are encrypted at rest (same AES-256-GCM mechanism) and write-only:
  responses carry presence booleans/display fields only. The OAuth
  `state` is stored **hashed** and consumed with an atomic `DELETE`; the
  PKCE verifier is encrypted. Saving a new app clears the old grant
  (its refresh token belongs to the old app). The token broker is the
  only refresher, under a row `FOR UPDATE` lock, because providers may
  rotate the refresh token on every use (Etsy does). See
  [connections.md](./connections.md#security-notes).

**The platform resolves MCP attach URLs from its own registry — never
from the run wire.** Connector create/edit **push-first-sync** the
endpoint (id + URL + label, never tokens) to the platform's connector
registry (`platform_connector` table, admin API
`GET/PUT/DELETE /platform/connectors[/{connector_id}]`, written only by
this server) BEFORE the local row is written — a failed push changes
nothing and surfaces the error, so the two stores only ever disagree in
the harmless direction (platform momentarily ahead). Deletes remove the
registry entry first too. The run wire therefore carries
`mcp_connectors: {connector_id: {token}}` — **no URLs**: a wire-supplied
URL would be an SSRF primitive (the dispatcher connecting to
attacker-chosen addresses from inside the deployment, with org tokens
attached). The dispatcher attaches via the registry's URL for the wire's
connector id, ignores any wire URL outright, and skips an unregistered
id loudly (the run proceeds without it). Agent saves re-register their
referenced connectors belt-and-braces (idempotent upserts) so a
restored platform DB can't leave saved configs pointing at lost ids.

AgentOS validates DNS again for each new MCP connection and passes the
validated numeric address to TCP. The HTTP client retains the registered
hostname for TLS, uses the MCP SDK's same-origin redirect handling, and
ignores ambient proxy settings for guarded connections. Self-hosters who
intentionally attach a private MCP server set `ALLOW_PRIVATE_ENDPOINTS=true`
on **both** TackUI and AgentOS. Set `SAAS_MODE=true` on both services for a
hosted deployment so neither honors this opt-in.

Workspace MCP connection tests and legacy catalog binding repairs use the
guarded MCP tool-discovery transport. The approved MCP directory is writable
only by platform admins. Approved URLs go through the same SSRF check and
cannot contain credentials, query parameters, or fragments. Publication and
installation compare the author’s actual workspace endpoint to the directory.

Catalog copies receive a dedicated registry ID for each approved endpoint.
The run gate rechecks approval and delivers only the current runner’s
personal bearer token, if required. No publisher token, workspace token, or
endpoint URL is delivered for that reference. Revoked endpoints fail closed
even if the previous registry entry is still present. The setup-status
route is workspace scoped and returns only readiness blockers, with no
credential values or provider requests.

## Run-gate 402s (builder agents)

Builder-agent runs are gated at the HTTP level in the copilotkit route
(`checkBuilderRunGate`, before anything reaches a backend and before a
concurrent slot is acquired):

- **Unsatisfiable requirements → 402** `AGENT_REQUIREMENTS_MISSING` —
  one aggregated response listing every blocker: a keyed model with no
  runner key (a keyless provider like ollama — the snapshot's
  `requiresKey: false` — never 402s; the provider is excluded from the
  credentials catalog, so demanding a key would be unsatisfiable), a
  keyed tool whose credential contract the runner can't fill, or a
  required org connector not configured. Requirement 402s apply in
  **both** SaaS and self-host modes.
- **Platform-key daily quota → 402** `PLATFORM_QUOTA_EXCEEDED` —
  SaaS-only and currently **dormant**: builder runs are 100% BYOK until
  Phase 3 publishing wakes the tier, so `platformKeyRun` is never true
  and no quota is consumed. When it wakes: runs where tackui delivers
  the platform key (instead of the runner's own) count against the
  plan's `platformDailyQuota` (see
  [saas-mode.md](./saas-mode.md#plan-enforcement-saas-only)); BYOK runs
  are exempt. Gate-blocked runs never consume quota; the quota is
  consumed only AFTER the concurrent slot is acquired (a run refused at
  the cap never burns a daily platform-key run; a run failing
  mid-flight still counts).

### Direct chat

The CopilotKit route checks the selected model against the live catalog and
requires a decrypted key scoped to the signed-in user before acquiring a
concurrent run slot. The virtual registry entry replaces client context
with the validated selection and server-resolved credential. AgentOS
requires an `app:direct-chat` token, rechecks the model and requires a
personal key before invoking it. Direct chat uses the standard AG-UI
runner's thread ownership, run limits and credential redaction.

## SSRF guard scope on builder routes

The SSRF guard **intentionally does NOT apply** to the builder routes
(`POST/PATCH/DELETE /api/agents/builder*`) — there is no user-supplied
endpoint URL to validate. The outbound AgentOS URL is platform config
(`AGENTOS_BASE_URL`, `builderEndpoint(remoteAgentId)`), not user input,
so the guard's threat model (user-controlled URL reaching internal
services) doesn't apply. The guard still applies to every route where
the endpoint comes from the user (admin agent create/edit, the
reachability probe, catalog templates, **`PUT /api/connectors`**, and
the knowledge URL-upload route — **`POST /api/kb/[id]/content`** — URL
uploads hand the service a user-supplied URL to fetch from inside the
deployment, the exact threat model; the guard runs before anything is
forwarded, alongside the scheme/https checks).

**Knowledge URL ingest is guarded at fetch time, not just submit time
(#251).** `assertSafeUrl` resolves DNS once, at route time — but the
actual fetch happens later, in the agent-builder service, from the
service's network position. A submit-time-clean URL could redirect to
(or rebind its DNS to) a private address inside that window: the
service's ingest used to follow redirects unguarded. It now fetches
every URL upload through agno's hardened public-only transport (a
`WebsiteReader(public_only=True)` attached to the upload's Content, so
agno's own URL routing — the factory sitemap crawl, the extension
pre-download — can never route the fetch around it). The transport
resolves DNS fresh at every hop and requires EVERY answer to be a global
address (fail-closed — one private answer kills the fetch); the
connection pins the validated IP while Host/SNI carry the hostname, so
rebinding between check and connect is dead; redirects must stay on the
submitted origin (scheme + host + port), capped at 4 requests; the body
is capped at 4 MB, identity content-encoding is required, and the whole
fetch has a 30s deadline. One upstream gap is tracked rather than hidden
(#297): tackui's own route-time guard (`isPrivateV6` in
`lib/net/safe-fetch.ts`) decodes RFC 6052 NAT64 embeddings
(`64:ff9b::/96`) and classifies the embedded IPv4, while agno's Python
transport still inherits CPython's `is_global` gap on the same form
(tracked upstream — exploitability depends on the deployment's NAT64
topology) — every `::ffff:` IPv4-mapped form is classified correctly.
The RFC 8215 local-use prefix is handled differently (#303): `64:ff9b:1::/48`-based
forms are blanket-blocked rather than decoded — the prefix is local-use
by definition, so no legitimate public-bound traffic can use it and a
block cannot break a real fetch — while decode-and-classify remains the
policy only for the well-known `64:ff9b::/96`. The
upload route refuses outright what the
transport cannot honor: non-https URLs (the same-origin pin makes an
http→https redirect unfetchable), sitemap-shaped URLs (detected with
agno's own `is_sitemap_url` predicate — a sitemap means a site crawl,
the opposite of the one-page ingest decision, #260), and
document-format URLs (`.pdf` and the rest of the file allowlist — the
file upload is the first-class route for those). When the hardened
reader cannot even be constructed (a stripped install), URL ingest
answers a clean 503 — never a silent factory-default fetch. File/text
ingest is untouched by all of this (its readers never fetch).

Additional controls on the run path

- **Credential namespace is server-authoritative** — the registry
  middleware strips any client-sent context item whose key matches a
  reserved dep key before merging in the server-resolved stash (stash
  wins collisions). Two layers: the mechanical `mcp_connectors` /
  `<provider>_api_key` namespaces (case-insensitive), plus — inside a
  gated builder run — the run gate's exact delivered dep-key set, which
  covers multi-field credential contract fields (`x_consumer_key`,
  `x_access_token`, …) the regex can't know about. A raw `context` item
  can therefore never inject a connector URL (SSRF) or a BYOK key
  (credential injection) that bypassed the run gate's org scoping —
  including under a declared name: the stash is appended last, so the
  server-resolved value for a declared connector always wins. The wire
  payload carries connector ids + tokens only (see the registry section
  above) — no URL exists on the wire to overwrite.
- **Config-declared connectors enforced AgentOS-side** — the builder
  writes the agent's connector **ids** into the stored component config;
  the dispatcher refuses wire `mcp_connectors` keys outside that list
  (fail-closed, warning + skip). Scope the claim precisely: the
  dispatcher enforces the *namespace*, not the payload — a token value is
  wire-trusted (it's the per-run credential), but the attach URL is NOT:
  it comes from the connector registry, so even a fully forged declared
  entry cannot aim the connection anywhere the org's admin didn't
  register. That's why the first wall (tackui's strip) matters less here
  than it did when URLs rode the wire — the registry closed the value
  half of the primitive.
- **Builder chat approvals** come from the published component. TackUI signs
  the expected policy and sends protected runs to an approval-aware endpoint.
  AgentOS matches the policy before the run and accepts approval responses only
  for the saved calls in that user's agent and thread.
- **Mission tool permissions** come from the worker's server-injected
  mission context. AgentOS enforces them on the final per-run function list
  after MCP discovery and again for approval continuations. A dedicated
  AgentOS route prevents the current worker from dispatching a protected
  run to a dispatcher that lacks policy support. See [Missions](./missions.md#tool-permissions).
- **Mission execution** uses a Mission-scoped token bound to its ID and
  thread. AgentOS matches each tool to its selected source and function after
  discovery, including when an approved call resumes. Connector discovery
  uses the same registered URL and transport checks as execution.
  See [Missions](./missions.md#tool-approvals).
- **Destructive runtime endpoints are unreachable** — the CopilotKit
  runtime exposes `POST /threads/clear`, which reaches the runner's
  `clearThreads()`. The runner method itself is a deliberate no-op
  (#99): a global wipe has no owner to scope by in a multi-tenant DB,
  and it would delete live runs' lock rows (history interleaving +
  unstoppable stops). The copilotkit route refuses it unconditionally —
  before auth, before rate-limit accounting — since nothing in the app
  calls it.
- **Run tokens are component-bound (defense-in-depth)** — tackui mints
  builder run tokens with an `agent_id` claim naming the target
  component, and the dispatcher verifies it against the addressed
  component after signature verification, refusing a mismatch with 403
  before anything runs. Tokens without the claim (legacy mints, service
  tokens, anonymous callers) keep today's behavior — fail open on
  absence, fail closed on mismatch — so both deploy orders stay safe
  (verify-first serves legacy tokens; mint-first makes the claim merely
  decorative until the other side catches up).
- **The live run stream is redacted like persistence** — the `RUN_STARTED`
  fill (emitted when the backend doesn't echo the input) copies
  `request.input`, whose context carries the gate-injected secrets; every
  live event now passes the same `redactReservedEvent` rule `storeRun`
  applies, before any subscriber sees it.

**Trust model:** org isolation is entirely tackui-side. The AgentOS is an
explicitly multi-tenant execution service with no org concept — a valid
`app:user` run token runs the component its `agent_id` claim names; a
claim-less token (legacy mint or service token) can still run any stored
component. tackui is the policy
layer: org scoping, connector registration, run gates, and identity
minting all happen there. The dispatcher's per-run credential ContextVar
(set/reset per stream) and the session-write check (`assert_session_writable`)
keep tenants from touching each other's sessions or credentials, but the
org boundary itself — which agent belongs to whom — is tackui's job
exclusively.

## Security headers

`next.config.ts` — CSP (`'unsafe-inline'` scripts/styles, `'unsafe-eval'`
dev-only, `frame-ancestors 'none'`), `X-Frame-Options: DENY`,
`X-Content-Type-Options: nosniff`,
`Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`
(no geo/mic/cam/payment/usb), HSTS (prod only), `poweredByHeader: false`.

Other hardening in the same spirit:

- **`BETTER_AUTH_SECRET` enforcement** (`lib/auth/auth.ts`) — throws on boot
  if unset when `AUTH_DISABLED !== "true"` (see
  [auth-and-orgs.md](./auth-and-orgs.md#boot)).
- **Open-redirect fix** (`app/login/page.tsx`) — `safeRedirect()` validates
  the `redirect` query param is a same-origin relative path (starts with
  single `/`, not `//` or `/\`).
- **`/api/health`** (`app/api/health/route.ts`) — liveness check returning
  `200 { ok: true }`. Bypassed by `proxy.ts` cookie gate so orchestrators can
  probe without a session. Wired into `docker-compose.yml` healthcheck.
  `?deep=true` is the readiness variant: it round-trips Postgres and counts
  the applied `schema_migrations` rows (200 `{ok, db: true, migrations: n}`,
  503 `{ok: false, db: false}` when the DB is unreachable — generic error
  body, the detail is logged server-side). The proxy's flood-limit exemption
  is safe for liveness (no I/O) but not for the deep branch, so the deep
  probe rate-limits itself per client IP (30/min, `healthDeep` preset) — an
  anonymous flood of deep probes 429s like any other `/api` route. Boot
  fail-fast backs this up: migration or auth-table failure after the retry
  window exits non-zero, so a broken container reports unhealthy instead of
  serving 500s behind a green probe.
- **`/sentry-tunnel`** — the browser Sentry SDK's envelope endpoint
  (`tunnelRoute` in `next.config.ts`). Bypassed by the `proxy.ts` cookie
  gate by exact path: the SDK posts envelopes with `credentials: "omit"`
  (deliberately cookie-less, so the envelope proxy never forwards session
  data), and a gated POST would 307 to `/login`, which 405s it — silently
  killing all browser-side telemetry. The auth-free bypass stands, and
  POSTs to the tunnel are counted against the same per-IP global flood
  bucket as `/api/*` (the shared `globalIp` key — one conservative budget
  per IP across all anonymous traffic; non-POST methods are uncounted, a
  GET to the pinned rewrite is a harmless no-op that Sentry 405s). The
  rewrite that carries the envelope is pinned to Sentry's ingest host
  (derived from the org/project ids in the envelope query params), so the
  path is not an open proxy.
- **Session-cookie `secure` flag** pinned to `NODE_ENV === "production"`.

## Rate limiting

Two-layer rate limiting protects the server from abuse and floods.

### Layer 1 — Per-IP global flood protection (`proxy.ts`)

- 300 requests/min per IP on all `/api/*` routes (except `/api/health` which
  is unlimited, and `/api/auth/*` which has its own Better Auth limiter) and
  on `POST /sentry-tunnel` — the anonymous envelope relay shares this same
  bucket (see the tunnel note above).
  The 300 preset is overridable at boot with `GLOBAL_IP_RATE_MAX` (a positive
  integer; see `lib/ratelimit/limits.ts` `maxFromEnv`) — for deployments where
  many humans share one public IP and the bucket sees the aggregate of all
  their traffic. Raising it weakens flood protection only for a trusted,
  single-IP deployment; there is no per-user bypass. The override is
  bidirectional — any positive integer replaces the preset, tightening as
  readily as raising it — and only a positive integer passes the guard
  (anything else keeps the preset), so a typo can't disable a limit outright.
- Enforced in the proxy (pre-auth). IP resolution honors `CF-Connecting-IP`
  (set by Cloudflare to the real client IP — Traefik/Coolify overwrites
  `X-Forwarded-For` with the Cloudflare edge IP, splitting the counter across
  multiple edge IPs) ONLY when the topology is known to include Cloudflare:
  `SAAS_MODE=true`, or an explicit `TRUST_CF_CONNECTING_IP=true` for non-SaaS
  CF-fronted deploys. On any deployment without Cloudflare in front, the
  header is client-suppliable — an attacker hitting the origin directly could
  rotate it per request and get a fresh bucket in every IP-keyed limiter
  (flood cap, deep health probe, Better Auth's sign-in limiter) — so it is
  ignored there and resolution falls back to `X-Forwarded-For` with
  `TRUSTED_PROXY_HOPS` (the Nth-from-right entry, which a trusted proxy
  always appends the real IP to). Without the right hop count, a malicious
  client can prepend a fake IP to `X-Forwarded-For` and bypass the per-IP
  limit entirely. And when the header carries FEWER entries than
  `TRUSTED_PROXY_HOPS`, resolution fails closed to the shared `"unknown"`
  bucket instead of trusting the leftmost entry: on a misconfigured
  deployment (hop count set higher than the real proxy chain) that
  leftmost entry is client-suppliable, and trusting it would hand the
  client a fresh bucket per request. All short-header requests share one
  bucket and mutually throttle — mutual throttling beats a spoofable
  bypass, and the fix for the operator is correcting `TRUSTED_PROXY_HOPS`.
  Better Auth's `ipAddressHeaders` mirrors the same header priority
  (conditional CF trust, then `X-Forwarded-For`), but it parses
  X-Forwarded-For with its own logic — it does not share this resolver's
  short-header `unknown` contract.
- Proxy runtime pinned to `nodejs` — the in-memory `Map` requires it.

### Layer 2 — Per-user route-level limits (`lib/ratelimit/`)

Enforced in route handlers, post-auth, keyed by `user.id`. Limits (see
`lib/ratelimit/limits.ts`):

| Route | Limit | Concurrent |
| --- | --- | --- |
| `/api/copilotkit/*` (POST runs only) | 20/min per user | 3 concurrent run streams per user |
| `/api/agents/reachability-probe` POST | 30/min per user (`reachabilityProbe`) — the probe makes an outbound fetch, so it has its own tighter-of-two budget vs reads | — |
| `/api/agents` POST + `/api/agents/[id]` PATCH/DELETE | 10/min per user, `AGENT_MUTATE_RATE_MAX`-overridable (`agentMutate` — shared with the catalog + builder mutation rows below; mutations are expensive: encryption, SSRF checks, platform calls) | — |
| `/api/agents` GET + `/api/agents/[id]` GET | 60/min per user (`agentRead`, `AGENT_READ_RATE_MAX`-overridable) | — |
| `/api/agents/builder` POST + `/api/agents/builder/[id]` PATCH/DELETE + `/api/agents/builder/[id]/publish` POST/DELETE | 10/min per user (shares the `agentMutate` bucket) — each builder write round-trips the AgentOS (models catalog, component create/update; publish re-reads the component's current config) | — |
| `/api/catalog` GET + `/api/catalog/[id]` GET | 60/min per user (shares `agentRead`) | — |
| `/api/catalog` POST + `/api/catalog/[id]` PATCH/DELETE + `/api/catalog/[id]/install` POST | 10/min per user (shares the `agentMutate` bucket) | — |
| `/api/threads/[id]` PATCH/DELETE | 30/min per user (`threadMutate`) | — |
| `/api/threads` GET | 120/min per user (`threadRead`) | — |
| `/api/models` GET + `/api/tools` GET | 60/min per user (shares `agentRead`) | — |
| `/api/auth/can-manage-agents` GET | 60/min per user (shares `agentRead` bucket) | — |
| `/api/credentials` GET + `/api/connectors` GET | 60/min per user (shares `agentRead` bucket) | — |
| `/api/credentials` PUT/DELETE | 20/min per user (`credentialMutate`) | — |
| `/api/connectors` PUT/DELETE | 20/min per user (`connectorMutate`) | — |
| `/api/agents/[id]/knowledge/attachment` GET | 60/min per user (shares `agentRead`) — the attached-KB resolve the builder form reads | — |
| `/api/agents/[id]/knowledge/attachment` PUT/DELETE | 10/min per user (shares the `agentMutate` bucket) — attaching/switching/detaching is an agent edit: it round-trips the AgentOS (capability signal, config publish), not corpus work | — |
| `/api/kb` GET + `/api/kb/[id]` GET + `/api/kb/[id]/content*` GET | 60/min per user (shares `agentRead`) | — |
| `/api/kb` POST + `/api/kb/[id]` PATCH/DELETE | 20/min per user (`kbMutate` — separate from `knowledgeMutate`, which prices corpus work; registry writes must not compete with uploads) | — |
| `/api/kb/[id]/content` POST + `/api/kb/[id]/content/[contentId]` DELETE | 20/min per user (`knowledgeMutate` — corpus ingest is expensive: multipart buffering plus an outbound embed call) | — |
| `/api/admin/platform/catalog` GET | 60/min per user (shares `agentRead`) — admin-only route | — |
| `/api/admin/platform/catalog` PUT + `/api/admin/platform/test-model` POST | 30/min per user (`adminMutate`) — separate from `agentMutate`: admin configuration legitimately bursts (fix-and-resave loops, model testing) and must not compete with the member-facing mutation budget | — |
| `/api/billing/checkout` POST + `/api/billing/portal` POST | 10/min per user (`billingMutate`) — each creates an outbound Stripe session | — |
| `/api/billing/subscription` GET + `/api/org` GET | 60/min per user (`accountRead`) | — |
| `/api/internal/mission-triggers/:triggerId` POST | 60/min per owner (`missionTrigger`), after delivery authentication. The global per-IP flood cap also applies. | — |
| `/api/internal/missions/:id/tool-attempts` POST | 240/min per token’s user (`missionToolAttempt`). Receipts use a separate bucket from end-of-cycle reports. | — |
| `/api/internal/missions/*` POST | 120/min per token's user (`missionCallback`, `MISSION_CALLBACK_RATE_MAX`-overridable) — dispatcher report, artifact, and alert callbacks; keyed by the token's user after verification, and the per-IP flood cap still applies | — |
| `/api/artifacts/[id]` GET | 180/min per token's user (mission token) or session user (`missionRead`, `MISSION_READ_RATE_MAX`-overridable) — owner-only; a token for another mission is 403 | — |
| `/api/connections` GET + `/api/connections/[provider]` GET | 60/min per user (shares `agentRead`) — status reads never expose a secret | — |
| `/api/connections/[provider]` GET/DELETE + `/app` PUT + `/authorize` GET + `/callback` GET + `/test` POST | 20/min per user (`connectionMutate`; the callback is keyed by the state row's user) — every one of these encrypts/decrypts secrets or makes an outbound provider call | — |
| `/api/missions` GET + `/api/missions/[id]` GET + `/api/missions/[id]/messages` + `/api/missions/[id]/timeline` | 180/min per user (`missionRead`, `MISSION_READ_RATE_MAX`-overridable) — the combined detail poll is one request every 2s per open mission; the budget leaves headroom for two tabs | — |
| `/api/missions` POST | 10/min per user (`missionCreate`, `MISSION_CREATE_RATE_MAX`-overridable); also capped by `MISSION_ACTIVE_LIMIT` active missions (default 5) | — |
| `/api/missions/[id]/triggers` GET / POST + `/triggers/:triggerId` PATCH / DELETE | 180/min per user (`missionRead`) for GET, 30/min (`missionMutate`) for writes | — |
| `/api/missions/[id]` PATCH/DELETE + `/seen` + `/steer` + `/pause` + `/resume` + `/stop` + `/reopen` + `/retry` + `/budget` + `/takeover` + `/takeover/return` + `/recovery` | 30/min per user (`missionMutate`, `MISSION_MUTATE_RATE_MAX`-overridable) | — |

Org member mutations (create workspace, invites, role changes) have no
custom route to limit — they go through Better Auth's own endpoints
(`authClient.organization.create` / `inviteMember`), which sit behind the
per-IP global flood layer above plus Better Auth's own limiter; the plan
gates for them are enforced server-side in `lib/auth/auth.ts`.

Under SaaS mode the copilotkit route derives per-plan caps instead of the
static presets (exact caps: [saas-mode.md](./saas-mode.md#plan-enforcement-saas-only)).

### Better Auth rate limiting

Sign-in: 10/min per IP. Sign-up: 5/min per IP. Configured via
`rateLimit.customRules` in the `betterAuth()` call. Disabled in solo mode.

Two properties of the built-in limiter are worth knowing before tuning:

- **The counter resets only after a quiet gap larger than the whole
  window** (`now - lastRequest > windowInMs`), not on a rolling schedule.
  Sustained sub-rate traffic (say, one sign-in every 7s) never accumulates
  a 60s quiet gap, so the counter climbs until it trips — stricter than a
  rolling window for brute-force purposes, but it means legitimate
  long-lived-but-slow traffic is not actually exempt.
- **Sign-in's max is boot-overridable** with `AUTH_SIGNIN_RATE_MAX` (a
  positive integer; see `lib/ratelimit/limits.ts` `maxFromEnv`) — the same
  override contract as `AGENT_READ_RATE_MAX`/`GLOBAL_IP_RATE_MAX` above.
  Sign-up stays fixed at 5: account creation is the higher-value target.

### Concurrent SSE stream cap

The `/api/copilotkit` route tracks in-flight **run** streams per user (not
connect/info/stop streams). The `isRunRequest` check in the route handler
distinguishes runs from control requests **run-shaped first**: a POST whose
path parses as a run (`/agent/<id>/run` or `/agent/<id>/suggest`, agent id
decodable) is a run — even when it ends in `/connect` or `/stop/`, which
are only exempt on non-run-shaped paths (`/agent/<id>/connect`,
`/agent/<id>/stop/<threadId>`). A run-shaped path that doesn't parse fails
closed with a 404 rather than being reclassified as exempt control
traffic. Only runs count toward the rate limit
(20/min) and the concurrent cap (3). Connect streams (POST
`/agent/*/connect`), stop requests (POST `/agent/*/stop/<threadId>`), info
fetches (GET `/info`), and thread listing (GET `/threads`) are exempt. Stop
requests must be exempt — otherwise stopping a run at the 3-concurrent cap
tries to acquire a 4th slot and 429s, making the run unstoppable. The aborted
run's own SSE stream close still fires `release()` via `wrapStreamWithRelease`,
which is what actually decrements the counter.

**Suggest counts as a run.** CopilotKit's runtime also exposes
`POST /agent/:id/suggest` — a stateless suggestion run that executes the
provider agent directly. Path attribution (`runAgentIdFromPath`) matches
both `run` and `suggest`, so the rate limit, plan gates, builder gate and
concurrent cap apply identically; a suggest path that skipped attribution
would be a real agent execution with every gate bypassed. The handler also
collapses duplicate slashes before attribution (`//run` would otherwise
slip past the gate regexes), and run/suggest-shaped paths that don't parse
(trailing segments, undecodable agent ids) fail closed with a 404.

The `wrapStreamWithRelease()` helper (in `lib/ratelimit/stream-wrap.ts`)
wraps the `Response` body `ReadableStream` so the concurrent-cap decrement
fires automatically on stream completion, error, or client disconnect — no
manual cleanup needed in route code. When a user exceeds the concurrent cap
(3), they get `429 { error: "Too many concurrent agent runs (3 max)..." }`
which surfaces in the CopilotKit chat UI.

### Concurrent-slot watchdog

`acquireConcurrent` (in `lib/ratelimit/middleware.ts`) sets a `setTimeout`
watchdog that force-releases the slot after `CONCURRENT_RUN_TIMEOUT_MS`
(default 10 min) if `release()` was never called. This is a SAFETY NET
against slot leaks when a client opens a run and drops TCP without triggering
`ReadableStream.cancel()` (the normal release path through
`wrapStreamWithRelease`). The actual SSE stream / agent execution is NOT
cancelled — only the rate-limit counter is decremented. Side effect: a
legitimate run longer than the watchdog timeout would have its counter
decremented early, so the user could start another run before the slow one
finishes (the cap becomes "soft"). Default 10 min is generous for
chat-style AG-UI token streaming; override via env for long-research
agents. The watchdog timer is `unref()`'d so it can't keep the event loop
alive on shutdown.

### Solo mode (`AUTH_DISABLED=true`)

Per-user limits are not enforced (everyone is `id: "local"`). This applies to
**all** per-user limits — every row in the Layer-2 table above. The guard is
centralized in `checkUserLimit()` /
`acquireConcurrent()` in `lib/ratelimit/middleware.ts` (not in each route
handler). Per-IP flood protection from `proxy.ts` still applies.

### 429 responses

Include standard `X-RateLimit-Limit`, `X-RateLimit-Remaining`,
`X-RateLimit-Reset`, and `Retry-After` headers.

### Multi-instance note

The in-memory store (`lib/ratelimit/store.ts`) is per-process. For
multi-instance deployments, replace it with a Redis-backed store — the
interface (`checkLimit` / `incrementConcurrent` / `decrementConcurrent`) stays
the same.

## Internal mission callbacks

The dispatcher posts a mission's report to
`POST /api/internal/missions/:id/report` with no browser session. The channel
is deliberately narrow:

- **Token shape** — HS256 signed with `MISSION_CALLBACK_SECRET` (read at call
  time, never a boot-time const), JOSE header `typ: "mission"`, audience
  `mission-callback`, payload bound to `{ missionId, cycleId, orgId, userId }`,
  and `exp = now + ttl` (the worker uses the cycle timeout plus a grace
  window). Verification rejects a wrong signature/algorithm, a non-`mission`
  `typ`, the wrong audience, expiry, and missing or wrongly-typed claims. The
  route re-checks every claim against the stored rows (path mission id, mission
  owner/org, cycle id, and cycle→mission) before writing.
- **Header only** — the token travels in `Authorization: Bearer <token>`.
  Query-string and body tokens are ignored (a query string ends up in access
  logs). The callback URL itself is derived server-side from
  `MISSION_CALLBACK_BASE_URL` and is never part of the token.
- **Cookie-gate bypass placement** — `proxy.ts` bypasses the cookie gate for
  `/api/internal/` **after** the `/api/*` per-IP flood check, so dispatcher
  callbacks stay under the global 300/min IP cap. Only routes that verify a
  mission token may live under that prefix; never widen the bypass to an
  internal route without its own token validation. After verification the
  route applies the per-user `missionCallback` bucket keyed by the token's
  user.
- **No status mutation on late reports** — the route stores a report only
  when `mission_cycles.report IS NULL`, never mutates mission or cycle
  status, and accepts a late report for a cycle that already ended (the
  worker/dossier reconciliation reads it). A second report returns
  `stored: false` and does not overwrite the authoritative one. The
  `report_received` event carries only `{ cycleId, status, stored }` — never
  the report body.
- **64 KB cap** — the report body is capped at 64 KiB, checked against both
  the declared `Content-Length` and the raw UTF-8 text actually received.
- **Unconfigured channel** — when `MISSION_CALLBACK_SECRET` is unset the route
  returns 503 `MISSIONS_NOT_CONFIGURED`; app boot never depends on it.

### Artifact callback and downloads

Before executing an attached or MCP tool on a mission, the dispatcher
requires a committed receipt from `POST /api/internal/missions/:id/tool-attempts`.
The callback checks the signed run, cycle, mission, org, owner, tool
authorization claim and live lease before storing the tool name. A failed
receipt prevents tool execution. The corrective run uses a token scoped
to reporting and exposes the report tool only.

`notify_mission_owner` posts to `POST /api/internal/missions/:id/alerts`.
It requires the signed run ID in addition to the mission, org, owner, and
cycle bindings. It accepts writes only while that run is live under the
current lease. The 8 KB request cap and three-alert rolling hourly limit
apply before publishing a new alert. The dispatcher scrubs known run
credentials from alert text. Chat renders that text as plain text and
opt-in emails contain only a mission link and generic copy.

`save_artifact` posts to `POST /api/internal/missions/:id/artifacts` with the
same mission token, and `GET /api/artifacts/:id` accepts that token or the
owner's session. Hardening:

- **URL fetch is an SSRF sink** — `url` must be https; `assertSafeUrl` runs
  before the fetch and `fetchGuardedRedirects` re-checks every redirect hop.
  Private/link-local endpoints are refused so the agent cannot probe the
  host's metadata service. Base64 bypasses the network entirely.
- **Bytes are not trusted** — the declared MIME must match the sniffed magic
  bytes / text validity, and the allowlist excludes SVG and HTML. The stored
  response is served with `nosniff`, `CSP: sandbox`, and an attachment
  disposition unless the type is a raster image.
- **Bounded** — 25 MB decoded / 35 MB request, streamed with a running byte
  count (a missing or lying `Content-Length` cannot bypass it), 50 artifacts
  and 500 MB per mission, 4 KB metadata, and a 200-char name.
- **Private bucket** — no public ACLs, random keys, no signed URLs. The bucket
  key never appears in an API response; the app proxies every download.
- **Download auth** — session rows are matched by `user_id`/`org_id`; a token
  must match the artifact's mission and the mission must not be cancelled.
  Another user's artifact is a 404 (no existence oracle).
- **Cookie-gate bypass** — `/api/artifacts/` passes the cookie gate after the
  per-IP flood check because the toolkit has no session; the route itself
  requires a session or a valid mission token before it touches the bucket.
  The bypass is an exact prefix; lookalike paths still hit the gate.

### Provider OAuth callbacks

A provider's cross-site redirect may not carry the session cookie, so
`/api/connections/<provider>/callback` is the one connections route exempt
from the cookie gate — **after** the per-IP flood count, and only on that
exact suffix:

- The route authenticates by the single-use `oauth_states` row it consumes
  (hashed lookup, unexpired) BEFORE any token exchange. A missing/replayed
  state is a 400, not a redirect; the row is deleted atomically so a
  replay cannot reach the provider twice.
- When a session does ride through, it must be the state row's user. The
  state row's provider must match the path. Both mismatches are 403.
- `return_to` is same-origin only and is re-validated at callback time
  (`safeReturnTo`), so a tampered state row still cannot open-redirect.
- Authorize/setup/test/status routes still require a session; lookalike
  callback paths stay gated. The per-user `connectionMutate` bucket is
  applied to the state row's user, so the callback cannot be used as an
  anonymous Etsy-fetch amplifier.

## Thread visibility (cross-tenant isolation)

Every thread path — list (`listThreads`), reads
(`getThreadMessages`/`getThreadEvents`/`getThreadState`), and mutations
(`stop`, `deleteThread`, `renameThread`) — applies ONE rule
(`PostgresAgentRunner.threadVisible`, lib/agents/pg-runner.ts). The two
async run paths enforce it too:

- **`startRun` (the write path)** resolves the thread's existence and
  ownership from PG (`getThreadOwnership` — `thread_metadata`, falling
  back to "has runs" for ownerless legacy rows) BEFORE any state changes.
  A thread that exists and is foreign is denied ("Thread not found" →
  RUN_ERROR to the caller); a thread that exists nowhere is creatable —
  the first runner becomes its owner. The thread cache can't arbitrate
  this: a NEW chat is a cache miss by design. Without the PG check, a
  caller who knew another tenant's thread id could mark it "running"
  (denying the owner's real runs) and append their own messages to the
  victim's persisted history.
- **`startConnect` (the async replay path)** gates on the same
  `threadVisible` rule as the sync readers — fail-closed on cache miss,
  denial reads identically to an unknown thread (empty replay, immediate
  complete) and fires BEFORE the history fetch, so a foreign thread's
  events are never even read into this process's caches.

Direct chats use the exact account owner from the stored thread metadata.
The owner can list, replay, continue, rename, or delete them from any
workspace. An ownerless direct conversation is inaccessible. The runner
checks the stored chat type before running or replaying so switching
between direct chat and an agent cannot change a thread’s access rules.

Agent and Mission conversations use workspace scoping.

- **Exact org match** — the thread's `organizationId` must equal the
  caller's. The old `organizationId === ""` tolerance made metadata rows
  with no recorded org visible (and deletable/renameable/stoppable) by
  every user of every org.
- **Owner or empty owner** — the caller must be the thread's owner, OR the
  row carries no recorded owner (legacy rows written when the runner ALS
  was absent are org-shared, the org-mate semantics deleteThread already
  had). Empty tolerance never widens the org boundary, only the owner half.
- **Solo mode** uses the synthetic account for direct chats. The server’s
  unscoped workspace-thread access remains for internal operations.
- **Cache-miss is denied** for authenticated callers (fail-closed): the
  in-memory caches are the source of truth for what this process can serve;
  multi-instance SaaS needs the Redis migration the class doc describes.
  Denials return empty/null/false — indistinguishable from an unknown
  thread id, so nothing leaks either way.

Without this, a signed-in member of any org could read another tenant's
messages/events/state — or kill another tenant's in-flight run — by knowing
a thread id (leaked via logs, Sentry breadcrumbs, screenshots). Platform
admins do NOT bypass the rule: admin powers are limited to agent/user
management, not thread management.

## Future / extension points

- **Nonce-based CSP** — current CSP uses `'unsafe-inline'` for scripts
  (pragmatic v1). A nonce-based policy requires threading a per-request nonce
  through Next's middleware + script tags — stronger XSS defense.
