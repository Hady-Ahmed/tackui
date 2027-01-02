# Architecture

How tackui works end-to-end: request flow, the CopilotKit runtime, the agent
registry, thread persistence, and the AG-UI backend contract. For agent CRUD /
auth specifics see [agent-registry.md](./agent-registry.md); for the security model see
[security.md](./security.md); for org/auth see [auth-and-orgs.md](./auth-and-orgs.md).

## Request flow

```
Browser → proxy.ts (cookie gate) → Next.js App → /api/copilotkit (CopilotRuntime)
                                                    ↓ auth + ALS wrapping
                              ↓ AG-UI event stream (SSE)
                    ┌─────────┼──────────┐
                    ▼         ▼          ▼
              LangGraph   Agno     any AG-UI server
```

The CopilotKit runtime is a thin server-side proxy that holds the `agents` map.
Each agent speaks AG-UI to its backend. The frontend never talks to backends
directly — it talks to the runtime, making agents pluggable. The runtime
handler resolves the user from the session cookie and wraps the entire request
in `AsyncLocalStorage` so the runner can scope threads per user.

Auth/API routing:

```
Browser → proxy.ts (cookie gate) → Next.js App
                                       ↓
                          /api/auth/*     → Better Auth (signup, signin, callback)
                          /api/copilotkit → CopilotRuntime (auth + ALS wrapping)
                          /api/agents*    → REST (getCurrentUser checks)
                          /api/threads*   → REST (getCurrentUser + userId + orgId scoping)
```

`proxy.ts` also applies per-IP flood protection (see
[security.md](./security.md#rate-limiting)) and open-redirect-safe redirects.

Server-side logging convention: `console.error` (or `console.warn` at warn
severity) with a bracketed prefix and
JSON context — `[copilotkit] handler error` in the runtime route's try/catch
around `innerHandler`, `[runner] run failed` in `PostgresAgentRunner.run()`'s
error callback. No logging library. Every log seam that logs a thrown
value — route handlers across `app/api/` and the `lib/` stores/runner — is
bounded to the shared 300-char slice via the `lib/log/error.ts` helpers:
`logError` (`console.error`) or its warn-level companion `logWarn` (same
shape and bounding at `console.warn` — the zod/rejection-reason/skip
guards). Both helpers also walk the thrown value's `cause` chain
additively (#520): a bounded (`CAUSE_DEPTH` = five cause levels),
cycle-safe walk renders each level's `Name: message` (stringified when it
isn't an Error) into a `causeChain` field plus the deepest level's
head-kept stack in `causeStack` (the stack rides only when the deepest
rendered level is an Error carrying one) — both fields absent when
there's no chain, so a cause-less seam logs exactly the pre-chain shape. Seams that
log selected fields instead of a thrown value apply
the same inline `TEXT_LIMIT` bound (the fail-fast FATAL detail, the
billing webhook's Stripe-side org-id guards, the runner's
client-controlled threadId/runId fields, the email failure seam's
recipient/subject, and the app/api failure logs' client-controlled
`url`/`endpoint` fields (#339, #349, #351, #359, #364).

Client render boundaries report browser crashes to Sentry and render a
recovery action. The request hook owns server-side render failures.

## Agent registry (runtime side)

Agents are stored in a Postgres table (`agents`, shared with the thread runner
+ Better Auth via the same `pg.Pool` — see `lib/db/pg.ts`) and managed at
runtime via the `/agents` admin page (sidebar **Add agent** → **Create an agent**
or `/agents?add=1`) or
the `/api/agents` REST API. No restart is needed when adding, editing, or
removing agents — `CopilotRuntime` receives `getAgents` as a factory function,
called per-request, so DB changes reflect immediately on the next `/run`.
An org with zero agents resolves to an EMPTY registry, not an error: `/info`
answers 200 with no agents (the client shows its "No agents yet" empty state
with a clean console), and any run/stop/connect against an unknown agent id
fails closed with the runtime's 404 "Agent not found". Only genuinely broken
conditions throw — chiefly an unauthenticated caller, for which no org exists
to scope the registry by.

CRUD, REST smoke tests, per-agent auth, and identity forwarding are documented
in [agent-registry.md](./agent-registry.md).

## Conversation History Contract

Per the [AG-UI protocol](https://docs.ag-ui.com/concepts/events#runstarted),
this frontend sends the **full conversation history** (`input.messages`) on
every `/run` request. This is the source of truth for message history — the
frontend (CopilotKit's `agent.messages` + `PostgresAgentRunner`) stores and
manages all messages.

**Thread ids are per agent** — a `threadId` is only meaningful within the
agent that created it. The frontend never reuses a thread id across two
agents (CopilotKit keys threads by agent), and the platform-side session
store matches on `(user_id, thread_id)` — it deliberately does NOT check
that a run's component matches the session's component (parity with the
stock AG-UI router). So two different agents writing into the same
`thread_id` for the same user would interleave history; the frontend's
keying is what prevents that, and any new backend consuming these threads
must keep the same per-agent keying.

Agent backends have two valid options for handling `input.messages`:

1. **Stateless (read history):** Read `input.messages` from the request body
   and pass them to the LLM as conversation context. No server-side storage
   needed. This is the simplest approach and works for any AG-UI-compliant
   backend.

2. **Stateful (self-managed history):** Maintain their own conversation
   storage (e.g. Agno's session DB, LangGraph checkpoints) and ignore the
   frontend history. The frontend sending full history is redundant but
   harmless — the backend reads only what it needs (typically the last user
   message).

Either approach works. The frontend does not assume which one a backend uses,
so contributors can connect any AG-UI-compatible backend without frontend
changes.

**When adding a new agent backend**, document in that backend's own repo which
strategy it uses so users know whether server-side session storage is required.

## Thread persistence (PostgresAgentRunner)

`lib/agents/pg-runner.ts` — `PostgresAgentRunner` extends `AgentRunner` from
`@copilotkit/runtime/v2`, owns its `ACTIVE_CONNECTIONS` Map for live-bridging,
and shapes replay through `buildReplayEvents`: persisted `RUN_ERROR` events
are filtered out (the AG-UI verifier locks on them mid-stream, making
failed-run threads permanently unreadable on reconnect), and an unterminated
run is closed with a synthetic `RUN_FINISHED` — closing any message,
tool-call, `REASONING_*`, or `STEP_*` sequences the errored run left open
first (inner sequences first, the outer step last, mirroring nesting; the
verifier only checks that all three open-sequence sets are empty at
`RUN_FINISHED`) — when
a later `RUN_STARTED` would otherwise follow in the same verified stream:
either a later run's `RUN_STARTED` already in the history (the next run's
start would otherwise trip the verifier's "run still active" lock and reject
the whole replay), or a live bridge about to append an in-flight run's
buffered events (whose first event is that run's `RUN_STARTED`) to the same
stream. A run left unterminated at the END of the history with no bridge
following stays unresolved: the spec makes resolving a truncated final run
the consumer's business, and re-presenting the failure as a completed turn
would erase what the live client actually watched. Replay history also stops
at each run's first surviving terminal event: stray bookkeeping recorded
after a `RUN_FINISHED` (duplicate terminators, trailing traffic) is dropped —
the verifier rejects everything but `RUN_STARTED` (and `RUN_ERROR`, which
replay filters) after a `RUN_FINISHED` —
while the next run's own `RUN_STARTED` is kept. A `RUN_ERROR` is deliberately
NOT such a cut point: `compactEvents` persists an errored run's buffered
message/tool-call traffic after the `RUN_ERROR` (unclosed sequences are
flushed at stream end), so events following it in the record were emitted
before it in real time, and dropping them would erase the run's real partial
history. Within a run, duplicate actives and stray terminators in the
`STEP_*`, `TEXT_MESSAGE_*`, `TOOL_CALL_*` and `REASONING_*` lifecycles are
dropped rather than replayed: a START for an id that is already active and a
terminator for an id that is not currently active are each rejected outright
by the AG-UI
verifier, so replaying either poisons the whole reconnect replay (a
terminator whose id cannot be tracked is likewise rejected; an event with a
non-string id is not — the verifier accepts it and tracks it under the raw
key — but schema enforcement requires the id, so such events never reach a
persisted record). Steps are keyed per lane, `(subagentRunId, stepName)`,
matching the verifier's step tracking ("A step must be finished by whoever
started it"): the same stepName may be open concurrently under the parent
agent and a subagent, and the synthesized closures carry the originating
lane's `subagentRunId`. This
is the complement of the closure rule: missing terminators are synthesized
for sequences the replay actually opened, invalid extras are dropped — never
legalized by inventing a missing `START`. Closing an id frees it, so a later
`START` for the same id is kept (the verifier accepts a reopened id and
resets lifecycle state at each `RUN_STARTED`, as the builder does per run
segment) — unless the reopen contradicts the id's recorded owner: the
verifier remembers the `subagentRunId` tag the id's first `START` carried
across the id's close and rejects a tagged reopen whose tag disagrees with
it ("subagentRunId 'X' does not match the ... opener's subagent"), so the
kept `TEXT_MESSAGE_*`/`REASONING_*` reopen paths drop such a `START` too.
Mid-sequence traffic is gated on activeness the same way: a
`TEXT_MESSAGE_CONTENT` or `REASONING_MESSAGE_CONTENT` delta for an id that
is not currently active is verifier-rejected and dropped — without that
gate a dropped reopen's delta survives, and `compactEvents` re-emits the
orphaned CONTENT after the run's `RUN_FINISHED`, re-poisoning the replay
the START's drop just cleaned. A reopen carrying no tag is
verifier-accepted regardless of the recorded owner and stays kept.

The owner check is not START-only, and the owner records are not
START-minted-only (#343). The same defined-tag mismatch check gates every
continuation and terminator the verifier checks — `TEXT_MESSAGE_CONTENT`
/`TEXT_MESSAGE_END`, `REASONING_MESSAGE_CONTENT`/`REASONING_MESSAGE_END`,
`REASONING_END`, `ACTIVITY_DELTA`, and `REASONING_ENCRYPTED_VALUE` (its
"message" and reasoning subtypes; the "tool-call" subtype is part of the
`TOOL_CALL_*` remainder below) — an id being active is exactly what let a
mismatched delta past the activeness gates ("TEXT_MESSAGE_START(m1,
sub-a); TEXT_MESSAGE_CONTENT(m1, sub-b)" is verifier-rejected), and a
mismatched END drops WITHOUT freeing the id (a rejected close has no
effect; the following untagged close, or a synthesized closure, still
legalizes the open id). `ACTIVITY_DELTA` is gated on ownership alone
(activities have no close event and no activeness set), against an owner
minted by `ACTIVITY_SNAPSHOT` — a replacing snapshot re-mints,
`replace: false` does not. The owner records themselves are seeded from
every message the verifier's state carries: a `MESSAGES_SNAPSHOT`
authoritatively (the reducer replaces each message, so the seed replaces
recorded owners), the `RUN_STARTED` `input.messages` echo
non-authoritatively (history, seeding only ids nothing has claimed), and
every `TOOL_CALL_RESULT`'s result message unconditionally (a result is a
creation event gated on nothing — newest mint wins — and the mint
precedes the replay's own stray drop, so a dropped stray result still
gates later tag checks). A seeding event whose messages carry
`subagentRunId: null` is verifier-rejected on the whole event: the
`MESSAGES_SNAPSHOT` is dropped outright (no message in it seeds
anything), while the `RUN_STARTED`'s echo is repaired instead — dropping
a `RUN_STARTED` would dissolve the run segment's structure — by stripping
the null tags, a deliberate replay-side legalization rather than a
mirror (the verifier's nested-message null rule rejects the whole event;
its event-level null tolerance — a null `subagentRunId` reads as absent —
does not apply to nested tags), so the messages seed as parent-owned.
Deliberately unmirrored, per the #323 exemption: the `TOOL_CALL_*` owner
checks (a `START`'s parent-message and existing-owner checks, the
`ARGS`/`END` tag checks) stay out — `TOOL_CALL_START` mints no owner, the
`msg.toolCalls` half of the seeding has no bucket to land in, and a
`REASONING_ENCRYPTED_VALUE` with subtype "tool-call" has no recorded
owner to check against — those shapes pass un-gated.
`TOOL_CALL_*` is the one asymmetry: a tool call's entry stays
tracked after its `TOOL_CALL_END` (the closure synthesis reads its
`hasEnd`/`hasResult` flags to repair a record's missing closures), so a
duplicate `TOOL_CALL_START` for an already-tracked id is dropped whether the
call is active or closed — replaying the closed-id duplicate would reset the
recorded flags and make the terminator re-synthesize END/RESULT closures the
replay already carried — and the dropped reopen's own `TOOL_CALL_ARGS` /
`TOOL_CALL_END` are dropped with it, because an ARGS or END for an id that is
not currently active is verifier-rejected on its own. A `TOOL_CALL_RESULT`
for an id the run never tracked is dropped under the same
never-replay-a-stray rule, even though the verifier does not gate RESULT
events on activeness. Our own pipeline cannot emit these shapes (the
CopilotKit runtime
stream is conforming); the policy protects replays of records written by
non-conforming third-party backends. The same shaping applies when a run is
merged into
the events cache, so sync reads (`/threads/:id/events`) get identical
history. It exposes
`renameThread`/`deleteThread`, used by `PATCH/DELETE /api/threads/[id]` — the
local SSE runner doesn't support CopilotKit's Intelligence-platform-only
`useThreads` mutations.

Persisted history is keyed by thread: each run's raw event stream lives in
`agent_runs` under `(thread_id, run_id)`, unique **per thread** since
migration 0016. The original global unique constraint on `run_id` alone
dropped a run whose client-supplied id was reused on a different thread (the
persist raised a uniqueness violation and the stream completed without a
persisted row); the composite scopes the guarantee to what history is keyed
by. A duplicate run id within one thread is still rejected — duplicate
detection is unchanged, only the cross-thread case was relaxed.

### Run lock lifecycle

The per-thread run lock lives in the `run_state` table
(`is_running`, `current_run_id`). `startRun` claims it with an **atomic
conditional upsert** (`acquireRunState`: `INSERT … ON CONFLICT … WHERE
is_running = false RETURNING`) — the check-then-act pair it replaced let two
concurrent runs on the same thread both pass the "not running" check.

Every exit path goes through `teardownRun`, which releases the lock **only
while `current_run_id` still matches this run** and removes the
`ACTIVE_CONNECTIONS` entry **only while it's still this run's object**.

`stop()` deliberately does NOT release the lock — it only flags the
connection (`stopRequested`) and calls `abortRun()`. The aborted run keeps
the lock through its persistence window (partial `storeRun` +
`captureThreadData` happen after the abort lands) and releases it in its own
teardown, which the `current_run_id` guard makes safe. The earlier design
released the lock inside `stop()`, which opened two races: a replacement run
could acquire the freed lock and interleave with the aborted run's
persistence (clobbered snapshots, out-of-order history), and the
abort-failure "restore" could overwrite a successor's `current_run_id` with
the stale id — wedging `is_running = true` until the next boot. Trade-off:
between `stop()` and the aborted run's teardown, `is_running` still reads
true, so an *immediate* replacement run gets "Thread already running" for
the abort+persistence window (sub-second in practice; a hung backend that
ignores the abort holds the lock until the boot reset, the same failure mode
a hung non-stopped run always had).

A third recovery covers the failure mode between those two: `teardownRun`'s
release is best-effort, so a **transient DB failure during release** used to
leave `is_running = true` with no runtime path back — every subsequent run
refused with "Thread already running" until the next restart. `acquireRunState`
now detects the orphan: a `current_run_id` with **no live `ACTIVE_CONNECTIONS`
entry in this process** is stale (a genuine holder registers its map entry
synchronously right after the acquire — no await in between — so a fresh
map-absent row is a winner still mid-registration in a concurrent race, not
an orphan), and after a grace window (`STALE_LOCK_GRACE_MS`, 10s) the next
run attempt steals the lock with a loud log line. The grace is what makes
the steal safe; the liveness check is in-process by design (single-instance,
the same assumption as the boot-time reset).

Failure handling is split by a `preRun` flag: **pre-run failures** (historic
read, parent-run resolution) release the lock and rethrow — the run stream
*errors*, matching the old contract; **mid-run failures** persist
best-effort, release, and complete the stream. The finished run's synthesized
`RUN_ERROR` carries `AGENT_ENDPOINT_UNREACHABLE_MESSAGE` or
`AGENT_CREDENTIAL_UNDECRYPTABLE_MESSAGE` when the caught error's message is
exactly one of those constants (the chat classifier's author-actionable
branch); any other caught error keeps the generic abrupt-end copy, so
arbitrary messages never reach the browser. A stop-requested run keeps its
own `RUN_FINISHED` terminal regardless of what the abort surfaced. The ENTIRE
mid-run unwind (finalize events, persistence, snapshot capture) is one
guarded block so a throw from any step — including `finalizeRunEvents` —
can't skip the teardown. `instrumentation.ts` also resets stale
`is_running = true` rows at boot (single-instance constraint: no run can be
in flight in a process that is still starting), so a crash no longer leaves
threads permanently "already running". Mission-backed threads are excluded
from that reset: their `run_state` lock belongs to the worker across app
restarts, and lease recovery (or the runner's 10 s stale-lock steal) reclaims
it. See `docs/missions.md` → "Claim, lease, and recovery".

`connect()` never replays a run twice: when a run is in flight, live
events are bridged from its subject — but if the historic replay snapshot
already contains that run's id (the connect landed between `storeRun` and
teardown), the bridge is skipped entirely. Every event a run emits is
emitted *before* `storeRun` persists it, so a covered replay means the
subject can only add duplicates (the messageId dedup doesn't cover
`TOOL_CALL_*`/`STATE_*`, and a duplicate `TOOL_CALL_START` trips the AG-UI
verifier). Both run-subject bridges are captured and disposed on their
real lifecycles: the prev-run bridge (a run starting while a
predecessor's connection still sits in `ACTIVE_CONNECTIONS`) is disposed
by `teardownRun` on every run exit path, and the in-flight-run bridge is
disposed by `connect()`'s Observable teardown — the SSE runtime
subscribes exactly once per connect and unsubscribes on client
disconnect, so a cancelled stream stops draining the run's subject
instead of holding it (and its dedup closure) alive until run end.

### In-memory cache (sync interface bridge)

CopilotKit's `LocalThreadEndpointRunner` interface requires the 5 thread
methods (`listThreads`, `getThreadMessages`, `getThreadEvents`,
`getThreadState`, `clearThreads`) to be **synchronous** — they return concrete
values, not Promises. But `pg` (node-postgres) is async-only. There is no
maintained sync Postgres driver for Node.js.

`PostgresAgentRunner` bridges this with 3 in-memory `Map`s (`threadCache`,
`messageCache`, `eventsCache`) that act as a read-through cache. **PG is
always the source of truth:**

1. **Write-through:** write paths (`captureThreadData`, `deleteThread`,
   `renameThread`) update PG FIRST, then the cache. If the cache update fails,
   PG is still correct. `deleteThread` clears all three caches **regardless
   of deleted row counts** (a first in-flight run has no persisted rows yet,
   but the thread is already user-visible) and marks the live connection
   `threadDeleted` when a run is still streaming: the run's persistence
   window (`storeRun` + `captureThreadData`) checks the marker and skips
   writing, so a delete racing a run cannot resurrect the thread — the
   marker dies with the connection at teardown. The marker is only the
   first line of defense: it cannot reach a run that registers its
   connection after the delete's map read, or one that starts after the
   delete commits (to the ownership gate a deleted thread reads as a
   "creatable" brand-new thread). The same transaction therefore writes a
   `deleted_threads` tombstone: `startRun` refuses a tombstoned thread id
   right after its lock claim, `storeRun`'s INSERT is conditional on the
   tombstone's absence, and `captureThreadData` skips entirely — a deleted
   thread stays deleted. Tombstones older than 30 days are pruned inside
   each delete's transaction (no background timer; thread ids are
   client-generated UUIDs, so no legitimate flow re-creates a deleted id).
   The same transaction also sweeps `run_state` rows for tombstoned ids:
   a delete committing between `teardownRun`'s re-release guard SELECT and
   its upsert can leave a bare orphan row behind the deleted id —
   invisible (boot reset clears it; the tombstone gate refuses starts),
   but the sweep removes it on the next delete instead of letting it
   outlive the tombstone.
2. **Read-through on async paths:** `connect()` and `run()` (both async via
   fire-and-forget Observable pattern) fetch from PG INTO the cache before
   completing, and `storeRun` merges each run's persisted events into
   `eventsCache` when it persists them — so the sync readers (CopilotKit's
   runtime `/threads/:id/events` and `/threads/:id/state` endpoints) reflect
   completed runs immediately, not just after the next `connect()`.
   `connect()`'s read-through write is **skipped when the cache already
   holds a runId absent from its snapshot** — a run committing between the
   history read and the write merged itself into the cache, and the older
   snapshot would regress the sync readers to pre-run history until the
   next write on the thread. The message half of that write has no data
   guard (messages carry no version), so both `messageCache` writers —
   `connect()`'s fetch+write and `captureThreadData`'s write — are
   serialized under a per-thread in-process keyed lock: a connect whose
   message SELECT snapshot predates a capture's commit can still resolve
   after the capture's cache write, and the lock queues the capture's
   write behind the stale one so the fresh value always lands last
   (holding the run-state lock instead would make connect contend with an
   entire run's duration — deliberately not done). `refreshCacheFromDB`
   (boot, and the future multi-instance timer) builds its fresh
   `threadCache` completely, carries forward any cache entry fresher than
   its snapshot row, and swaps the reference — no clear→fill window for a
   concurrent write to fall into — and never touches `messageCache`, whose
   data is owned by capture/connect.
3. **Sync methods read cache ONLY** — no DB I/O, no Promises.

Single-instance deployments (OSS self-hosters, solo mode) have no staleness —
every write updates the local cache synchronously after the DB write.
The sidebar reads `GET /api/threads` with an agent ID. The handler waits for
the initial runner cache load and uses the same user and workspace visibility
rules as the runtime. Results sort by most recent activity, with thread IDs
breaking timestamp ties. Each page uses the last row as its cursor. The
sidebar refreshes as runs finish, after changes, and on window focus.
When returning from an agent editor, chat verifies the exact conversation
against Postgres using its ID, agent, workspace and viewer. This works
when the conversation has yet to reach the local runner cache.

**Multi-instance SaaS caveat:** each instance has its OWN in-memory cache. A
thread created on instance A won't appear in instance B's cache until B
refreshes from PG (on the next `connect()`/`run()` for that thread, or on
restart). The `deleteThread`/`renameThread` ownership check reads cache first
— if a thread exists in PG but not in this process's cache (created on another
instance), the check fails. This is acceptable for single-instance OSS deploys;
see [Future](#future--extension-points) for the scaling path.

## Postgres (auth + agent store)

Auth and agent storage share a single `pg.Pool` (see `lib/db/pg.ts`),
constructed from `DATABASE_URL`. Better Auth receives the pool via
`betterAuth({ database: getPool(), ... })` and wraps it in Kysely's
`PostgresDialect` internally. The `databaseHooks.user.create.after` hook
(first-user-is-admin bootstrap) runs raw `query()` calls against the same pool
— note `"user"` is a reserved word in Postgres and must be double-quoted in
all raw SQL.

Better Auth's tables (`user`, `session`, `account`, `verification`,
`organization`, `member`, `invitation`) are created automatically on boot via
`ensureAuthTables()` in `instrumentation.ts` (or manually via
`npx @better-auth/cli migrate --config lib/auth/auth.ts`). The app's own tables
(`agents`, `agent_runs`, `run_state`, `thread_messages`, `thread_metadata`) are
created automatically on boot via `runMigrations()` in `instrumentation.ts`
(or manually via `npm run migrate`, see `lib/db/migrations/`). Boot runs both —
no manual step is required for a normal deploy.

## Supported agent kinds

There are no agent kinds — agents were reduced to a single AG-UI adapter.
The runtime connects via `HttpAgent` (from `@ag-ui/client`) to any
AG-UI-speaking endpoint — Agno, CrewAI, Pydantic AI, Mastra, LangGraph (via
ag-ui-langgraph), or custom — at a full URL (e.g. `http://localhost:8000/agent`).

> If a second kind is ever genuinely demanded, re-add the column + adapter in
> the same migration as its config fields.

## Chat UI

Chat file attachments use the [chat attachment flow](chat-attachments.md).

Settings and management pages share the Back to chat link. It keeps its
accessible name when the label is visually hidden at phone widths.

With AgentOS configured, **Direct chats** appears above **Agents** in the
sidebar. Selecting it or a saved agent starts a fresh conversation and
shows its history. **New chat** starts another conversation with the
current selection. An agent’s welcome screen can show its catalog tagline
or description.

Direct chat selects an enabled model with a saved personal API key when
one is available. If the deployment offers **Free via OpenRouter**, it is
the default for users without a usable key and stays selectable for users
with keys. The picker explains that OpenRouter chooses a free model for each
reply and that rate limits apply.

The composer’s model picker sits beside Send. It groups models by provider
and keeps the current provider heading visible as you scroll its models. It
supports searching by model name or provider, labels models that need an API
key, and offers **Add an API key** for unconnected providers.
When free chat is available and no personal model is ready, **Add API key**
also appears in the composer. Sending with a model that needs a key opens
setup in place and preserves the draft.

Deployments without AgentOS keep the agent-only chat and first-agent setup.
The composer has the accessible name **Message** in fresh and saved conversations.

The chat sidebar uses a thin scrollbar with a transparent track on desktop
and in the mobile drawer. Browsers in forced-colors mode use their native
scrollbar styling.

The **Chat** tab contains agent switching and conversation history. The
Agents list shows up to three rows at a time and scrolls to the rest. Agents
are ordered by most recent selection. Agents that haven't been selected
follow in their original workspace order. The browser remembers the order
for that workspace across reloads. On AgentOS deployments the Chat screen
starts in direct chat unless an agent or mission deep link selects another
conversation. An agent link loads the selected workspace agent before
opening its composer. **All agents** opens
an alphabetical list searchable by name and description.
**Add agent** opens links to create an agent or browse the catalog.
**Workspace data** sits below the workspace switcher in Chat and Missions.
It opens the document library and lets you switch to **Data sources**.
The **Workspace** control above the view tabs names the active workspace,
switches workspaces, and opens **Members**. The Members page can show a
different workspace's roster while chat keeps its active workspace. When
billing is configured the switcher also offers workspace creation and
billing. The account menu opens **Account settings** for personal details,
**API keys & tokens**, and **Connections**.

Conversations start with the 25 most recent for the current direct or agent chat view. **Load
older conversations** appends another page. Each conversation's actions menu
offers Rename and Delete, with a confirmation before deletion. **Missions**
has its own tab and appears when missions are configured.

### Tool-result rendering

The `useRenderTool` wildcard in `components/tools/tool-renders.tsx` displays collapsible activity rows with a
status icon, readable tool name, and a short argument preview on wider screens.
Three or more consecutive calls share one collapsed summary with their count
and any failures. Assistant text, reasoning, user messages, and approval
decisions end a group. The disclosure opens the individual calls in order.
The expanded panel renders arguments as key-value rows and results as rendered
markdown (`react-markdown` + `remark-gfm` — no raw HTML, safe by default
against backend-supplied content), HTML tables (array-of-objects), pretty
JSON, or plain text. String results that arrive JSON-escaped (literal `\n` /
`\"` / `\uXXXX` — e.g. Agno/Tavily) are decoded first via
`normalizeResultString` (conservative gate: zero real newlines + escape
artifacts present). Expanded arguments and results retain their full text,
including table cells. Long sections show a height-limited preview with
controls to show the full section or collapse it again. **Copy result** uses
the original payload. Memoization keeps result parsing out of disclosure and
copy interactions. Pure helpers live in `lib/tools/format.ts`.

Chart-bearing `query_data_source` results render inline as standalone cards. The renderer validates the chart and its column references against the tool result before drawing. The same payload supplies the table and CSV, including after history replay. See [Chart results in Chat](data-sources.md#chart-results-in-chat).

Larger data-source results carry a reference in the tool message. The authenticated result endpoint loads table pages, chart columns, and the full CSV from the same AgentOS snapshot. A rerun reads the original arguments from the conversation's persisted tool events and replaces the saved rows only after success. Page and export requests check the version shown in Chat so they can reload the result if another tab refreshed it. See [Request a larger result](data-sources.md#request-a-larger-result).

CopilotKit renders AG-UI reasoning messages separately from tool calls.
When the agent supplies reasoning text, the violet **Reasoning** control
expands it. Live reasoning shows **Thinking…**. History replay uses the
settled state.

### Direct chat runtime

`direct-chat` is a built-in CopilotKit registry entry. The application
does not create an agent record for it. Threads use the existing Postgres
runner. The Direct chats view lists the signed-in account’s history across
workspaces. Existing direct conversations use their saved account owner.
Switching workspaces reopens an active direct conversation, including its
draft and model selection. During the reload, the chat view shows the
opening state until the selected conversation is ready. Leaving an agent
chat opens a fresh direct chat in the destination. The stream records the model selection in conversation state so the picker can restore it with
saved history. AgentOS streams replies from the conversation history
without creating an AgentOS session. Supported personal models receive
image attachments when selected. Image output uses the same private
previews and downloads as builder chat. See [Chat attachments](chat-attachments.md).

Direct Chat offers automatic web search by default. The globe by the
composer toggles it for subsequent turns and saves the setting in the
browser across Direct chats and reloads. The run gate forwards the
validated setting to AgentOS for that turn.

### Reply citations

Direct Chat web results and retrieved workspace knowledge passages use the
same inline citation renderer and Sources panel. Hover or focus a label
for a short preview, then activate it to open the full excerpt. Web
sources can open the original page. Knowledge sources identify the
document and show page or section information when available.

AgentOS gives each retrieved source an opaque ID for the current turn. A
citation uses that ID in an internal Markdown link. AgentOS emits source
metadata only when the assistant text cites a source from that turn, and
binds the metadata to the assistant message ID. The runtime validates
those events before streaming or saving them and checks workspace access
again on replay. An unknown ID renders without a citation. See
[Knowledge bases](knowledge-bases.md#citations-in-chat) for the access
rules.

### Multi-agent switching

`chat-shell.tsx` keys the CopilotKit chat by agent and thread and clears the
agent's in-memory state when leaving a conversation. CopilotKit uses
`/connect` to restore an existing conversation opened from history. New
chats get a client-generated thread ID and show the empty composer without
opening a history stream.

While CopilotKit replays a saved conversation, the composer stays in place
and the message view hides the streaming cursor and assistant actions.
**Opening conversation…**
appears only if history is still loading after 200 ms. Live responses use
the normal streaming cursor.

### Mobile viewport and the composer

The chat shell is `h-dvh`, not `h-screen`. On phones `100vh` is the large
viewport (it includes the strip behind the browser URL bar/toolbar), so an
`h-screen` shell grows past the visible area and the document scrolls — the
composer's bottom ends up under the browser chrome (#617). The shell owns the
height; the document must not scroll and only the message thread may. Flex
children that shrink with the keyboard need `min-h-0`.

The root layout declares `viewport.interactiveWidget = "resizes-content"`
(`app/layout.tsx`). Without it Chromium resizes only the visual viewport when
the on-screen keyboard opens and scrolls the document to reveal the focused
textarea — the "tap the composer and the page jumps to the top" bug (#618).
With it the layout viewport shrinks, `dvh` follows, and the composer stays
anchored above the keyboard.

The composer is also compact on phones (#620). CopilotKit's `ChatInput` has
a one-row `compact` layout and a two-row `expanded` layout, but its
`evaluateLayout()` forces `expanded` at ≤767px — an empty one-line composer
renders ~114px tall with a dead controls row beneath the placeholder. An
unlayered `@media (max-width: 767px)` shim in `app/globals.css` relocates the
add, textarea and send grid children onto one row and trims the row to
~56px, matching natural single-line composers. The shim is placement-only:
the textarea's auto-grow still owns height, growing up to its max and then
scrolling internally. It is keyed on `data-layout="expanded"` so it goes
dormant if CopilotKit stops forcing that layout on mobile.

Enter is context-dependent (#621). CopilotKit hard-codes "unshifted Enter
sends" and exposes no setting, so `ChatShell` passes
`input={{ textArea: MobileAwareTextArea }}` to `CopilotChat`.
`components/mobile-aware-textarea.tsx` wraps the default textarea: on a
coarse primary pointer (phones/tablets) it leaves an unshifted,
non-composing Enter to the browser, which inserts a newline; the send
button is the mobile submit path. Fine-pointer devices (desktop) keep
Enter-to-send, Shift+Enter is a newline everywhere, and IME-composing
Enter is never intercepted.

### Human-in-the-loop interrupts

`useInterrupt` (CopilotKit v2) and the handlers in
`components/hitl/approval-card.tsx` render pending approval cards. When the
run resumes, the runner matches the user's choice to the preceding interrupt
and emits an **Approved** or **Denied** activity before the next reply. This
records the user's choice separately from the result of the resumed tool.
Denied decisions use a red circle with a slash and a visible **Denied** label.
For a denied tool call, the runner emits a denial result on that call. Replay
keeps interrupted calls pending until they have a result. For older runs the
runner reconstructs missing receipts and denial results from the recorded
interrupt and resume input.
Builder agents use this flow for [Ask first settings](agent-builder.md#chat-tool-approvals).
If Agno pauses with several requests, Chat shows one card per call and sends the
decisions together.

### Chat markdown tables + the Streamdown attribute bug

Assistant/user messages render through Streamdown (transitive via CopilotKit,
which pins `streamdown: ^1.3.0` → resolves 1.6.x). Streamdown 1.6.x's table
component stamps the inner `<table>` with its wrapper's
`data-streamdown="table-wrapper"` attribute (prop-spread bug; fixed upstream in
streamdown 2.x). CopilotKit's stylesheet styles
`[data-streamdown="table-wrapper"]` with `display: flex`, so that rule lands on
the table itself and destroys the table's column grid — header and body columns
sized independently (misaligned), rows shrink-wrapped inside the full-width box
(dead right space), black gap between header band and first row.
`app/globals.css` carries a deliberate CSS shim
(`[data-copilotkit] [data-streamdown="table-wrapper"] table { display: table }`
+ hug-content/band/hairline polish): don't "clean it up" without first
confirming the installed streamdown is past the bug — the selector only matches
the buggy DOM (once the attribute is fixed upstream it stops matching and the
rule can be deleted). Upgrading CopilotKit alone does NOT fix it (verified
through 1.79.0 — every release, canary included, still pins `^1.3.0`); the
root-cause path is an npm override to streamdown 2.7.0 with its own regression
pass (2.x restructured code-block rendering).

Two related traps:

1. The utility classes Streamdown emits are partially inert — the app's
   Tailwind build doesn't scan node_modules, so `bg-muted/80`, `bg-muted/40`,
   `divide-border`, `border-border` have no rules in the built CSS; the
   effective chat-table styling comes from CopilotKit's
   `[data-streamdown=…]` attribute selectors (inside `@layer components`,
   which unlayered `globals.css` rules beat on cascade + specificity).
2. Customizing the renderer (`CopilotChat`'s `chatView → messageView →
   assistantMessage` slot chain, e.g. `markdownRenderer`) is available if
   Streamdown misbehaves further — the markdown renderer slot receives
   `{ content }` and defaults to `<Streamdown>`.

### Error boundaries

`app/error.tsx` + `app/global-error.tsx` — render-crash recovery UI;
`error.tsx` handles child-segment errors inside the layout,
`global-error.tsx` catches root layout failures (replaces `<html>`/`<body>`).
The boundaries report browser errors. Next.js reports server errors through the request hook.

### Viewport notices (the shared notice stack)

Top-center viewport notices — the SaaS cookie notice (`app/layout.tsx`,
after `{children}`) and the post-checkout `?upgraded=` success and
`?upgrade_cancelled=` cancel banners (both `app/app/page.tsx`, inside
children) — render through one shared stack,
`components/notice-stack.tsx` (#512): each wraps its card in
`<NoticeSlot>`, which portals it into a single module-scoped host div
appended to `document.body` on first use (the one DOM node both subtrees
already share; the same target the workspace switcher dialogs portal to). The
subtree split is why the host is plain DOM rather than a rendered
component: there is no common React parent that owns the notices'
content, portals need no shared one, and nothing depends on render
order — the host is created lazily by whichever notice mounts first and
kept for the page's lifetime (tearing it down would race a notice
mounting from the other subtree), while React drops a notice's card when
that notice unmounts or renders null. The host carries the shared #480
geometry (`fixed top-4 left-1/2 -translate-x-1/2 z-50`, near-full width
capped at `max-w-xl`) laid out as a click-through flex column with a
gap: column layout cannot overlap siblings, and `pointer-events-none`
on the host (cards carry `pointer-events-auto`) keeps the empty band
and the inter-card gap from intercepting the user's first click. On phones
the chat notice stack starts below the header and sits behind the open
sidebar and its backdrop. Each
notice keeps its own card styling, dismissal, and aria roles; a new
viewport notice joins by wrapping its card in `<NoticeSlot>` — never
pin a second fixed top-center geometry (the #519 checkout-cancelled
banner adopted exactly this).

## Error tracking

Sentry integration via `@sentry/nextjs` — automatically captures uncaught
exceptions on both server and client. No-op when `SENTRY_DSN` (server) /
`NEXT_PUBLIC_SENTRY_DSN` (client) is not set, so self-hosters can opt out
entirely by simply not setting the env vars.

Caught failures passed to `logError` reach Sentry once per exception object.
Next.js reports server render failures through `onRequestError`. Client
boundaries report browser crashes and use the server digest to avoid
reporting a serialized server crash again. The Mission worker uses
`MISSION_WORKER_SENTRY_DSN` or falls back to `SENTRY_DSN`. Configure
AgentOS with its own project DSN. Events carry a runtime label so workers
and request handlers can share a project.

The outbound scrubbers allow code locations, fixed operation names, and
parameterized Next.js routes. They discard exception prose, request URLs,
headers, bodies, user data, attachments, and breadcrumbs. Trace spans
retain timing and operation types. AgentOS stream errors include the
discovered model adapter slug. AgentOS reports at the run boundary and
uses the FastAPI and Starlette integrations for unhandled framework errors.
Provider SDK auto-instrumentation is disabled so handled rejections and
internal SDK retries cannot produce duplicate events. Expected validation,
cancellation, and rejected saved model keys stay in the product’s normal
recovery path.

- `instrumentation-client.ts` / `sentry.server.config.ts` /
  `sentry.edge.config.ts` — SDK init (reads DSN from env). The client init
  lives in `instrumentation-client.ts` (Next.js 16 file convention) because
  Turbopack no longer auto-injects `sentry.client.config.ts` into the client
  bundle. The server/edge configs are imported from `instrumentation.ts`
  (runtime-guarded: nodejs imports `sentry.server.config`, edge imports
  `sentry.edge.config`). `instrumentation.ts` also exports
  `onRequestError` calls `Sentry.captureRequestError` so route-handler / Server
  Component / middleware errors reach Sentry — without it, Next.js logs them
  but they never arrive. `instrumentation-client.ts` exports
  `onRouterTransitionStart = Sentry.captureRouterTransitionStart` (required
  by the SDK for client-side route instrumentation).
- `next.config.ts` — wrapped in `withSentryConfig()` (source map upload,
  tree-shaking) + `tunnelRoute: "/sentry-tunnel"` (proxies client envelopes
  through a same-origin endpoint so ad blockers — which filter-list Sentry's
  ingest domain — don't block them). With no `app/sentry-tunnel/route.ts`
  handler file, the SDK wires this in "rewrite" mode: it injects a rewrite
  (matching the `?o=&p=` query params it appends to the transport URL) that
  proxies envelopes straight to Sentry's ingest — there is no route handler
  to emit in the standalone build, and a POST without envelope params
  404s. `proxy.ts` exempts the exact path from the cookie gate because the
  SDK posts envelopes with `credentials: "omit"` (no session cookie by
  design — see docs/security.md); a gated POST 307ed to `/login`, which
  405ed it, so every envelope died before reaching the rewrite.
- `SENTRY_TRACES_SAMPLE_RATE` / `NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE` —
  transaction trace sampling (default: 0.1 = 10%). Set to 0 to disable
  performance traces.

## Static assets & branding

- All icons use the `app/` file convention: `icon.svg` (static layered
  SVG favicon), `apple-icon.tsx` (generated 180×180 PNG via `next/og`),
  `opengraph-image.tsx` + `twitter-image.tsx` (generated 1200×630
  social-share cards via `next/og`). The homepage reuses the SVG, and the
  generated images share its geometry through `TackMark` in
  `lib/brand/tack-mark.tsx`. Next.js auto-wires the metadata into `<head>` with
  content-hashing. `public/` is empty and only needed for static
  URL-referenced assets like `robots.txt` — if any are added later, re-add
  the `COPY --from=builder /app/public ./public` line to the Dockerfile.
- `app/layout.tsx` sets `metadataBase` from `BETTER_AUTH_URL` so OG/Twitter
  image URLs resolve to absolute production URLs.

## Future / extension points

- **PG LISTEN/NOTIFY cache invalidation for multi-instance:** the in-memory
  `Map`s in `PostgresAgentRunner` are per-process. For horizontal scaling
  (multiple Next.js instances), add a dedicated LISTEN connection that evicts
  cache entries on NOTIFY from other instances. Keeps self-host at one
  dependency (PG). Redis only needed if you go multi-region or add it for
  another reason (rate limiting, jobs). Not needed for single-instance OSS
  deploys.
- **Generative UI / shared state (`useCoAgent`)** — requires backends to emit
  `STATE_SNAPSHOT`/`STATE_DELTA` events. The agent builder does (Agno's
  AG-UI translator, given the `agui` extra's `jsonpatch`); a generic AG-UI
  backend may not.
- **Additional backends** — CrewAI, Mastra, Pydantic AI, Google ADK, AWS
  Strands, etc.
- **Integration test suite (testcontainers + real Postgres):** pg-mem doesn't
  support `WITH RECURSIVE` CTEs (used by `PostgresAgentRunner.getHistoricRuns`),
  cross-statement `ROLLBACK`, or pg_catalog index metadata. DONE: the tests
  that need those run against a real Postgres via `@testcontainers/postgresql`
  (`lib/db/test-postgres.ts` — per-file container, skip-with-note when Docker
  is down). The containers are reaped by ryuk when the vitest process exits,
  after a 10s reconnection timeout plus a few seconds per container — so
  `docker ps` stays dirty ~10–45s after
  a suite run (expected; not a leak, see #312). If a hard kill takes ryuk
  down with the process group, the first real-Postgres test in a file sweeps
  old (1h+) Postgres testcontainers only when the creating process is
  provably dead (pid + start token; a live owner protects regardless of ryuk
  state), falling back to the running-ryuk rule where `/proc` is unavailable
  and for containers that carry no owner labels (pre-#585 or a failed read).
  What remains here is broader
  integration coverage: multi-connection
  consistency tests would need the same harness extended beyond the current
  suites.
