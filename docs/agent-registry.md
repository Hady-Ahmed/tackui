# Agents

The agent registry: how agents are stored, added, tested, authenticated to
backends, and how user identity reaches backends. Agents are stored in a
Postgres table (`agents`, shared with Better Auth via the same `pg.Pool`) and
managed via the `/agents` admin page or the `/api/agents` REST API — no
restart is needed (why: [architecture.md](./architecture.md#agent-registry-runtime-side)).

## Adding an agent

In the Chat sidebar, open **Add agent** → **Create an agent** to go
directly to the add form on `/agents`. To connect a backend through the
REST API, send `POST /api/agents` with:

```json
{
  "name": "Research Agent",
  "description": "LangGraph-powered web research assistant",
  "endpoint": "http://localhost:8001/agent"
}
```

Optional fields: `authMode` (defaults to `"none"`), `jwtSecret` (required when
`authMode` is `"jwt"`, ≥32 chars), `jwtScopes` (optional `string[]` —
only when the backend has `authorization=True` enabled).

`id` is **server-generated** (12-char random hex) — never send it in the
POST body. The response includes the generated `id`, which you use in
PATCH/DELETE URLs. The id is immutable after creation.

> **SSRF guard:** Creating or editing an agent with an endpoint that
> resolves to a private/internal IP (`127.x`, `10.x`, `192.168.x`,
> `172.16-31.x`, `169.254.x`, IPv6 equivalents) returns 400. Set
> `ALLOW_PRIVATE_ENDPOINTS=true` to opt in (for self-hosters running
> backends on the same host). Details: [security.md](./security.md#ssrf-guard).

Internal error messages on `POST /api/agents` are masked (raw `err.message`
could leak DB topology/schema); the full error is logged server-side.

### REST smoke test

After running migrations, add an agent via the admin UI (`/agents`) or REST:

```bash
# AUTH_DISABLED=true (solo mode) — no session cookie needed.
# Otherwise sign in first and pass `-b cookies.txt`.
#
# If the endpoint is on localhost or a private IP, set ALLOW_PRIVATE_ENDPOINTS=true
# first — the SSRF guard on POST/PATCH will 400 otherwise.
#
# `id` is server-generated (12-char random hex) — do NOT send it in the body.
# The response includes the generated `id`, which you use in PATCH/DELETE URLs.
curl -X POST http://localhost:3000/api/agents \
  -H 'Content-Type: application/json' \
  -d '{"name":"Test","description":"smoke test","endpoint":"http://localhost:8000/agent"}'
# → 201 { "id": "a1b2c3d4e5f6", "name": "Test", ... }

curl http://localhost:3000/api/agents                 # list
curl -X PATCH http://localhost:3000/api/agents/a1b2c3d4e5f6 \
  -H 'Content-Type: application/json' \
  -d '{"name":"Renamed"}'                              # update (id from URL)
curl -X DELETE http://localhost:3000/api/agents/a1b2c3d4e5f6   # delete
```

`description` is required (zod-validated). The PK is composite `(id, org_id)`
(migration 0003) — the same id can exist in different orgs (matches the
app-level org scoping on every query). 48 bits of entropy makes intra-org
collisions effectively impossible; the 23505 catch in the POST handler is a
loud-error safety net, not a retry path.

## Test connection

Both the admin form and the agents table have a "Test connection" button that
hits `POST /api/agents/reachability-probe`. This performs a server-side `GET`
to the endpoint with a 5s timeout and reports reachability. It catches URL
typos and down servers — it does **not** validate auth, AG-UI protocol
compliance, or that the agent will actually run.

The sidebar shows a status dot per manual agent (gray = untested, green =
reachable, red = unreachable), re-tested on window focus — rendered as a
corner overlay on the row's avatar. Rows lead with an agent avatar (the
template's emoji icon for catalog agents, or the first-letter placeholder
when the template has none);
the status dot rides the avatar's corner in both sidebar modes. Managed
(catalog) agents show no probe dot — their endpoint never reaches the client,
so the sidebar can't probe them; connection health is the curator's
responsibility (`/admin` → Test connection). The corner carries state flags
instead: amber = Paused, blue = plan-locked.

The probe applies the same `assertSafeUrl` SSRF guard as agent create/edit —
so it cannot be used to port-scan internal services or hit cloud-metadata
endpoints. Any logged-in user can probe (the sidebar's status dots need it
for members too), but only public URLs are allowed. Raw error messages are
masked in the response (they can leak internal hostnames via DNS errors); the
full error is logged server-side via `console.error("[reachability-probe] ...")`.

## User identity forwarding

For `agui` agents, the runtime injects the authenticated user's id into
`input.forwardedProps.user_id` on every run (Agno's documented convention
for anonymous-caller attribution — Agno's `/agui` interface reads
`forwardedProps.user_id` to key per-user memory and sessions). This is
done server-side in `lib/agents/registry.ts`: `getAgents(request)` already
resolves the user per-request, and the constructed `HttpAgent` gets a
`FunctionMiddleware` via `agent.use()` that enriches `forwardedProps`
before forwarding to the backend. The value is the Better Auth user UUID
(or `"local"` in solo mode), never trusting client-supplied identity.

Other client-supplied `forwardedProps` fields are preserved (spread, not
overwritten) — only `user_id` is set, and server-side, never trusted from
the client.
The middleware survives CopilotKit's per-run `agent.clone()` (the SDK's
`clone()` copies the `middlewares` array). `forwardedProps.user_id` is
sent in **both** auth modes — additive, not either/or. When a valid JWT is
present, Agno pins to `sub` and ignores `forwardedProps.user_id`; when no
JWT (`authMode: "none"`), Agno uses it. Other AG-UI backends pick whichever
they prefer.

## Per-agent JWT authentication

`agui` agents support optional per-agent JWT auth (HS256) so the runtime
can authenticate to backends that require it (e.g. Agno with
`AuthMiddleware` / `authorization=True`). This is opt-in per agent via
the admin form (`/agents` page) or the REST API.

**How it works:**

- Each agent has an `authMode` field: `"none"` (default, anonymous) or
  `"jwt"`. When `"jwt"`, the agent also stores a `jwtSecret` (shared
  HS256 signing secret, ≥32 chars).
- On every run, `lib/agents/registry.ts` mints a short-lived JWT
  (`exp: +1h`) with `sub` = the authenticated user's Better Auth id,
  signs it with the agent's `jwtSecret`, and sends it as
  `Authorization: Bearer <token>` on the HTTP request to the backend.
- The backend verifies the signature (proving tackui minted it) and
  uses `sub` to identify the caller. **Authorization (what the user can
  do) stays the backend's job** — tackui only vouches for *who* the user
  is. The JWT carries no audience claim in v1.
- **Optional `jwtScopes`**: when configured, the JWT includes a `scopes`
  claim (a `string[]`) so backends with `authorization=True` enabled
  (e.g. Agno's `AuthMiddleware` with RBAC) can check permission scopes.
  Only needed when the backend requires specific scopes — omit entirely
  when the backend's authorization is off (the default). Set scopes per
  agent to match what the backend expects (e.g. `["agents:run"]` or
  `["app:superadmin"]`).
- To configure: set `authMode: "jwt"` on the agent, set `jwtSecret` to
  the same value as the backend's JWT verification key (e.g. Agno's
  `JWT_VERIFICATION_KEY` env var), and optionally set `jwtScopes` to
  the scopes the backend requires.

**Secret handling:** `jwtSecret` is **write-only** — accepted on POST/PATCH
but never returned in GET responses. `PublicAgent.hasJwtSecret: boolean`
reports presence, and `PublicAgent.jwtSecretStatus` carries the honest
tri-state (`"none"` / `"set"` / `"undecryptable"`). The admin edit form
shows "Key set ✓" when a secret is stored, and an amber "can't be
decrypted — re-save" warning when the stored value is undecryptable;
submitting a blank field preserves the existing value in both cases.
RS256 (asymmetric) and audience claims are future enhancements. The
encryption boundary lives entirely inside `lib/agents/agent-store.ts`
(see below); plaintext exists only in server memory while minting run
tokens.

## Encryption-at-rest for agent JWT secrets

Agent `jwt_secret` values are encrypted at rest with **AES-256-GCM**
(`lib/crypto/encrypt.ts`) so a leaked DB dump/backup alone does not
expose backend JWT verification keys.

- **Key:** `DB_ENCRYPTION_KEY` env var — 64 hex chars = 32 bytes
  (generate with `openssl rand -hex 32`), loaded lazily + cached.
  Malformed key throws (boot backfill surfaces it loudly).
- **Stored format:** `enc:v1:<iv_b64>:<ciphertext_b64>:<tag_b64>` in
  the existing TEXT column — no schema migration. Random 12-byte IV
  per write, 16-byte auth tag (tamper detection). The versioned prefix
  makes values self-describing and format-evolution possible.
- **Boundary:** row mapping (`rowToEntry`) is **presence-only** — it
  carries the raw stored value (`AgentEntry.jwtSecretStored`) without
  decrypting. The single decryption point is
  `resolveAgentSecret()` (also in `lib/agents/agent-store.ts`), called
  only where the plaintext is genuinely consumed: JWT minting for
  self-managed agents in `lib/agents/registry.ts`, and the public
  read shape's tri-state (`toPublicAgent`). Catalog installs resolve
  their auth from the live template (whose already-resolved secret
  wins over the row copy), and builder agents use the platform env —
  so their row copies are never decrypted at all.
- **Plaintext fallback (solo mode only):** when `DB_ENCRYPTION_KEY` is
  unset, secrets are stored as plaintext — but since the SaaS-hardening
  pass, boot REFUSES without the key everywhere except solo mode
  (`AUTH_DISABLED=true`, instrumentation.ts throws with the fix in the
  error). The fallback keeps a bare `docker-compose up` local playground
  working; any deployment with real tenants cannot boot plaintext.
  Writes without a key still warn once per process (the solo path).
- **Boot backfill** (`lib/crypto/backfill.ts`, wired into
  `instrumentation.ts`): idempotent pass that re-encrypts legacy
  plaintext rows (`jwt_secret NOT LIKE 'enc:v1:%'`) so existing
  deployments are protected without re-editing every agent. Skipped
  (with warning) when no key is configured.
- **Honest undecryptable state:** a rotated/missing key or tampered
  value makes `resolveAgentSecret` report `"undecryptable"` — never a
  silent degrade to secret-less, which read as a deliberate
  configuration choice. The failure logs **once per process** per agent
  (not per list load), the admin edit form shows a re-save nudge, and a
  self-managed JWT agent in that state **fails its runs fast** with an
  actionable message (the registry registers a run middleware that
  throws before any request reaches the backend) instead of calling the
  backend headerless and surfacing a confusing 401. The agent stays
  listed — a throw/skip at listing time would crash the client's
  "Agent not found after runtime sync". Catalog installs are unaffected
  while their template resolves (the live template's secret is used);
  a tombstoned install falls back to its row copy and hits the same
  fast-fail. Degrading a READ must never degrade the STORED value:
  updates (`updateAgent`, and `updateTemplate` for templates) preserve
  the raw stored value byte-for-byte when a patch supplies no new
  secret, so an unrelated edit (a rename) can't turn a key-rotation
  mismatch into permanent secret loss — entering a fresh secret remains
  the recovery path.
- **Key rotation:** changing `DB_ENCRYPTION_KEY` invalidates existing
  ciphertexts (GCM auth fails). Re-save each agent's JWT secret after
  rotation (the value itself doesn't change — only the encryption key);
  the admin edit form's undecryptable warning is the checklist.

## Builder-origin agents

Migration 0013 adds builder provenance to the same `agents` table. Rows
created through the agent builder
([agent-builder.md](./agent-builder.md) — full details there) carry:

- `origin: "builder"` — provenance. `manual`/`template` are the
  admin-created rows; `template` is a legacy label for pre-0013 rows
  (catalog installs are distinguished by `sourceTemplateId`, not origin).
- `authorUserId` — the member who created it (attribution survives
  membership changes). Null for manual/template rows.
- `remoteAgentId` — the AgentOS-side component id. tackui's own ids stay
  server-generated; the AgentOS component id mirrors it. Run/edit
  requests to the AgentOS use this id.
- `requirements` — a JSON snapshot of what a RUNNER needs to run the
  agent (`{ model: {provider, id, platformTier}, tools: [{name,
  requiresKey?, provider?, platformFallback?}], connectors: [{id, name}] }`),
  written at create/update from the definition tackui itself built. The
  AgentOS stored config is the source of truth; this snapshot only powers
  the pre-run run gate so run requests need no AgentOS round-trip.
  Snapshots that predate the `provider`/`platformFallback` tool fields
  parse fail-closed (provider re-derived from the dep key, fallback
  false). Connector snapshots that predate the id form carry names —
  they resolve against nothing and 402 until the agent is re-saved.
  When the gate refuses a run it aggregates the remedies into the 402:
  a missing connector needs an org admin to add it (and the agent
  re-saved in the agent builder); an unreadable connector token needs
  the admin to re-enter it.

How they differ from manual/template agents at run time:

- **Endpoint resolution:** the runtime recomputes
  `{AGENTOS_BASE_URL}/agui/{remoteAgentId}` per request (so an
  `AGENTOS_BASE_URL` change takes effect without rewriting rows) instead
  of reading the stored `endpoint`. When the platform is unconfigured,
  builder agents resolve to nothing rather than half-running.
- **Auth:** the JWT is minted with `AGENTOS_JWT_SECRET` (platform env),
  `sub` = the running user, `scopes: ["app:user"]`, and `agent_id` =
  the target component id — the dispatcher refuses (403) a
  claim-bearing token addressed at a different component, so a minted
  run token only works for its own agent (manual/template tokens carry
  no `agent_id`; the claim means nothing to third-party backends). The
  stored row carries no `jwtSecret` — a platform secret rotation is
  transparent.
- **Dependencies:** the definition carries requirement *declarations*
  only; the runner's BYOK keys and the org's connector tokens are
  resolved per-run and delivered as AG-UI context items (see
  [agent-builder.md](./agent-builder.md#run-gate--libagentsrun-gatets)).
- **Permissions:** members can read builder agents via the org's
  `GET /api/agents`; only the author can edit or delete them
  (PATCH/DELETE `on /api/agents/builder/[id]`), unlike manual agents
  (admin-gated) and catalog installs (fully locked).

## Future / extension points

- **RS256 (asymmetric) JWT auth** — v1 uses HS256 (symmetric shared
  secret). RS256 lets the private key never leave tackui (backend holds
  only the public key), but requires PEM key management + rotation
  story. Add as an alternative `jwtAlgorithm` field per agent.
- **JWT audience claims** — v1 sends only `sub` (who the user is) +
  optional `scopes` (what the backend allows). An audience (`aud`) claim
  is deliberately omitted — add an optional `jwtAudience` field if a
  backend genuinely requires it (rare).
- **Per-agent ACL (`agent_acl` table)** — restrict specific agents to
  specific users/groups (e.g. HR agent only visible to HR team). Group
  resolution should delegate to the IdP (OIDC token claims) when SSO is
  configured, falling back to an app-managed group table for
  email/password only. Separate from org_id (which is isolation, not
  sharing).
