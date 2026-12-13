# Connections (third-party OAuth)

A connection is a **personal** third-party account a builder agent acts
through on the user's behalf. Etsy is the first provider: every seller
registers their own Seller App (BYO), completes the PKCE OAuth flow, and
their agents get an access token per run. The platform never holds a
Seller App, never has a multi-shop token, and never sees another seller's
data.

The subsystem spans migration `0024_oauth_connections.sql`, the store and
resolver in `lib/integrations/`, the Etsy OAuth/token broker in
`lib/integrations/etsy/`, the routes under `app/api/connections/`, the
`/app/connections` page, and the builder/mission surfaces that consume
`requirements.tools[].connection`.

## The model

- One row per **`(user_id, provider)`** — not per org. An Etsy Seller App
  is personal (it can only connect the shop of the person who registered
  it), and a user who switches orgs keeps their connection. `org_id`
  records where the connection was created for audit/display; it is not
  an access boundary.
- `app_source` is `byo` today. A managed `platform` app is additive and
  gated on Etsy's Personal App + Commercial Access approval.
- App credentials and tokens are **encrypted at rest** (`encryptSecret`)
  and **write-only**: every API response carries presence booleans and
  display fields, never the keystring, shared secret, or tokens.
- Saving new app credentials **invalidates the existing grant** — the
  refresh token belongs to the old app — so tokens, shop, and scopes are
  cleared and the row returns to `disconnected`. The UI confirms before
  replacing a saved app.
- Etsy has **no sandbox**. Tests mock HTTP; manual testing uses the real
  shop in Developer Mode with **draft** listings. Never point CI at Etsy.

## Schema (`0024_oauth_connections.sql`)

`oauth_connections`:

- `id` (uuid text), `user_id`, `org_id`, `provider`
- `app_source` (`byo` | `platform`), `app_name`
- `keystring_encrypted`, `app_secret_encrypted`
- `refresh_token_encrypted`, `access_token_encrypted`, `access_expires_at`
- `scopes TEXT[]`, `shop_id`, `shop_name`
- `status` (`disconnected` | `connected` | `needs_reauth` | `error`),
  `last_error`
- `created_at`, `updated_at`; `UNIQUE (user_id, provider)`

`oauth_states` — short-lived PKCE/CSRF rows, deliberately not cookies so a
callback that lands on any web process can finish the flow:

- `state_hash` (PK), `user_id`, `provider`
- `code_verifier_encrypted`, `return_to`, `expires_at`, `created_at`

State rows expire after 10 minutes; creation opportunistically prunes
expired rows, and the callback's atomic `DELETE` is the single-use
guarantee.

Status meanings: `disconnected` (no usable grant — app saved or not),
`connected` (grant + shop + refresh token present), `needs_reauth` (Etsy
rejected the grant; the user must reconnect), `error` (a setup/verification
failure kept for display).

## Routes

| Method | Path | Auth | Limit | Purpose |
| --- | --- | --- | --- | --- |
| GET | `/api/connections/:provider` | session | `agentRead` | status + app presence |
| PUT | `/api/connections/:provider/app` | session | `connectionMutate` | save/rotate BYO app credentials |
| DELETE | `/api/connections/:provider` | session | `connectionMutate` | remove the app and its grant |
| GET | `/api/connections/:provider/authorize` | session | `connectionMutate` | start PKCE OAuth |
| GET | `/api/connections/:provider/callback` | state row | `connectionMutate` (by state user) | finish OAuth |
| POST | `/api/connections/:provider/test` | session | `connectionMutate` | verify by resolving the shop |

A provider outside the registry answers 404 `CONNECTION_PROVIDER_UNKNOWN`.
Every response is `Cache-Control: no-store`, and errors never include a
stored secret.

### Authorize (`GET .../authorize`)

1. `return_to` is validated to a relative path or same-origin absolute
   URL (`safeReturnTo`); an off-site value falls back to
   `/app/connections` — never an open redirect.
2. The row must have both app halves, otherwise the route redirects back
   with `connection=error&reason=app_credentials`.
3. A random `state` and a 43–128 char PKCE verifier are generated;
   `code_challenge = base64url(sha256(verifier))`. The state is stored
   **hashed**, the verifier **encrypted**, with the validated return path.
4. The redirect origin is built from `BETTER_AUTH_URL` (not the request
   `Host` header) so the callback URI matches the one registered in
   Etsy's portal byte-for-byte. The URI must be **https** and an exact
   match — a self-hoster on `http://localhost:3000` cannot complete the
   flow directly and needs a TLS proxy or tunnel.
5. Etsy's authorize URL is opened with `client_id=<keystring>`,
   `redirect_uri`, `state`, `code_challenge`, `code_challenge_method=S256`,
   and the minimum scopes `listings_r listings_w shops_r`.

### Callback (`GET .../callback`)

Etsy's cross-site redirect may not carry the session cookie, so the
**state row is authoritative**. The route:

1. Looks up and atomically deletes the state row (hashed lookup,
   unexpired). Missing/replayed → 400 `CONNECTION_STATE_INVALID` before
   any token exchange.
2. Applies the per-user `connectionMutate` limit to the state's user.
3. Rejects a provider mismatch (403) and, when a session *does* ride
   through, a session user that differs from the state's user (403).
4. A provider `error` (e.g. `access_denied`) redirects with
   `connection=error&reason=denied` without exchanging anything.
5. Exchanges the code at Etsy's token endpoint (form-encoded, verifier,
   app credentials), resolves the shop by the owner-user-id prefix on the
   access token (`GET /users/{user_id}/shops` — `shop_id` is not known
   yet, so `GET /shops/{shop_id}` would be circular), and stores the
   grant, expiry, scopes, and shop.
6. Auto-resolves open `needs_connection` blockers for this user/provider.
   A failure there is logged but does not undo the stored grant; the
   card's "Check again" re-runs the resolve.

Failures redirect to the return path with a reason code:
`app_credentials`, `denied`, `oauth` (Etsy rejected the exchange), or
`transport` (network/timeout). The UI maps these to safe copy.

`proxy.ts` exempts exactly `/api/connections/<provider>/callback` from the
cookie gate **after** the global flood counter; the authorize/setup routes
still require a session, and lookalike paths stay gated.

### Test (`POST .../test`)

Resolves the connection's shop through Etsy using a brokered access token
and refreshes the display name. `409 CONNECTION_NOT_READY` with a `stage`
until the app and grant exist, `409 CONNECTION_NEEDS_REAUTH` when Etsy
rejected the grant, and `502 CONNECTION_TEST_FAILED` (safe copy, no
tokens) for a transient upstream failure. The setup card's "Check again"
uses this route.

## Token broker (`lib/integrations/etsy/tokens.ts`)

Only the broker refreshes Etsy tokens; the toolkit never does. For each
run the broker:

1. Opens a transaction and takes the row `FOR UPDATE` — the lock
   serializes concurrent refreshes across web and worker processes; the
   second waiter sees the first one's fresh token.
2. Returns the stored access token when it is valid for more than five
   minutes.
3. Refreshes otherwise (`grant_type=refresh_token`, `client_id`, the
   saved refresh token, `x-api-key`). Etsy rotates the refresh token, so
   the new token and expiry are persisted **inside the same
   transaction**.
4. `invalid_grant` / a 400 marks `needs_reauth` and throws
   `ConnectionNeedsReauthError`. A network failure throws
   `ConnectionRefreshFailedError` without poisoning the row — the next
   attempt retries.

The run gate turns both errors into a retryable `needs_connection`
blocker, not a failed cycle.

## `requirements.tools[].connection` and the run gate

The connection marker travels end to end:

1. `agent-builder/discovery.py` scans the local `toolkits` package with
   the same class/credential derivation as `agno.tools.*`. The module
   leaf is the provider slug (`toolkits/etsy.py` → `etsy`), so the
   derived dep keys stay `etsy_keystring` / `etsy_shared_secret`. A class
   that sets `connection_provider = "etsy"` is recorded as a connection
   toolkit.
2. `platform_tools_payload` emits `"connection": "etsy"`.
3. `AgentosTool.connection` carries it; `buildRequirements` copies it
   into the agent's snapshot (`requirements.tools[].connection`).
4. `lib/agents/run-gate.ts` resolves each connection **once per
   provider**, adds the reserved deps/context items, and skips those
   tools in the generic credential loop:
   - `etsy_keystring`, `etsy_shared_secret`
   - `etsy_access_token` (minted by the broker this run)
   - `etsy_shop_id`

A not-ready connection becomes one structured blocker per provider:

| Stage | Code | Meaning |
| --- | --- | --- |
| `app_credentials` | `CONNECTION_APP_MISSING` | save the Seller App pair |
| `oauth` | `CONNECTION_OAUTH_MISSING` | connect the shop / reconnect |
| `scopes` | `CONNECTION_SCOPES_MISSING` | reconnect and approve the scopes |
| — | `CONNECTION_UNSUPPORTED` | the snapshot names a provider the app lacks |

Blocker `meta` carries `provider`, `stage`, `scopes`,
`hasAppCredentials`, and the same-origin `authUrl`. The mission worker
maps the structured blocker onto a `needs_connection` mission blocker, so
a mission pauses on a card instead of burning cycles.

`lib/credentials/catalog.ts` **excludes** connection-backed toolkits: the
OAuth flow owns their secrets, so `/credentials` has no form for them.
The builder palette instead shows a "Requires Etsy connection" badge
linking to `/app/connections`.

## UI

- **`/app/connections`** (`components/connections-page.tsx`), linked from
  the account menu. Shows status, the exact https callback URL to
  register (copy button), the keystring/shared-secret form (replace
  confirms because it drops the grant), "Connect account" (authorize),
  "Check again" (test), and disconnect (confirms).
- **Mission blocker card** — a `needs_connection` blocker renders the
  provider, stage, scopes, and an inline app-credentials form when the
  app is missing. "Connect account" navigates to the authorize route;
  "Check again" re-resolves the blocker against live state; "Manage
  connections" opens `/app/connections`.
- The OAuth callback returns to the validated path with
  `?connection=connected|error&reason=...`; the page turns that into a
  notice and strips it from the URL so a reload cannot replay stale copy.

## Etsy specifics

- Phase 1 tools: shop, buyer/seller taxonomy, list/get listing, create
  draft listing, image upload, update listing. Nothing publishes, spends,
  or deletes. Publishing/inventory/delete are phase 2 behind mission tool
  approval.
- Scopes are frozen at consent: request the minimum now
  (`listings_r listings_w shops_r`); adding `listings_d`, `transactions_r`,
  or `shops_w` forces a reconnect. Do not request buyer email.
- `create_draft_listing` and `update_listing` are form-encoded (Etsy v3
  rejects JSON bodies) and drafts always send `type=download`.
- Image upload fetches the artifact by id from
  `<MISSION_CALLBACK_BASE_URL>/api/artifacts/<id>` with the mission token
  — never an agent-supplied URL — and enforces PNG/JPEG/GIF + 1 MB.
  Interactive chat has no mission token, so image upload is
  mission-only.
- Every request sends `x-api-key: <keystring>:<shared_secret>` and
  `Authorization: Bearer <token>`. A missing app half or token is refused
  **before** a request; a 401 raises a readable "end this cycle with
  `continue`" error rather than retrying the dead token.

## Environment

- `DB_ENCRYPTION_KEY` — required for the encrypted app/token/state rows.
- `BETTER_AUTH_URL` — the public https origin used to build the callback
  URI. It must match the Etsy portal registration exactly.
- `MISSION_CALLBACK_BASE_URL` — required for mission image upload (the
  internal artifact fetch).
- Test-only overrides: `ETSY_API_BASE_URL`, `ETSY_OAUTH_TOKEN_URL`,
  `ETSY_OAUTH_AUTHORIZE_URL`; `ETSY_KEYSTRING` / `ETSY_SHARED_SECRET` are
  local-test fallbacks and stay unset in production.

## Security notes

- PKCE + hashed single-use state rows; the verifier is encrypted at rest.
- The callback is cookie-less by design but flood-limited and available
  only on the exact callback suffix; every other connections route still
  requires a session.
- `return_to` is same-origin only (open-redirect guard); the redirect
  origin comes from `BETTER_AUTH_URL`, not the request Host header.
- Secrets never appear in responses, logs, blocker payloads, or toolkit
  error text. Decryption failures are treated as absent, not echoed.
- Rate limits: `agentRead` for status, `connectionMutate` for app save,
  authorize, callback, test, and disconnect.
- Only the broker refreshes, under a row lock, so a rotation cannot be
  lost or double-spent across processes.

## Testing

Etsy has no sandbox, so every test mocks the HTTP boundary. The broker's
refresh/rotation, concurrent-refresh, and `needs_reauth` commit assertions
run on real Postgres (pg-mem cannot model `FOR UPDATE` or cross-statement
`ROLLBACK`). Store, readiness, and OAuth-state tests run on pg-mem; the
callback's atomic delete is covered where real Postgres is required.

```bash
npx vitest run lib/integrations app/api/connections proxy.test.ts \
  lib/agents/run-gate.test.ts lib/credentials/catalog.test.ts \
  components/builder components/missions components/connections-page.test.tsx
cd agent-builder && uv run pytest -q tests/test_etsy_toolkit.py \
  tests/test_discovery_local_toolkits.py
```

The broker suite includes a real-Postgres concurrent-refresh case; the
Etsy toolkit suite uses `httpx.MockTransport` and asserts form encoding,
`type=download`, header shape, 401/429 behavior, and that no token or app
secret reaches an error string.

## Where things live

- `lib/db/migrations/0024_oauth_connections.sql` — tables
- `lib/integrations/connections.ts` — store, readiness, resolver,
  OAuth-state rows
- `lib/integrations/etsy/oauth.ts` — PKCE, authorize URL, code exchange,
  refresh, shop lookup
- `lib/integrations/etsy/tokens.ts` — access-token broker
- `lib/integrations/oauth.ts` — redirect URI + same-origin return helpers
- `app/api/connections/[provider]/**` — REST routes
- `app/app/connections/page.tsx`, `components/connections-page.tsx` — UI
- `components/missions/blocker-card.tsx` — connection blocker card
- `lib/agents/run-gate.ts`, `lib/credentials/catalog.ts` — consumption
- `agent-builder/toolkits/etsy.py` — Etsy toolkit
- `agent-builder/discovery.py`, `catalog_state.py` — discovery/payload
