# platform-os

The multi-tenant AgentOS that remotely-created agents run on. Runs beside the
frontend (same host or docker network); the frontend proxies two
service-token endpoints from it to render the agent builder:

- `GET /platform/models` — the model picker catalog
- `GET /platform/tools` — the tool palette + BYOK provider list

plus an admin-scope catalog API (`/platform/available`,
`GET|PUT /platform/catalog/{models,tools}`, `POST /platform/test/model`)
that the frontend's admin page (`/admin/platform`) proxies, and the
connector-registry admin API (`GET /platform/connectors`,
`PUT|DELETE /platform/connectors/{connector_id}`) that the run client's
server pushes to ([Connector registry](#connector-registry)).

## Configure the catalog

**The catalog is data, not code.** The platform admin ticks checkboxes
(providers, toolkits) and types model ids in the frontend's admin page; the
change goes live on the next request — no code, no env edits, no redeploy.
Everything else (credential contracts, function lists, env keys) is
derived automatically.

There is **no seed**: the catalog tables start EMPTY on a fresh deployment.
A freshly deployed service offers nothing until the admin enables entries —
an operator who configures nothing gets a builder that offers nothing,
rather than one that silently spends keys or reaches the internet. After
deploying, tick the boxes once; the rows persist in the service's Postgres
(`DATABASE_URL` — the catalog's `public`-schema tables beside agno's `ai`
schema; agno creates its schema and tables on demand, the catalog's DDL
runs at boot).

### Where offerings come from (discovery)

At boot the service scans everything agno ships on THIS deployment
(`agno.models.*`, `agno.tools.*`). The scan is fail-closed:

- A module that cannot import (its pip package isn't installed) does not
  exist here: not in the menu, one boot-log line. `uv add` the package and
  restart to offer it.
- A class that cannot be constructed does not appear either.
- A module that exports several model classes offers EACH one — no
  canonical pick. agno's `openai` module ships the chat-completions and
  Responses API doors (plus the generic `OpenAILike`/`OpenResponses`
  adapters a self-hoster can point at their own server); each becomes its
  own provider with its own slug, derived from where agno defines the
  class — the module's own file keeps the bare module slug
  (`openrouter`, `xai`, `deepseek` — the class in
  `deepseek/deepseek.py`), any other file gets
  `<module>-<file>` (`openai-chat`, `openai-responses`,
  `azure-openai-responses`). Nothing is hand-picked and nothing can flip:
  no "primary class" heuristic exists. One vendor's doors share the
  vendor's single credential — dep keys derive from the agno module,
  not the slug — and the registry binds component configs by
  `(id, class name)`, so the same model id under two doors resolves
  exactly.
- Toolkits are constructed once with throwaway dummy credentials purely to
  read their identity, function list, and json-schema parameters; the
  dummies never reach the network.
- This service's own `toolkits/` package is scanned with the same class and
  credential derivation as `agno.tools.*`; the module leaf is the provider
  slug (`toolkits/etsy.py` → `etsy`, so dep keys are `etsy_keystring` /
  `etsy_shared_secret`). A class that sets `connection_provider` takes its
  credentials from a platform-managed connection (OAuth); the platform
  payload carries the marker as `connection`.

So the admin menu shows exactly what this deployment can actually serve —
nothing dead is ever offered.

### Model entries

One per line in the provider's textarea:

```
provider:model-id[:tier][:key=value ...]
```

Inside a provider's own block the prefix may be omitted
(`gpt-4o-mini:tier`, `z-ai/glm-5.3-flash:max_tokens=8192`). The provider
prefix is split off once; the remaining tokens are read right-to-left —
trailing `tier` flags and `key=value` pairs are popped from the end and
whatever is left joined by ":" is the model id, so ids may contain colons
themselves (`openrouter:meta-llama/llama-3.1-8b-instruct:free`,
`openai-chat:llama3:8b`) and round-trip exactly what the frontend's admin page sends.
Ids never carry `=`: an attribute token must come after the id — an entry
like `openrouter:…:max_tokens=100:free` (attribute typed before the
`:free` suffix) is rejected rather than glued into a bogus id that would
mutate on the next save. A `tier` token typed mid-id
(`openai-chat:model:tier:free`) is rejected the same way: the flag belongs after
the id, and the old parse silently glued `tier` into the id while dropping
the flag. Empty segments are rejected too — a doubled colon
(`openai-chat::gpt-4o`) is a 400, not a silently repaired entry (the client's
`modelEntryText` rebuilds entries from parsed rows, so it can never emit
either shape; the guards catch hand-typed and hand-edited input).
Attributes are validated against the provider class's own dataclass fields
at save time — an unknown or mistyped attribute is rejected, never served.
Credential-shaped attributes (`api_key`, tokens, secrets) are rejected
outright: entries carry no secrets — model keys come from the platform's
own env vars or the run's BYOK delivery. The same rejection is re-applied
at rebuild time to rows written by other means (direct DB edits), so a
hand-inserted secret row is skipped, never served. The `:tier`
flag marks platform-key-eligible models (dormant for builder runs, which
are 100% BYOK; it wakes with Phase 3 publishing).

The same model id may exist under **different providers** — that is the
doors feature (one vendor's chat-completions and Responses API doors both
serve `gpt-5.6-luna`). What must stay unique is the registry **binding
pair** `(id, effective name)`: the registry resolves a config by
`get_model(id, name)`, so two rows sharing both would be
indistinguishable and one would silently win. The save rejects a binding
collision naming both providers (one vendor's doors bind under distinct
class names, so they never collide; a hand-set `name=` attribute or two
same-named classes across modules would). The same id twice under ONE
provider is rejected too — the composite PK would reject it anyway, but
the 400 names the duplicate.

Key-independence still holds: an enabled model is listed and servable
whether or not its platform key is set — the platform key only decides
`platform_tier` ("the platform key pays for this"), which requires the
tier flag AND the provider's env key actually set.

### Tool credential contracts

Derived from each toolkit's own source: `<slug>_<constructor-arg>` —
`tavily_api_key`, `x_consumer_key`. Runners' keys arrive per run under
those dep keys; the platform env key (the same one the toolkit itself
would read, e.g. `TAVILY_API_KEY`) is the fallback. Keyless toolkits
(calculator, duckduckgo) work for everyone.

Keyed toolkits are NEVER shared registry instances — they are constructed
fresh per run with the run's resolved credentials passed to the stock
constructor. A missing credential skips that toolkit's functions for the
run (the client's pre-run gate is the real guard). A toolkit that reads a
credential-shaped env var with no constructor argument has no delivery
path: it shows in the admin list but cannot be enabled.

### Disabling stops agents

Disabling a model or toolkit does not just hide it from the picker — the
registry loses it, so EXISTING agents referencing it stop running it (the
run fails closed). The same applies when a row becomes unconstructible
after an agno upgrade: warned and skipped at rebuild, never served dead.
Rows for offerings this deployment can no longer produce stay visible in
the admin page so they can be cleared.

### Model test button

`POST /platform/test/model` sends one `"hi"` completion straight to the
provider through the platform's own env key — the model object only, no
agent, no tools. It answers one question: does this id exist and does the
platform key work? Green before enabling; runners still bring their own
keys for BYOK runs. The probe is capped wherever the model class accepts
it (30s timeout, a small `max_tokens` budget) so one bad id cannot hold
the request — the frontend's proxy already times out at 10s, and the OpenAI
SDK's own default is ~10 minutes. An explicitly typed attribute keeps its
value.

### Storage

Both stores live in the one Postgres `DATABASE_URL`: agno's `ai` schema
(components + sessions; schema and tables are created by agno on demand)
and the catalog's `public`-schema tables (DDL runs at boot, idempotent).
Model `attrs` are a native JSONB column — malformed JSON is rejected by the
database at write time, so an unparseable-attrs row cannot exist (the old
sqlite TEXT column needed a skip-on-read guard for that; JSONB is the
stronger guarantee). The knowledge store adds two more: the
`public.builder_knowledge` vector table (created on first use — this is
where `CREATE EXTENSION vector` runs) and agno's `ai.agno_knowledge`
contents rows (status/size/dates; created by agno on first use).

## Connector registry

**The registry stores URLs, never tokens.** The `platform_connector` table
(beside the catalog's own tables in the same Postgres, `public` schema) maps
each connector's tackui-side id — globally unique, because connector NAMES
are org-scoped and collide across orgs while the platform has no org concept
— to the MCP endpoint's attach URL plus an optional cosmetic label (the
org-facing connector name, carried for the admin/debug surfaces). Connector
credentials are per-run dependencies: the run client delivers
`{connector_id: {token}}` in the run's context and the dispatcher attaches
them per run — tokens never touch this service's storage, and nothing in
this API can store one.

Exactly one client writes the registry in practice: the run client's server
(the frontend's backend), push-first-then-commit — the row must exist before
any local row references it. It pushes on connector create/edit and
belt-and-braces at agent save; the dispatcher resolves each run's attach
URLs from here and never takes a URL from the wire (see Known limitations).

All three endpoints below are admin-scope: a bearer JWT the frontend's
server mints as its service token (`scopes: ["app:superadmin"]`,
HS256-signed with the service's `JWT_SECRET`). Anonymous callers are 401; a
valid `app:user` token is 403. The routes' own checks answer 400s that name
the problem (`connector id must be 1-200 characters`,
`url must be an absolute http(s) URL`); request-body constraint violations —
a missing `url`, an over-long `url` or `label` — come back as sanitized 422s
(location, message, type; never the submitted value). Every write bumps the
catalog's revision counter, so the change is live on the next request — no
restart, the same mechanism as the catalog PUTs.

### `GET /platform/connectors` — the registry listing

The admin/debug view of what the dispatcher can currently resolve, sorted by
connector id:

```
{"connectors": [{"connectorId": "4b1f6c2e-8a47-4d0e-9b21-6f0a2c9d5e71",
                 "url": "https://mcp.example.test/mcp", "label": "GitHub"}]}
```

`label` is `null` when the client pushed none. The row shape has no place
for secrets: a listing can never carry tokens, whatever a writer submits.

```
curl -H "Authorization: Bearer $SERVICE_TOKEN" \
  http://localhost:7778/platform/connectors
```

### `PUT /platform/connectors/{connector_id}` — register/refresh one

Idempotent upsert keyed by the path id (1-200 characters). Repeated
identical PUTs are the normal case; a changed `url`/`label` replaces the
stored values, and there is always exactly one row per id (a re-push without
`label` clears it). Body:

- `url` (string, required, 1-2000 chars) — must be an absolute `http(s)`
  URL with a host. This endpoint checks the URL shape. AgentOS checks the
  resolved addresses when opening an MCP connection. Self-hosters who
  intentionally use a private MCP endpoint set `ALLOW_PRIVATE_ENDPOINTS=true`
  on AgentOS and TackUI. `SAAS_MODE=true` forces the public-only policy.
- `label` (string or null, optional, at most 200 chars) — cosmetic.

Response: `{"ok": true, "revision": <n>}` — the new revision. Unknown body
fields are ignored: the request model accepts `url` and `label` only, so no
extra field (a `token`) can reach the table.

```
curl -X PUT -H "Authorization: Bearer $SERVICE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"url": "https://mcp.example.test/mcp", "label": "GitHub"}' \
  http://localhost:7778/platform/connectors/4b1f6c2e-8a47-4d0e-9b21-6f0a2c9d5e71
```

### `DELETE /platform/connectors/{connector_id}` — remove one

Idempotent: deleting an id the registry doesn't hold is still
`{"ok": true, "revision": <n>}` and still bumps the revision — the delete
IS the state. The run client deletes the registry entry BEFORE its local
row, so an entry that never synced (or was already removed) must not error
the connector delete flow.

```
curl -X DELETE -H "Authorization: Bearer $SERVICE_TOKEN" \
  http://localhost:7778/platform/connectors/4b1f6c2e-8a47-4d0e-9b21-6f0a2c9d5e71
```

## Knowledge store

Every builder component can own a document corpus — uploaded files, pasted
text, URLs — embedded into pgvector and retrievable at run time. The
management half is the `/platform/knowledge/*` routes below; the run-time
half is the dispatcher's per-run attach ([Run-time
attach](#run-time-attach-the-dispatcher)).

**All corpora live in ONE shared table, isolated by agno's mechanics.** The
`public.builder_knowledge` pgvector table holds every corpus's chunks. Each
corpus is a named agno `Knowledge` instance, `kb-<component_id>`, built with
`isolate_vector_search=True`: agno stamps `linked_to=<name>` into every
chunk's metadata on insert and injects that filter server-side into every
search — callers cannot opt out, so corpus B's search can never return
corpus A's chunks. Content list/delete go through the same instance and are
`linked_to`-scoped the same way. The behavior is pinned by tests
(`tests/test_knowledge.py`): sync and async search isolation, list scoping,
and delete scoping across corpora — including byte-identical uploads, which
stay separate because the service stamps the corpus name into each upload's
metadata before hashing (content ids are hashes; without the stamp, two
corpora uploading the same bytes would collide onto one id on the shared
table). Knowledge instances are constructed fresh per request — never
shared or cached — so concurrent requests can never race embedder state.

**Embeddings are BYOK with no platform fallback.** The embedding KEY is the
caller's own: uploads carry the creator's key as the required `embedding_key`
form field; runs resolve the RUNNER's key from that run's dependencies (see
the run-time attach below). The key is used for the embedding calls only —
never persisted, never logged (nothing in this service logs a request body or
form value). The embedding MODEL is platform
infrastructure, fixed per deployment by `KNOWLEDGE_EMBEDDER`
(`<provider>:<model>`, default `openai:text-embedding-3-small`; v1 provider:
OpenAI only). The vector column's dimensions are typed at first table
creation, so rotating the model after content exists requires re-uploading
it. A malformed value fails at use time (clean 503 with an
operator-readable message that does not echo the configured value), never
at boot — knowledge is optional infrastructure and must not take the
service down. Unset falls back to the default.

### `GET /platform/knowledge/config` — the capability signal

`{"enabled": true, "provider": "openai", "model": "text-embedding-3-small"}`.
`enabled` is false when pgvector is unreachable, its extension is unavailable
or not installable by the connecting role (#257 — the probe proves
installability with a rolled-back `CREATE EXTENSION IF NOT EXISTS vector`),
the embedder module is not importable, or `KNOWLEDGE_EMBEDDER` is malformed
(provider/model come back empty then — the configured value is never echoed).
A disabled answer adds `reason`: a generic, client-safe classification
(`unreachable`, `extension-missing`, `extension-not-installable`,
`embedder-unavailable`, `embedder-misconfigured`); an enabled answer carries
no `reason`. The endpoint never errors: the frontend gates the builder's
Knowledge section on `enabled` and must be able to tell "the service
answered, knowledge is off" apart from "the service is unreachable".

### `GET /platform/knowledge/{component_id}` — a corpus's content list

`[{"id", "name", "status", "size", "createdAt", "updatedAt"}]` — epoch-second
timestamps; `status` is agno's `processing`/`completed`/`partial`/`failed`
(the UI renders status chips, so failed and processing rows are included).
An unknown or empty corpus is `[]`, not a 404: these routes do not verify
the component exists in the components catalog — the frontend owns that
truth and gates authorship before proxying.

### `POST /platform/knowledge/{component_id}/content` — ingest one document

Multipart form: exactly ONE of `file` | `text_content` | `url`, plus
`embedding_key` (required), and optionally `name`, `chunk_size`,
`chunk_overlap`. Answers `202 {"id", "name", "status": "processing"}` —
processing (reader → chunking → embedding → upsert) runs as a background
task off the event loop, holding the corpus's shared advisory write lock
for the whole window (a concurrent corpus copy blocks on it and then
answers 409 instead of merging into the upload's rows). Validation is
fail-closed: no/|>1 sources, a
missing or blank `embedding_key`, an unsupported format (the allowlist is
`.pdf .csv .xlsx .xls .docx .pptx .json .md .txt` — the 400 lists the
accepted formats), an upload over 10 MB, a `name` over 300 characters (the
cap applies post-derivation too: a multipart filename or the URL derives
the display name when no explicit `name` is sent — a 400, not a truncate,
because the content hash feeds on the name), a
non-absolute or non-`http(s)`
URL (shape only — the SSRF decision is the frontend's client-side guard
plus the fetch transport's per-hop check), a non-https URL (#251), a
sitemap-shaped URL (#251 — a sitemap means a site crawl; URL ingest
fetches one page), a document-format URL (#251 — download the file and
upload it as a file instead), and invalid chunk params (`chunk_overlap`
must be smaller than
`chunk_size`) are all clean 400s. URL ingest answers a clean 503 when the
hardened reader cannot be constructed (a stripped install) — never a
silent factory-default fetch; file and text uploads are unaffected.

`chunk_size`/`chunk_overlap` apply to **file and text uploads only** —
a URL upload carrying them is rejected with a 400. Preset chunk params
could never apply to a URL: the URL reader owns its own chunking.

**URL ingest rides one hardened transport (#251).** Every URL upload is
fetched through a `WebsiteReader(max_links=1, public_only=True)`
attached to the Content — agno's public-only fetch: DNS resolved fresh
per hop with EVERY answer required to be a global address (fail-closed),
the validated IP pinned to the connection (DNS rebinding dead), redirects
restricted to the submitted origin (≤4 requests), a 4 MB body cap,
identity content-encoding, standard ports only, no userinfo, 30s
deadline. The transport's same-origin rule is why http URLs are refused:
an `http://` page that redirects to `https://` could never be fetched.

### `DELETE /platform/knowledge/{component_id}/content/{content_id}` — remove one

Idempotent: an unknown id is still `{"ok": true}` — the delete IS the
state. A content id that exists but belongs to another corpus is 404 (with
corpus-unique ids this cannot arise through the list endpoint; deleting it
anyway would strip a foreign corpus's vectors).

### `DELETE /platform/knowledge/{component_id}` — remove a corpus

Corpus-level delete (#375's KB-delete cascade is the caller). Idempotent:
an unknown or empty corpus is still `{"ok": true}` — the delete IS the
state. On a partial deletion failure the failed content rows are KEPT as
retry anchors and the route answers 503 (a retry converges; nothing is
silently half-deleted). The name is addressed verbatim — the service never
derives or shape-validates it.

### `POST /platform/knowledge/copy` — copy a corpus (install-time KB copies)

Row-copy of one corpus into a FRESH one: `{"source", "target"}` — every
contents row and every vector chunk of `source` lands in `target` with a
fresh `linked_to` and corpus stamp; chunk text, embeddings, usage, filters
and timestamps copy verbatim, and there are ZERO embedding calls (one
embedder per deployment means every vector in the shared table came from
the same model — a copy never re-embeds or re-chunks). The one exception is
a source-side ORPHAN vector row (a chunk carrying the source's `linked_to`
containment whose `content_id` matches no contents row of the source): it
is skipped and REPORTED — see the response below. Both stores' rows
are written in ONE transaction: any failure rolls back and leaves no
partial target. `source == target` is 422; a missing source is 404 (a
corpus exists only as its rows — the nearest legal "empty" copy is a
corpus whose documents all failed to embed, which copies its rows with
`copied: 0`); an existing target is 409 (the caller always picks a fresh
`kb-<id>` name per copy). Every writer to a corpus name serializes on an
advisory lock on the target name: copies take a session-level exclusive
lock granted before their transaction begins, uploads hold the
session-level shared twin across their whole
processing window (`knowledge.corpus_write_lock`) — whichever copy blocks
re-checks existence under the lock after the winner commits and answers
the same 409 with nothing written, different sources AND uploads
included, so there is no silent merge. The lock is granted before the
copy transaction's first read, so the transaction's REPEATABLE READ
snapshot is born post-grant: the re-check sees the winner's committed
rows (no silent merge under any isolation), and the copy body reads one
frozen instant — a source row deleted mid-copy cannot strand the copy
between its statements. The transaction is enforced REPEATABLE READ at
the driver level (`BEGIN ISOLATION LEVEL REPEATABLE READ`), so an
operator DSN presetting another isolation cannot weaken either property.
The lock wait is bounded (`30s` `lock_timeout` set on the copy's own
connection): under a wedged holder the copy answers
503 with a retryable detail instead of hanging, and the copy transaction
rolls back leaving no partial target. Documented residuals: a
copy's hold lasts its row-copy duration and an upload's span has no hold
deadline — a wedged upload (or a pathologically large copy) holds its
lock until an external bound releases it (embedder/reader timeouts,
process death), during which same-corpus copies answer the retryable 503
instead of hanging. The response is `{"target", "copied", "dropped"}` — `copied` is the count of
vector rows moved and `dropped` the count of source-side orphan vector rows
the copy skipped, for logs/tests (tackui's install flow may log `dropped > 0`
as an anomaly signal). Orphans are pathological: this service's own write
paths never produce them (uploads create the contents row first; deletes keep
it as the retry anchor when the vector delete fails), but agno's search
isolation is the `linked_to` containment alone, so a pathological source's
orphan chunks still surface in its own search — and its run-time retrieval —
while its copy lacks them. The operator decision (#420) keeps the drop:
synthesizing contents rows would fabricate name/status metadata the source
never had (ghost entries in the installer's doc list) and aborting would
convert a cosmetic anomaly into a failed install. `dropped` is exact under
the copy's own snapshot: it is computed inside the copy's REPEATABLE READ
transaction as the source's vector-row count under the same containment
predicate the copy's join filters by, minus the rows that join copied — so it
counts exactly the rows the copy's snapshot saw and skipped. A clean source
copies with `dropped: 0`.
The copy is a snapshot: a byte-identical re-upload into the copy re-embeds
instead of deduping against the copied rows (the copy takes fresh content
hashes — reusing the source's true hash would break isolation, since
agno's hash deletes are unfiltered by corpus), and deletions in the source
never propagate.

### `POST /platform/knowledge/copy` with `dedupe: true` — the builder-sync merge (#436)

The same endpoint, ONE more optional field: `dedupe: true` turns the copy
into the builder-sync MERGE — the target is the INSTALLER's EXISTING
corpus (their own storage key; the target-exists checks are skipped, and
an empty-slot name with no rows merges as a full copy). Rows whose
derived identity (the SAME deterministic derivation the install copy ran
with this target name) is already in the target SKIP — keyed by the
target contents-table id OR the vector table's `content_hash` (either
half alone is enough, so a partially-vectorless corpus skips whole and
no primary key can ever collide). The merge is ADDS-ONLY — nothing in
the target is ever deleted or rewritten (the installer's curated
documents are untouchable; deletion propagation does not exist on
purpose) — and idempotent for present hashes: the author's surviving
documents re-derive the hashes they landed with, so only rows the author
added since install copy, and a re-run adds nothing. `copied` counts
only the NEWLY moved vector rows; `dropped` stays the exact source-side
orphan count (the deduped rows are subtracted separately, so the plain
`total − copied` arithmetic cannot misread them as orphans). The lock
discipline is the copy's own — the session-level exclusive lock granted
pre-BEGIN, the enforced REPEATABLE READ, the bounded wait — and in merge
mode the dedupe presence probes are the transaction's FIRST reads (born
post-grant): a merge that queued behind another writer skips exactly the
winner's committed rows. The embedder contracts are NOT verified here —
vector rows carry no model stamp (embeddings are opaque vectors; the
model is platform-fixed per deployment and the per-corpus contracts live
only caller-side), so the mismatch refusal is the WEB sync route's gate,
before this route is ever called with `dedupe`. DEPLOY LOCKSTEP: a
caller sending `dedupe: true` against a service predating #436 gets the
field IGNORED and the plain copy's target-exists 409 — service and web
deploy together.

### Run-time attach (the dispatcher)

A stored config references its corpus **by name**:
`"knowledge": {"name": "kb-<component_id>"}`. Left in place, agno's
rehydration would resolve that name through the registry — this service
registers NO knowledge instances (they are per-run, key-carrying objects) —
and, finding none, **skip it with a warning and run silently without
knowledge** (fail-open). The dispatcher refuses that posture
(`dispatcher.plan_per_run_knowledge`, mirroring `plan_per_run_tools`):

- **Strip before rehydrate** — the `knowledge` key is removed from the
  config before `Agent.from_dict`, so agno's registry lookup never happens;
  the fresh instance is attached to the rehydrated agent afterwards
  (`agent.knowledge` — agno builds its knowledge search tool from that
  attribute per run; `search_knowledge` stays agno's default, agentic
  retrieval).
- **Per-run key, deps-only** — the attach builds a FRESH Knowledge instance
  per run with the runner's embedding key, resolved from that run's
  dependencies (`<provider>_api_key`, v1 `openai_api_key`) through the
  shared `resolve_from_deps` funnel with deliberately NO env fallback: the
  platform's `OPENAI_API_KEY` must never embed for a member run. Two
  concurrent runs on one agent each get their own instance — the same rule
  as per-run keyed-toolkit construction. The vector-store DSN is the same
  `app.state.db_url` the knowledge routes resolve, threaded from the run
  route; the construction (a vector-store round-trip) rides the same
  off-loop `anyio.to_thread` hop as the rest of agent construction.
- **Degradation is strip + warn, run without retrieval** — a run arriving
  without the key (tackui's pre-run 402 gate is the real guard), a
  misconfigured `KNOWLEDGE_EMBEDDER`, or an unreachable vector store all
  degrade the same way: the reference is stripped, a warning names the
  component, the run proceeds without retrieval. A management route 503s on
  these conditions because it cannot do its job at all; a run can always do
  its job without retrieval.
- **The stored name wins on drift** — the dispatcher derives
  `kb-<component_id>` from the run's agent id (the same id tackui's uploads
  address), so config name and derivation agree by construction; when a
  stored name doesn't match (an older naming scheme), it is attached
  verbatim after a warning — the corpus was uploaded and `linked_to`-stamped
  under it, and matching the derivation instead would address an empty (or
  foreign) corpus.

The attach is pinned by `tests/test_dispatcher_knowledge.py`: the fake
factory seam for the key/strip/name decisions, plus a real-retrieval test
proving the attached instance searches the corpus the uploads landed in.

### Authz and storage notes

All four routes are admin/service-token scope only (the same posture as the
connector registry: anonymous 401, valid `app:user` token 403, and the
route inventory is pinned in `tests/test_auth_lockdown.py`). Uploads land
in the shared bucket (`user_id` NULL): every scoped runner's search matches
shared rows (`user_id = X OR user_id IS NULL`), which is what makes an org
corpus retrievable by the component's future runs.

**The `db-builder` Postgres must be a pgvector image** (`pgvector/pgvector:pg16`
in both compose stacks): plain Postgres has no vector extension to load, and
the capability probe reads `pg_available_extensions` — a plain-Postgres
deployment answers `enabled: false` rather than failing uploads.

**The connecting role needs the extension installed, or the privilege to
install it** (#257): on a self-hosted Postgres where the connecting role is
not a superuser and pgvector is not pre-installed, the probe answers
`enabled: false` with the `extension-not-installable` reason (and a
construction that still hits the privilege wall 503s with an actionable
message) — grant the role the privilege or pre-install the extension. Neon
and the compose images need nothing extra.

## Known limitations

**MCP connector attach URLs resolve from the platform registry, not the
wire.** (This section previously described the opposite design — URL +
Authorization taken from the client's wire payload, an SSRF primitive —
as current. That shipped closed: the connector registry above is the
mechanism.) The run request carries `{connector_id: {token}}` only; the
dispatcher resolves each id's attach URL from the `platform_connector`
registry table, refuses any id the component's stored config doesn't
declare (fail-closed: warn + skip), and never takes a URL or a header
value from the wire. Tokens are the only secret that transits the wire,
and they are never persisted platform-side.

**Model-entry attribute values cannot contain `:`.** Entries are single
lines tokenized on `:` — the same delimiter separates the provider prefix,
the id, the tier flag, and the `key=value` attributes — so a value that
itself contains a colon (a URL like `base_url=http://localhost:11434`, a
JSON object) cannot be typed inline. The parse splits it at the colon and
rejects the entry with a 400 naming the attribute and stating the rule —
nothing truncated is ever stored. Attributes that need such values can
only be set by editing the catalog row directly (the rebuild
construct-checks every row before serving it).

## Configuration

`DATABASE_URL` is required (Neon for prod, a local Postgres for dev — same
pattern as the two sibling chat agents): it backs BOTH the agno db (components +
sessions, `ai` schema) and the catalog (admin decisions + revision counter,
`public` schema), and the knowledge store (vector table, `public` schema).
The remaining environment variables are listed in
`.env.example` (copy to `.env`; per-service on Railway) — including
`KNOWLEDGE_EMBEDDER`, the knowledge store's embedding model (default
`openai:text-embedding-3-small`; unset is the default, and a malformed
value fails at use time, not boot). The `db-builder` Postgres in the compose
stacks must stay on the pgvector image (`pgvector/pgvector:pg16`). The server binds
`AGENT_OS_HOST` (default `0.0.0.0`) on port **7778** by default
(`AGENT_OS_PORT`, or Railway's injected `PORT`, override it) — note this
differs from the chat agents' 7777 default so the agent builder and an
agent can run side by side. The root compose stacks also run this service
(plus its own `db-builder` Postgres, network-internal).

## Dead mechanisms

`PLATFORM_MODELS`, `PLATFORM_TOOLS`, `PLATFORM_TIER_MODELS` are gone and
nothing reads them — if still set they are silently ignored (no boot
warning; the warn block was removed). Manage the catalog via the admin
page (or the `/platform/catalog` API directly).

## Layout

| File | Role |
| --- | --- |
| `discovery.py` | Boot scan of agno models + toolkits (cached for the process lifetime) |
| `catalog.py` | Postgres catalog store (psycopg, JSONB attrs): enabled rows + revision counter |
| `catalog_state.py` | Live registry built from rows; revision-checked rebuild; entry grammar |
| `admin_api.py` | Admin CRUD + model test endpoints |
| `knowledge.py` | Knowledge store: embedder config parse, per-corpus construction, capability probe, corpus copy |
| `knowledge_api.py` | `/platform/knowledge/*` routes (upload/list/delete/config/copy) |
| `models.py` | Generic per-run-key mixin + wrapper-class factory |
| `dispatcher.py` | Stored-component runs; per-run keyed-toolkit + knowledge-attach delivery |
| `credentials.py` | Per-run credential resolution (runner key wins, env falls back) |
| `main.py` | Wiring, scope policy, the builder-facing endpoints |
