# Connections (third-party OAuth)

For the Composio-backed Apps catalog and per-agent app access, see [Apps](apps.md).

A connection is a **personal** third-party account a builder agent acts
through on the user's behalf. Etsy is the first provider: every seller
registers their own Seller App (BYO), completes the PKCE OAuth flow, and
their agents get an access token per run. The platform never holds a
Seller App, never has a multi-shop token, and never sees another seller's
data.

Connection failures show provider-specific recovery copy. Declined grants and
expired access use the normal reconnect flow.

The connection layer is **provider-agnostic**. A small adapter registry
owns everything that differs between providers — consent URL, code
exchange, refresh call, account lookup, run-time dep keys, and UI copy.
The store, token broker, routes, blocker resolution, and connections page
never branch on a provider slug. Etsy is adapter #1; adding a provider is
one adapter module plus one registry entry.

The subsystem spans migration `0024_oauth_connections.sql` (generalized
column names in `0026_generalize_oauth_connection_columns.sql`), the store
and resolver in `lib/integrations/`, the provider adapters in
`lib/integrations/providers/`, the generic token broker in
`lib/integrations/tokens.ts`, the Etsy OAuth helpers in
`lib/integrations/etsy/`, the routes under `app/api/connections/`, the
`/app/connections` page, and the builder/mission surfaces that consume
`requirements.tools[].connection`.

## The model

- One row per **`(user_id, provider)`** — not per org. A provider app is
  personal (an Etsy Seller App can only connect the shop of the person who
  registered it), and a user who switches orgs keeps their connection.
  `org_id` records where the connection was created for audit/display; it
  is not an access boundary.
- `app_source` is `byo` today. A managed `platform` app is additive and
  would be gated on the provider's commercial-access approval.
- App credentials and tokens are **encrypted at rest** (`encryptSecret`)
  and **write-only**: every API response carries presence booleans and
  display fields, never the app key, app secret, or tokens.
- Saving new app credentials **invalidates the existing grant** — the
  refresh token belongs to the old app — so tokens, account, and scopes
  are cleared and the row returns to `disconnected`. The UI confirms
  before replacing a saved app.
- Provider slugs are **closed registry keys**, never free-form tenant
  input. `isConnectionProvider()` uses `Object.hasOwn`, so `__proto__`,
  `toString`, and case variants are rejected as unknown providers.
- Etsy has **no sandbox**. Tests mock HTTP; manual testing uses the real
  shop in Developer Mode with **draft** listings. Never point CI at Etsy.

## Provider adapters

`lib/integrations/providers/types.ts` defines the contract. An adapter
supplies:

| Member | Responsibility |
| --- | --- |
| `provider` | registry key / `[provider]` URL segment / DB value |
| `meta` | public label, app label, account noun, required scopes, authorize path, UI copy + form fields |
| `parseAppCredentials(body)` | validate the provider's app form and map it onto the generic `appKey` / `appSecret` pair |
| `buildAuthorizeUrl(input)` | build the consent URL from the app key, redirect URI, state, PKCE challenge, scopes |
| `exchangeCode(input)` | exchange the authorization code for a grant |
| `refreshToken(input)` | refresh an expiring grant |
| `fetchAccount(input)` | resolve the connected account (Etsy: the owner's shop) |
| `buildRunDeps(input)` | emit the toolkit's context items and reserved dep keys |
| `isInvalidGrantError(err)` | true only when the grant is dead (reconnect) |
| `isOAuthError(err)` | true for a provider-authorised OAuth failure (safe copy) |

`ui.fields` is a non-empty tuple: the store's readiness gate requires an
app key/secret pair, so every registered provider must collect one.

`lib/integrations/providers/index.ts` is the only list every layer
consults: routes validate the path against it, the store/readiness layer
reads its metadata, the broker picks its adapter, and the connections UI
renders its public metadata. `lib/integrations/providers/etsy.ts` is the
reference adapter.

Adding a provider:

1. Add `lib/integrations/providers/<slug>.ts` implementing the contract.
2. Register it in `lib/integrations/providers/index.ts` (adapter map and
   metadata map).
3. Make its toolkit's discovery set `connection_provider = "<slug>"`, and
   have `buildRunDeps` emit the dep keys that toolkit reads.
4. Add tests for the adapter (authorize URL, parse mapping, run deps) and
   one end-to-end route test with the mocked HTTP boundary.

No route, store, broker, blocker, or UI change is required. The Etsy
adapter is also a worked example of preserving an existing toolkit
contract while generalizing the platform: it still emits `etsy_keystring`,
`etsy_shared_secret`, `etsy_access_token`, and `etsy_shop_id`.

## Schema (`0024_oauth_connections.sql`, renamed in `0026`)

`oauth_connections`:

- `id` (uuid text), `user_id`, `org_id`, `provider`
- `app_source` (`byo` | `platform`), `app_name`
- `app_key_encrypted`, `app_secret_encrypted` (the BYO app pair)
- `refresh_token_encrypted`, `access_token_encrypted`, `access_expires_at`
- `scopes TEXT[]`, `account_id`, `account_name`
- `status` (`disconnected` | `connected` | `needs_reauth` | `error`),
  `last_error`
- `created_at`, `updated_at`; `UNIQUE (user_id, provider)`

Migration `0026` only renames columns (`keystring_encrypted` →
`app_key_encrypted`, `shop_id` → `account_id`, `shop_name` →
`account_name`). Existing data is preserved.

`oauth_states` — short-lived PKCE/CSRF rows, deliberately not cookies so a
callback that lands on any web process can finish the flow:

- `state_hash` (PK), `user_id`, `provider`
- `code_verifier_encrypted`, `return_to`, `expires_at`, `created_at`

State rows expire after 10 minutes; creation opportunistically prunes
expired rows, and the callback's atomic `DELETE` is the single-use
guarantee.

Status meanings: `disconnected` (no usable grant — app saved or not),
`connected` (grant + account + refresh token present), `needs_reauth`
(the provider rejected the grant; the user must reconnect), `error` (a
setup/verification failure kept for display).

## Routes

| Method | Path | Auth | Limit | Purpose |
| --- | --- | --- | --- | --- |
| GET | `/api/connections` | session | `agentRead` | every registered provider + this user's live connection |
| GET | `/api/connections/:provider` | session | `agentRead` | status + public provider metadata |
| PUT | `/api/connections/:provider/app` | session | `connectionMutate` | save/rotate BYO app credentials |
| DELETE | `/api/connections/:provider` | session | `connectionMutate` | remove the app and its grant |
| GET | `/api/connections/:provider/authorize` | session | `connectionMutate` | start PKCE OAuth |
| GET | `/api/connections/:provider/callback` | state row | `connectionMutate` (by state user) | finish OAuth |
| POST | `/api/connections/:provider/test` | session | `connectionMutate` | verify by resolving the account |

A provider outside the registry answers 404 `CONNECTION_PROVIDER_UNKNOWN`.
Every response is `Cache-Control: no-store`, and errors never include a
stored secret. The list and single-provider responses carry the same
public metadata (`label`, `appLabel`, `accountNoun`, `ui.fields`, …), so
the page and the mission blocker card can render any provider without
their own hardcoded vocabulary.

### Authorize (`GET .../authorize`)

1. `return_to` is validated to a relative path or same-origin absolute
   URL (`safeReturnTo`); an off-site value falls back to
   `/app/connections` — never an open redirect.
2. The row must have both app halves, otherwise the route redirects back
   with `connection=error&reason=app_credentials&provider=<slug>`.
3. A random `state` and a 43–128 char PKCE verifier are generated;
   `code_challenge = base64url(sha256(verifier))`. The state is stored
   **hashed**, the verifier **encrypted**, with the validated return path.
4. The redirect origin is built from `BETTER_AUTH_URL` (not the request
   `Host` header) so the callback URI matches the one registered in the
   provider's portal byte-for-byte. For Etsy the URI must be **https** and
   an exact match — a self-hoster on `http://localhost:3000` cannot
   complete the flow directly and needs a TLS proxy or tunnel.
5. The adapter builds the consent URL. Etsy uses
   `client_id=<keystring>`, `redirect_uri`, `state`, `code_challenge`,
   `code_challenge_method=S256`, and the minimum scopes
   `listings_r listings_w shops_r`.

### Callback (`GET .../callback`)

A provider's cross-site redirect may not carry the session cookie, so the
**state row is authoritative**. The route:

1. Looks up and atomically deletes the state row (hashed lookup,
   unexpired). Missing/replayed → 400 `CONNECTION_STATE_INVALID` before
   any token exchange.
2. Applies the per-user `connectionMutate` limit to the state's user.
3. Rejects a provider mismatch (403) and, when a session *does* ride
   through, a session user that differs from the state's user (403).
4. A provider `error` (e.g. `access_denied`) redirects with
   `connection=error&reason=denied&provider=<slug>` without exchanging
   anything.
5. Calls `adapter.exchangeCode(...)`, then `adapter.fetchAccount(...)`,
   and stores the grant, expiry, scopes, and account. For Etsy the account
   lookup is `GET /users/{user_id}/shops` from the access-token prefix
   (`shop_id` is not known yet, so `GET /shops/{shop_id}` would be
   circular). Etsy currently returns the shop object directly; the
   adapter also accepts the older `{count, results:[...]}` wrapper.
6. Auto-resolves open `needs_connection` blockers for this user/provider.
   A failure there is logged but does not undo the stored grant; the
   mission blocker card's **Check again** retries the resolution.

Failures redirect to the return path with `provider=<slug>` and a reason
code: `app_credentials`, `denied`, `oauth` (the provider rejected the
exchange), or `transport` (network/timeout). The UI maps these to
provider-aware safe copy.

`proxy.ts` exempts exactly `/api/connections/<provider>/callback` from the
cookie gate **after** the global flood counter; the authorize/setup routes
still require a session, and lookalike paths stay gated.

### Test (`POST .../test`)

Uses a brokered access token and `adapter.fetchAccount(...)` to verify the
saved connection and refresh the account display name. `409
CONNECTION_NOT_READY` with a `stage` until the app and grant exist, `409
CONNECTION_NEEDS_REAUTH` when the provider rejected the grant, and `502
CONNECTION_TEST_FAILED` (safe copy, no tokens) for a transient upstream
failure. The Connections card's **Check connection** uses this route. The response
carries `account: { id, name, ...metadata }` (Etsy's metadata includes
`currency`), never a token.

## Token broker (`lib/integrations/tokens.ts`)

Only the broker refreshes connection tokens; a toolkit never does. For
each run the broker:

1. Resolves the provider adapter and its required scopes.
2. Opens a transaction and takes the row `FOR UPDATE` — the lock
   serializes concurrent refreshes across web and worker processes; the
   second waiter sees the first one's fresh token.
3. Returns the stored access token when it is valid for more than five
   minutes.
4. Refreshes otherwise by calling `adapter.refreshToken(...)`. Providers
   may rotate the refresh token (Etsy does), so the new token and expiry
   are persisted **inside the same transaction**.
5. `adapter.isInvalidGrantError(err)` marks `needs_reauth` and throws
   `ConnectionNeedsReauthError`. Any other failure throws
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
   provider**, adds the adapter's reserved deps/context items, and skips
   those tools in the generic credential loop. For Etsy:
   - `etsy_keystring`, `etsy_shared_secret`
   - `etsy_access_token` (minted by the broker this run)
   - `etsy_shop_id`

A future provider emits its own keys from `buildRunDeps`; the run gate
does not know their names.

A not-ready connection becomes one structured blocker per provider:

| Stage | Code | Meaning |
| --- | --- | --- |
| `app_credentials` | `CONNECTION_APP_MISSING` | save the provider's app pair |
| `oauth` | `CONNECTION_OAUTH_MISSING` | connect the account / reconnect |
| `scopes` | `CONNECTION_SCOPES_MISSING` | reconnect and approve the scopes |
| — | `CONNECTION_UNSUPPORTED` | the snapshot names a provider the app lacks |

Blocker `meta` carries `provider`, `stage`, `scopes`,
`hasAppCredentials`, and the same-origin `authUrl`; message copy comes
from the adapter's `label`, `appLabel`, `accountNoun`, and
`appFieldsSummary`. The mission worker maps the structured blocker onto a
`needs_connection` mission blocker, so a mission pauses on a card instead
of burning cycles.

`lib/credentials/catalog.ts` **excludes** connection-backed toolkits: the
OAuth flow owns their secrets, so `/credentials` has no form for them.
The builder palette instead shows a "Requires <provider> connection"
badge linking to `/app/connections`.

## UI

- **`/app/connections`** (`components/connections-page.tsx`) is linked from
  Account settings. The return to settings survives provider authorization.
  Connections renders one card
  per registered provider from server metadata. Register and save the app
  first, then authorize the account. A connected card leads with the account
  name, status, and **Check connection**. **Manage** contains the app
  credentials, callback URL, OAuth details, and disconnect. Replacing a
  saved app asks for confirmation because it drops the grant.
- Etsy requires HTTPS for the authorization callback and an exact match with
  the address registered for the Seller App. An HTTP preview can demonstrate
  the flow with a mock provider. For a real shop, set `BETTER_AUTH_URL` to the
  public HTTPS origin and copy the displayed callback into the Seller App.
  [Etsy authentication documentation](https://developers.etsy.com/documentation/essentials/authentication/#redirect-uris)
- **Mission blocker card** — a `needs_connection` blocker fetches
  `GET /api/connections/:provider` for the same metadata, renders the
  provider's app form fields when the app is missing, and then "Connect
  account" / "Check again" / "Manage connections". The authorize target
  comes from the blocker's adapter-declared `authUrl` (falling back to the
  metadata `authorizePath`) — the card never builds a provider route from a
  slug. If the metadata request fails, the snapshot's `hasAppCredentials`
  still decides between the app form and the connect action, with a retry
  for the setup details, so a degraded status route cannot hide the one
  action that unblocks the mission. Saving is a generic
  `{ [field.key]: value }` PUT; the adapter validates and maps it.
- The OAuth callback returns to the validated path with
  `?connection=connected|error&reason=...&provider=<slug>`; the page turns
  that into provider-aware copy and strips the result parameters from the
  URL. When Chat opens setup, the connection card is focused and the
  conversation return survives consent. **Back to conversation** opens the
  original thread and restores the draft in the same tab.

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
- The Etsy adapter maps its `keystring` / `sharedSecret` form onto the
  generic app pair and emits the `etsy_*` dep keys the existing toolkit
  expects. Etsy's own OAuth helpers (`lib/integrations/etsy/oauth.ts`)
  remain the HTTP boundary the adapter calls.

A mission owner can bind a paid-order trigger to their connected Etsy shop.
The Etsy developer portal sends a signed `order.paid` event with the receipt
identifier. This setup uses the existing connection and does not request
additional OAuth scopes. See [mission event triggers](missions.md#event-triggers)
for setup.

## Environment

- `DB_ENCRYPTION_KEY` — required for the encrypted app/token/state rows.
- `BETTER_AUTH_URL` — the public https origin used to build the callback
  URI. It must match the provider portal registration exactly.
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
- Rate limits: `agentRead` for the list/status routes, `connectionMutate`
  for app save, authorize, callback, test, and disconnect.
- Only the broker refreshes, under a row lock, so a rotation cannot be
  lost or double-spent across processes.
- Provider metadata is public by construction: it is copy and field
  labels, never a stored value. The UI never receives an app key, app
  secret, access token, or refresh token.

## Testing

Etsy has no sandbox, so every test mocks the HTTP boundary. The adapter
registry tests pin dispatch (including prototype-key rejection), the app
form mapping, and the Etsy dep-key contract. Route tests exercise the
generic handlers end to end with Etsy as the adapter. The broker's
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

- `lib/db/migrations/0024_oauth_connections.sql`,
  `0026_generalize_oauth_connection_columns.sql` — tables
- `lib/integrations/providers/types.ts` — the adapter contract
- `lib/integrations/providers/etsy.ts` — the Etsy adapter
- `lib/integrations/providers/index.ts` — the registry
- `lib/integrations/connections.ts` — store, readiness, resolver,
  OAuth-state rows, public metadata
- `lib/integrations/tokens.ts` — generic access-token broker
- `lib/integrations/etsy/oauth.ts` — Etsy PKCE, authorize URL, code
  exchange, refresh, shop lookup
- `lib/integrations/oauth.ts` — PKCE primitives, redirect URI,
  same-origin return helpers
- `app/api/connections/**` — REST routes
- `app/app/connections/page.tsx`, `components/connections-page.tsx` — UI
- `components/missions/blocker-card.tsx` — connection blocker card
- `lib/agents/run-gate.ts`, `lib/credentials/catalog.ts` — consumption
- `agent-builder/toolkits/etsy.py` — Etsy toolkit
- `agent-builder/discovery.py`, `catalog_state.py` — discovery/payload
