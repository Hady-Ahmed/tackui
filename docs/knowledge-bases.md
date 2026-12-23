# Knowledge bases

Knowledge bases (KBs) are the org-scoped, reusable document corpora
behind builder-agent knowledge. One KB owns exactly one thing of
consequence: its **`storage_key`** — the vector-store corpus name on
the shared multi-tenant AgentOS. Agents attach to a KB by name; the
KB row resolves that name; documents are curated against the KB
directly. The subsystem spans migration 0018 (the registry), the
KB-addressed REST routes (`app/api/kb/`), the explicit attachment
lifecycle (`lib/agents/kb-attachment.ts`), and the `/knowledge`
management page. The service-side half (the pgvector store, the
`/platform/knowledge/*` routes, the run-time attach) is documented in
[agent-builder.md](./agent-builder.md) — this doc is the registry and
its surfaces.

## The entity (migration `0018_knowledge_bases.sql`)

`knowledge_bases` — one row per corpus:

- `id` — 12-char lowercase hex, server-generated (`generateKbId`, the
  same convention as agent ids; never client-supplied). The PK is
  **composite `(id, org_id)`** (mirrors agents): app-side ids are
  random so intra-org collisions are effectively impossible, and org
  scoping stays explicit in the row identity.
- `org_id` — owning org. No FK (Better Auth tables are runtime tables
  created outside the migration set — same convention as
  `agents.org_id`); deletion cleanup is app-side.
- `name` — display name, renamable, NEVER used for resolution.
- `storage_key` — the vector-store corpus name. **UNIQUE across orgs**,
  not per-org: the corpus lives on the shared multi-tenant AgentOS, so
  the namespace is service-wide. The unique index also makes the
  migration's backfill re-run safe.
- `created_by` — the member who owns the KB (the creator on app-side
  creates; attribution survives membership changes, like
  `agents.author_user_id`). Nullable: backfilled legacy rows copy
  `agents.author_user_id`, which is nullable.

Two storage_key conventions coexist, both opaque by contract — routes
NEVER derive or reshape a storage_key; the store resolves it:

- `kb-<kb_id>` — new KBs (the store's `kbStorageKeyFor`).
- `kb-<component_id>` — legacy corpora kept verbatim by the migration's
  backfill, so pre-existing config refs
  (`"knowledge": {"name": "<storage_key>"}`) keep resolving unchanged.
  No config rewrites, no vector restamping, nothing re-embeds.

**`shareable_on_publish`** ships with the publish batch (migration
0019, #416): a `BOOLEAN NOT NULL DEFAULT FALSE` column — owner-controlled
shareability for the catalog publish flow. When true, the (upcoming)
owned-copy install flow copies the KB's corpus into the installer's org;
when false — every pre-0019 row, via the DEFAULT — it installs empty.
Read AT INSTALL TIME, so flips don't reach installs already made, and a
KB whose flag was never set shares nothing. Mutable through the PATCH
route's `shareableOnPublish` field under the same owner+org-admin gate
as rename (any member CANNOT toggle their way into cross-org sharing);
client-forged values are stripped on create (server-stamped like
`createdBy` — new KBs share nothing until the owner flips the flag).

## Authz matrix (pinned — `app/api/kb/kb-authz.ts`)

Two gates, shared by every KB-addressed route:

| Action | Who | Gate |
| --- | --- | --- |
| Read (KB list, detail, doc list, attachment resolve) | any org member | `resolveKb` — the org-scoped lookup IS the read gate; **404** for missing or foreign-org rows (no existence oracle) |
| Create a KB | any org member | creator becomes the owner (`created_by`, server-stamped from the session — never client-supplied) |
| Curate documents (upload/delete) | KB owner + org admins | `resolveCuratedKb` — the KB's creator OR `canManageAgents` (platform admins + org owners/admins); **403** for any other authenticated member, with a body that names the gate and the remedy ("Only the knowledge base's owner and org admins can manage it — ask the owner or an org admin") |
| Rename / delete a KB | KB owner + org admins | same `resolveCuratedKb` |
| Attach / switch / detach (agent edit) | the agent's AUTHOR only | the attachment route's author gate — NO admin override (it publishes the agent's config; builder PATCH semantics apply, see [agent-builder.md](./agent-builder.md)) |
| Legacy no-owner rows | org admins only | there is no owner to exempt — `createdBy === viewer` can never match |

Attaching is deliberately outside the curation gate: any org member can
point their OWN agent at any org KB (reads are member-wide), but only
the owner/admins change the KB itself.

The UI renders the same matrix client-side (`canCurate(kb)` =
`createdBy === viewer || canManageAgents`) — the /knowledge page hides
mutation controls for non-curators and renders the curation panel
read-only; the routes remain the backstop. The agent editor uses the
attachment response's server-derived `canCurate` to offer **Manage
documents** or **View documents**. Both open the selected base on
`/knowledge`, where document uploads and deletion take place. A stale render (role revoked,
row deleted elsewhere) meets a 403/404, which the /knowledge page
surfaces AND treats as a signal to re-fetch — that page heals instead
of leaving a dead button.

## Attach / detach lifecycle (#375)

Pointing a builder agent at a KB is a **first-class agent edit**, never
a side effect of document curation:

- **Attach / switch** publish a config version WITH the ref
  (`"knowledge": {"name": "<storage_key>"}` — attached VERBATIM, never
  derived from the component id) and freeze the embedding contract
  (`{provider, model}`) into the local snapshot from ONE
  capability-signal read. One publish per action: attach, switch (one
  publish carrying the new ref), or detach.
- **Detach** publishes the config WITHOUT the ref — the KB row and its
  corpus survive, reattachable by any agent. Detach NEVER deletes
  documents.
- **No `ref ⇔ docs` invariant**: an empty attached KB stays attached
  (the run gate still demands the embedding key; retrieval returns
  nothing until documents land). Uploads and deletes never publish a
  config; agents referencing the corpus see curation through their
  existing ref.
- **Serialization**: attach/switch take the target KB's attachment lock
  (`knowledge_base:<org_id>:<storage_key>`, `withKeyedLock`, bounded
  waits — waiter timeout 30s, queue cap 32; a bounded-wait failure
  surfaces as 503 "please try again") across the KB re-verify and the
  publish, so a ref can never land on a corpus the delete cascade is
  removing. The cascade holds the same lock across its whole sequence
  (below), so a concurrent attach can never re-reference a corpus
  mid-cascade. The lock is in-process (today's single-process
  deployment shape; multi-process would additionally need row-level
  locking).

### The delete cascade (all-or-nothing)

`DELETE /api/kb/[id]` runs `cascadeDeleteKnowledgeBase` inside the KB's
attachment lock:

1. **Detach every referencing agent** — the ref-truth scan
   (`listKbUsedBy` in its CASCADE scope: every builder agent in the org
   with a `remote_agent_id`, one config read each, then a ref-less
   publish per agent whose CURRENT config's `knowledge.name` equals the
   storage_key). **ANY failed publish aborts the whole deletion**;
   already-published agents stay detached, which is safe and converges
   (the retry's scan no longer finds them). A concurrent agent-edit 409
   surfaces as 409 with delete-flavored copy ("retry the deletion").
2. **Delete the corpus service-side** (`DELETE
   /platform/knowledge/{name}` — every content row + vectors).
3. **Delete the row.**

The scan is **fail-closed**: a failed config read propagates (502-class)
— the detail's used-by answer must not understate usage and the cascade
must not run on an unreadable answer. The scan reads config refs, not a
mirror column: the config ref is what the dispatcher consumes at run
time, so it is the truth (a derived name broke the moment attach started
writing `kb-<kb_id>` keys; issue #375's ref-truth scan superseded the
migration's derived-name assumption — see below).

The scan's candidate narrowing is per-scope. Attach and detach do NOT
always write the contract and the ref together: detach is local-first
(the contract-less snapshot lands BEFORE the ref-less publish), so a
crash between the two writes — or a publish failure whose compensating
revert also fails — leaves contract-less local + ref-in-config, and the
builder PATCH re-freeze produces the same state deliberately (a ref kept
contract-less when the capability signal reads disabled). The DETAIL
count narrows its candidates to contract-declaring snapshots anyway:
such an agent already runs degraded with no retrieval, so an understated
count is the accepted cost. The CASCADE may not narrow (#382): it is the
one place a stranded ref becomes permanent damage — the row and corpus
deleted under a live ref — so it scans every builder agent with a remote
id and lets the config ref alone decide. (The attach-direction
divergence, contract-WITHOUT-ref, resolves correctly as "not used" in
both scopes once the config is read.)

### The sync-time author-documents merge (#436)

The builder sync's optional merge (the update dialog's checkbox, default
UNCHECKED) pulls the AUTHOR's current corpus into the INSTALLER's
existing one through the service's corpus-copy machinery in a dedupe
mode — same endpoint, same session-lock + REPEATABLE-READ discipline,
`dedupe: true` on the body:

- **Adds only** — nothing in the installer's corpus is ever deleted or
  rewritten. Their curated documents (their own uploads, and the author's
  docs the install copied) are untouchable; deletion propagation does not
  exist, on purpose. The author deleting a document since install removes
  it from the author's corpus, never from the copy's.
- **Dedupe by identity, not by name** — the skip key is the copied row's
  DERIVED content hash (`_copied_identity`: a digest of the source row's
  id and the INSTALLER's storage key — the same derivation the
  install-time copy ran). Deterministic per (source row, target): the
  author's surviving documents re-derive the hashes they landed with, so
  re-running the merge adds nothing, and only documents the author added
  since install copy. Both stores dedupe as a unit (the contents-id twin
  is checked too, so a partially-vectorless corpus still skips whole).
  A source document deleted AND re-uploaded has a new contents id → a
  new hash → it copies again: adds-only, exactly as advertised.
- **No ref change, no new KB entity** — merged rows carry the
  INSTALLER's `linked_to` (their storage key); the config's ref, the KB
  row, and the embedder contract are untouched.
- **Embedder-mismatch gate is caller-side, by necessity** — vector rows
  carry no model stamp (embeddings are opaque vectors; the embedder is
  platform-fixed per deployment and the per-corpus contracts live only
  in the two requirements snapshots the web route holds), so the service
  cannot verify what embedded either corpus and invents no heuristic.
  The web sync route compares the two contracts before ever calling with
  `dedupe` and refuses with "The author switched embedding models — your
  copy keeps its own." — before any vector row is copied, before any
  sync write lands. The gate is FAIL-CLOSED (#450): it refuses unless
  BOTH contracts are known AND matching — either contract unresolvable
  (the installer's crash-window ref with no stored contract while the
  capability signal is disabled, or the author's snapshot without its
  contract) answers its own 409. An unverifiable merge could be the
  exact mixed-embedder corruption the gate exists to prevent, so
  unknown means refuse, never proceed unverified.
- **State drift is a silent no-op** — the checkbox's visibility rides
  the requirements snapshots (a proxy); the sync route re-checks both
  config refs (run truth) and skips the merge when either corpus is gone,
  while the sync itself still lands (the merge is an opt-in addition,
  never the primary action).

## Migration / backfill behavior

Migration 0018 backfills **one KB row per DISTINCT legacy corpus
referenced by a knowledge-attached builder agent**:

- The local requirements snapshot carries the knowledge CONTRACT
  (`{provider, model}`) but never the corpus name — pre-0018 the name
  was DERIVED by construction on both sides as `kb-<remote_agent_id>`.
  The backfill derives the same value from `remote_agent_id` wherever
  the snapshot proves a corpus is referenced (the `->>'provider'` check
  keeps malformed values from minting rows).
- Default name: `"<Agent name> — Knowledge"` (renamable); `created_by`
  copies the agent's author (nullable — admin-curated only when absent).
- `ON CONFLICT DO NOTHING` on the global storage_key index keeps the
  migration re-run safe; two agents of one org cannot share a corpus
  under by-construction naming, so the `GROUP BY (org_id, storage_key)`
  is a correctness backstop.
- **Unreferenced legacy corpora get NO row** — dormant service-side
  storage with exactly the same reachability as before the migration.
- The backfill encoded the derived-name assumption; #375's explicit
  attach lifecycle made the config ref the only truth (new attaches
  write KB-row storage keys a derivation can't produce), and the
  used-by scan + cascade read the ref — the backfilled rows keep
  working because their legacy refs name them verbatim.

## Route map

All authz per the matrix above; rate-limit buckets per
[security.md](./security.md) (`agentRead` for reads, `knowledgeMutate`
for content mutations, `kbMutate` for registry writes).

| Route | What it does |
| --- | --- |
| `GET /api/kb` | The org's KB list, oldest first — bare `KbEntry[]` (id, name, storage_key, createdBy, createdAt…). **No counts** — the builder form's picker consumes this on every agent edit and must stay cheap; the /knowledge page fills counts lazily per row from the detail route. |
| `POST /api/kb` | Create. Body `{name}` (zod: trimmed 1–100). `id`/`storageKey`/`createdBy`/`orgId` are server-stamped; client-forged values are stripped. |
| `GET /api/kb/[id]` | Detail: `{kb, docs, usedBy}` — the row, the corpus's doc list (service read; unknown/empty corpus = `[]`), and the used-by list mapped to `{id, name}` per agent (the ref-truth scan; a failed read fails the request — fail-closed). The delete-confirm dialog lists agents from `usedBy`; the count is `usedBy.length`. The scan's `remoteAgentId` (the platform publish handle) stays server-side. |
| `PATCH /api/kb/[id]` | Rename and/or toggle publish-shareability (`{name?, shareableOnPublish?}`, at least one required — absent keys preserve stored values, an explicit `false` still lands). Owner + org admins via `resolveCuratedKb`; storage_key stays the immutable corpus identity. Plain UPDATE, no read-merge-write. |
| `DELETE /api/kb/[id]` | The all-or-nothing cascade above. 503 on lock contention, 409 delete-flavored copy on a concurrent agent edit. |
| `GET /api/kb/[id]/content` | The corpus's doc list (any org member). |
| `POST /api/kb/[id]/content` | One multipart upload (exactly one of `file`/`text`/`url` + optional `name` + optional `chunkSize`/`chunkOverlap`). The gates ride verbatim from the agent-addressed era: content-length pre-parse cap, 10 MB post-parse cap, the format allowlist (pinned in lockstep with the service's tuple), URL shape + https-only + `assertSafeUrl` (SSRF), chunk params with `overlap < size`, URL + chunk refused at the first gate (#269). The ACTOR's embedding key resolves server-side from their credentials — the browser's body never carries one; a curator without the capability-named provider's key gets 400 with copy naming the provider, and the body carries the structured `KB_EMBEDDING_KEY_MISSING` code (this route's ONLY coded response) — both upload banners turn it into a "Manage keys →" link to `/app/credentials`, mirroring the chat 402 banner; every other error here stays code-less so the link never rides a validation failure. 202; ingest is async (the contents row lands after the response — the UI re-fetches on a delay). |
| `DELETE /api/kb/[id]/content/[contentId]` | Remove one doc. Idempotent service-side (`{ok: true}` on unknown ids); pure curation — no config publish, no detach machinery. |
| `PUT/DELETE/GET /api/agents/[id]/knowledge/attachment` | The explicit attach/switch/detach + the attached-KB resolve, which also answers the viewer's curation bit and the owner's display name (`{kb, canCurate, kbOwnerName}` — `canCurate` server-derived from the same predicate `resolveCuratedKb` gates on (the builder form uses it for the document link); `kbOwnerName` is the KB owner's display name resolved from the Better Auth `"user"` table, #414 — the publish dialog's read-only owner line names them; null covers legacy no-owner rows and unresolvable ids, and the raw id never leaves the server). Author-only (agent-edit semantics); the lifecycle is above. |
| `GET /api/agents/[id]/knowledge/config` + `GET /api/knowledge/config` | The capability signal's two read-only proxies (the deployment-wide embedder answer; member-readable, no author gate). The deployment-level route accepts `?includeKey=1` to report the embedding provider label and whether the viewer has saved its key. It returns no credential values. |

## The `/knowledge` management page

KBs are resources in their own right — the page manages them SOLO, and
it is the ONLY surface for create/rename/delete (the agent edit page is
an attachment picker with a document count and a link to the base). Per row: name, the
ownership relation ("Owned by you" / "Owned by another member" / "No
recorded owner — org admins manage it"; the roster's names aren't
client-resolvable, the raw id rides the tooltip), doc + used-by counts
on the meta line, the shareable-on-publish cell (#414), and the Open /
Rename / Delete action group (curators see the latter two). The actions
are one nowrap group (#623): an ancestor wrap can't strand Open while
Rename and Delete drop to another line. On phones the shareable cell
stacks above that group; from `md` up the two sit side by side at the
row's right edge.

- **Shareable on publish (#414).** Each row carries the KB's
  `shareable_on_publish` state (the list route returns the full
  `KbEntry`). Curators (owner + org admins — `canCurate`, the same
  predicate the PATCH route's `resolveCuratedKb` enforces) get the
  toggle: the flip is OPTIMISTIC (the checkbox flips before the
  `PATCH /api/kb/[id] { shareableOnPublish }` lands) and REVERTED on
  any failure (401 → revert + the page's `/login` hand-off; 403/404
  after a stale render → revert + surface the error + re-fetch the
  list to heal, same as the rename handler). Everyone else sees the
  read-only state ("Shareable on publish: On/Off") — the fact is
  org-visible, the control isn't. Default off: every KB shares nothing
  until its owner says so. Turning it ON asks first (#627): the ask
  names the consequence (future installers get a copy in their own
  organization; copies that already exist are not recalled), and both
  surfaces render the same copy from
  `lib/agents/shareable-on-publish.ts`. Turning it OFF stops future
  copies and stays one click — the privacy-safe direction never grows
  friction. **Include a copy of the documents** in the publish dialog
  edits the same column through the same route. The confirmation renders
  inline there (the dialog already owns the page's one modal), while
  /knowledge uses the shared ConfirmDialog with a primary-toned
  confirm.

- **Counts are lazy and fail-closed per row.** The list renders
  immediately from `GET /api/kb`; one detail GET per KB fills the
  counts in parallel. A count that can't be read renders "—" with a
  per-row retry — never 0 (the detail route's own fail-closed posture,
  carried to the row). The cost is N×(1+A) service reads per visit
  (A = knowledge-enabled builder agents); acceptable for a management
  page, and deliberately NOT pushed into the list route — the picker
  must never trigger the used-by scan. If KB counts grow, the honest
  optimization is a dedicated aggregate pass (read each knowledge-
  enabled agent's config ONCE, bucket refs per storage key: A + N
  reads), not counts-on-list.
- **Create** (name required; the creator becomes the owner) and
  **rename** are inline forms. Creating a base opens its detail panel. **Delete** opens a confirm dialog that
  fetches the used-by list FRESH at open time and lists the agents the
  detail scan finds by name (the scan stays narrowed for the dialog —
  see the per-scope narrowing note above), states the cascade in verbs
  — detaches every agent using it, permanently deletes the documents,
  removes the KB; irreversible (no corpus-survival promise) — and keeps
  Delete disabled until the list resolves (deleting with the blast
  radius unknown defeats the confirm's purpose). The guarantee sentence
  carries the honesty for the attached states the narrowed scan can't
  see: it promises the re-check — "Every agent is re-checked at
  deletion time, so nothing that still uses this knowledge base is
  missed" — framed as a guarantee, never as an incompleteness hedge
  that would erode trust in the list. A failed DELETE re-checks the
  list in place — the displayed blast radius must not drift
  between attempts (the error stays on screen, Delete re-gates on the
  fresh fetch). The cascade itself re-scans
  under the lock; the scan is the truth.
- **Curation** starts with the document list, including status, polling
  while processing, and delete confirmation. Owners and org admins get
  one **Add documents** button. It opens a choice of files, pasted text,
  or a web page, with optional chunk settings for files and text.
  The panel checks the viewer's embedding key before adding documents.
  If the key is missing, the panel identifies the provider and opens
  **Manage keys** in a new tab. **Check again** checks the key without
  leaving the open base. Other org members can view the documents.
  On phones the filename has its own line above the status and actions.
- **Attached agents** lists agents that use the base. **Attach to agent**
  offers builder agents the viewer owns. If the agent already uses a
  different base, the picker names it before the viewer confirms the
  switch. This page's attach request sends `expectedKbId` with the reviewed
  base ID, or `null` for an unattached agent. The route returns 409
  if the attachment changed to a different base in the meantime.
  **Try in chat** opens chat with the corresponding agent selected.
- In the **agent builder**, the picker shows the selected base's
  document count and links directly to its management panel.
  Attachment changes apply with the rest of the agent's settings on
  **Save changes**. The Knowledge bases page can still attach an agent
  directly from that base.
- **Sidebar**: the **Knowledge bases** link above the account controls opens
  `/knowledge`. The collapsed rail shows the same link as an icon.

## Not in this batch

- **Cross-org sharing, per-KB permissions, audit trails** — the
  owner+admin model is the whole of the authz surface today.
  (`shareable_on_publish` itself now SHIPS with the publish batch —
  see the entity section above — but it is only the owner's consent
  flag; the install flow that reads it, and any per-KB permission
  model, belong to the install batch.)
