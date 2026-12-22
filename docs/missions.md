# Missions

A mission is a long-lived, user-launched background thread. Unlike a chat
run, which answers one message and stops, a mission keeps working toward a
goal across many bounded **cycles** until it finishes, fails, or the user
stops it. The web app never holds the mission open: a worker claims the
mission, runs one cycle, records the result, and schedules the next wake.

This doc covers the data foundation (schema, state machine, wake arithmetic,
dossier, store, claim/lease recovery), the worker that executes cycles, the
session HTTP API that launches and controls missions, the blocker cards and
deterministic tool resolver, artifact storage, provider connections, and the
UI that surfaces them (header, chat, Plan/Artifacts/Timeline tabs, budget
top-up, and liveness banners). Where this doc says "the worker does X", the
primitive exists in `lib/missions/` and `scripts/mission-worker.ts` is its
caller. Connections have their own doc: [connections.md](./connections.md).

## Choosing a schedule

**Until done** is the default for existing missions and new finite goals. Use
it for a task such as preparing five drafts. The agent can request follow-up
runs, and a `done` report completes the mission.

**Daily** and **Weekly** set when the agent reports to you. Pick a local
time, timezone and, for weekly updates, a weekday. Work starts immediately
unless you uncheck **Start working now** to defer it to the first check-in.
The agent chooses its own priorities and follow-up times between updates.
A recurring `done` means the agent is caught up. The assignment stays active
until you stop it, pause it or reach a limit.

For a Friday check-in, an agent can request a Wednesday review and then a
Monday follow-up. The worker runs the Wednesday review, asks for the Friday
update, and retains Monday's work unless the agent revises its plan. **Plan**
shows both upcoming times. **Timeline** records background progress. **Chat**
shows scheduled check-ins, replies to your messages and requests for help.
A check-in sets the attention badge and can send an opt-in link-only email.
The check-in time is when a run becomes due. The update arrives when the
run reports. Worker delays, quiet hours, failures, blocked or paused missions
and exhausted budgets can delay delivery.

For example, choose an Etsy-connected builder agent, **Weekly**, and
**Use Etsy review template**. The first review establishes a dated baseline
from listing counts and IDs. Later reviews compare changes and recommend an
improvement. The template instructs the model to read only. Tool permissions
still come from the agent and connected account. The built-in Etsy tools
do not supply order history, and inventory changes cannot establish sales.
Approval mode covers the specific functions listed under Tool approvals.
Only attach tools you are comfortable letting the mission use.

Check-ins and work sessions share the cycle budget (default 100). Steers,
resolving a blocker, approval resumes, retries, resuming and topping up an
exhausted budget can also trigger work. A single cycle can make multiple
tool calls. A cycle cap does not bound spending in dollars.

In **Plan**, edit the schedule while waiting, paused or blocked. Changing
a waiting mission to a new calendar recomputes its next wake. Switching to
Until done preserves the pending wake. Paused and blocked missions keep
their status. Edit constraints while waiting or paused to change instructions
in every future fresh prompt without waking the agent. A chat message instead
asks for immediate work on a sleeping mission.

## Statuses and transitions

| Status | Meaning |
| --- | --- |
| `queued` | Due (or will be due) and waiting for a worker. |
| `running` | A worker holds the lease and a cycle is in flight. |
| `waiting` | A future check-in or agent wake is scheduled. |
| `blocked` | The mission needs an answer before it can do more work. |
| `paused` | Stopped by the user, budget, repeated failures, quota, or an owner/agent configuration problem. |
| `completed` | A finite mission reported `done`. Only a reopen (`completed → queued`) revives it. |
| `failed` | Terminal failure: the mission's agent was deleted before a cycle could run. Retry is `failed → queued` (it fails again while the agent is gone). |
| `cancelled` | Terminal. A cancelled mission cannot be reopened. |

Only `queued` and `waiting` are claimable. A blocked or paused mission is
never claimed: resolving a blocker or resuming writes `queued` first, so the
worker's claim remains the only transition into `running`. A generic status
transition refuses `running` outright (`MISSION_CLAIM_REQUIRED`) — it has no
lease and would be invisible to both the concurrency count and recovery. The
full table lives in `lib/missions/state-machine.ts`; every status transition
carries its expected current status, so a transition that lost a race returns
"no row" rather than corrupting state.

## Schema (migrations 0022, 0023, 0025, 0027–0037)

- **`missions`** — the mission row: goal, success criteria, constraints,
  status, budget (`max_cycles` / `cycles_used`), schedule (nullable `schedule` JSONB, `next_wake_at`,
  `wake_reason`, quiet hours, minimum wake interval, cycle timeout), the
  dossier/plan JSONB, and the lease. `user_*` is a snapshot of the launcher
  so the worker can build a request identity with no browser session; the
  worker re-validates it against the member table on every cycle. A lease
  owner always has an expiry.
- **`mission_cycles`** — one row per cycle attempt (`seq`, `run_id`, status,
  wake reason, the authoritative report JSONB, platform-key spend,
  `uncertain`, `report_discarded`). The worker reads the report here, never
  from model text. `report_discarded` marks a cycle the user explicitly
  stopped or interrupted; its report is cleared and ignored even if a late
  callback arrives.
- **`mission_events`** — the UI's append-only timeline. The store keeps the
  newest 2,000 rows per mission and truncates payloads at 8 KB.
- **`mission_messages`** — the curated chat stream (goal, steers, cycle
  summaries, blocker/approval cards). The full transcript stays in the
  thread tables. `consumed_at` marks a queued user message as included in a
  cycle prompt; consumption is an atomic claim, so a steer is delivered to
  exactly one prompt.
- **`mission_spending`** — paid reservations keyed by mission and operation.
  Each reservation carries its cycle, run, amount and operation name.
- **`mission_memory`** — dated decisions, results and lessons from settled
  cycles. Each entry references its source cycle. Deleting a mission deletes
  its archive.
- **`mission_blockers`** — at most one open blocker per mission, enforced by
  a partial unique index. A pending request stays on its original card.
- **`mission_commands`** — the durable control plane for a running mission
  (pause, stop, interrupt, steer, approve, resolve, budget, retry, reopen).
  The web process cannot abort a run living in the worker, so it records the
  intent; the worker applies it and stamps the row. Applying a command and
  stamping it happen in one transaction, so a replay is a no-op.
- **`artifacts`** — metadata for a saved image/file; the bytes live in the
  private object bucket under `storage_key`. `mission_id` cascades, but the
  objects are captured in the delete transaction and removed after commit.
  The table keeps `org_id`/`user_id` so a non-mission artifact can exist
  later, and `cycle_id` links a file to the cycle that produced it.

A mission also owns a normal thread (`thread_metadata` + transcript tables)
so its conversation is inspectable, but normal runs are rejected on that
thread and the sidebar hides it from the regular thread list (later PRs).

## Wake arithmetic (`lib/missions/wake.ts`)

- Immediate launches bypass quiet hours and minimum spacing for the first
  run. Deferred launches respect quiet hours.
- Recurring missions track `work_wake_at` separately from `next_check_in_at`.
  The earlier time becomes the indexed `next_wake_at`. The API exposes
  `workWakeAt`, `nextCheckInAt`, `lastCheckInAt` and `nextWakeAt`. Editing
  the schedule recalculates the calendar without erasing the work wake.
- `continue` requests another work session as soon as spacing permits unless
  the agent supplies a later `wake_at`. `wait` requests a specific time or
  defaults to one hour. A recurring `done` can also include `wake_at`.
  A new request replaces the single pending work wake. A `done` with no
  request preserves an existing future work wake. If none remains, the
  calendar wakes the mission next. Finite `done` still completes the mission.
- Only a cycle that started at or after a scheduled check-in can deliver it.
  If an earlier work session crosses the deadline, the check-in remains due.
  Equal times share one cycle. A successful check-in advances the calendar
  to the next local slot after settlement, coalescing missed check-ins.
  The preview, app, and worker use the timezone data bundled with the app.
  Daylight saving changes preserve local time. A skipped time moves to the
  first valid minute and a repeated time gets one slot. Quiet hours apply
  to both times. The minimum interval applies to autonomous work requests.
- On a due cycle the prompt includes up to 20 recent background summaries
  from the retained journal since the previous check-in. It asks for a
  progress report in `result` even when more work remains. Chat falls back
  to the summary and next step. The message, calendar advancement, work
  wake and report marker commit together under the lease. A failed or
  mission-wide blocker leaves the check-in outstanding for the next successful run.
- An agent-supplied `wake_at` is never sooner than
  `last_cycle_start + min_wake_minutes`. Measuring from the cycle start (not
  the report time) means a long cycle has already satisfied the interval,
  while a crash loop is still clamped.
- A wake inside quiet hours moves to the end of the window in the mission's
  IANA timezone. The window is half-open `[start, end)`, and overnight
  windows work across midnight and DST transitions.
- `wait` with no `wake_at` falls back to one hour after the report.
- Failed cycles requeue with exponential backoff
  (`min_wake_minutes × 2^(failures−1)`, capped at 60 minutes); repeated
  failures pause the mission instead of looping.

## Task planning

Each cycle the agent reviews its backlog against the goal, new messages and
results. It can create follow-ups, change priorities or deadlines, revisit
blocked tasks and cancel obsolete work. For example, if a sale depends on
checking stock, a high-priority sale moves the stock check ahead of routine
work. If inventory turns out to be low, the agent can lower the sale's
priority, add a restocking task and explain the change in `decision`.

**Plan** and the worker use the same ordering from `lib/missions/tasks.ts`.
Ready tasks come first. Overdue tasks take precedence, followed by priority,
earliest deadline, work in progress and the agent's own order. Prerequisites
inherit urgency through the dependency chain. The agent can revise this
suggestion as evidence changes. A deadline guides its choice of `wake_at`.
Deadlines do not schedule extra wakes. A blocked task leaves independent
work available. A mission-level `blocked` report still
stops the whole mission for help.

Each `mission_report.plan` is a complete snapshot of up to 50 tasks stored
in the existing `missions.plan` JSONB column. The worker supplies the whole
snapshot separately from the bounded dossier, with ready and overdue IDs.
The 64 KB callback body limit still applies. Tasks use the following fields.

- A stable positive integer `id` (1–999999), a `step` of up to 500 characters,
  `priority` of `high`, `medium` or `low`, and a `status` of `todo`, `doing`,
  `done`, `blocked` or `cancelled`.
- Optional `depends_on` with up to ten distinct IDs from the snapshot.
  Prerequisites must be done before work enters `doing` or `done`.
- Optional `due_at` with an ISO 8601 timestamp and offset. A `note` of up to
  240 characters is required for blocked and cancelled work.

The callback rejects duplicate IDs, missing or circular dependencies,
silent removal of open tasks and premature completion of a finite mission.
The agent can correct the report before the first valid submission wins.
Closed tasks can be omitted in later reports along with references to them.
Timeline summarizes changes by ID. Decisions retain the agent's reasoning.
Progress counts completed tasks in the current snapshot and excludes
cancellations.

Existing plans and stored reports remain readable. Deploy the AgentOS tool,
web app and worker together so the next report assigns IDs and priorities
to legacy steps. No database migration is required.

## Dossier (`lib/missions/dossier.ts`)

The dossier is the mission's durable memory and is rendered into every cycle
prompt alongside the plan. It includes the goal, success criteria,
constraints, decisions, artifacts, the open blocker, last report, recent
messages and agent state. The mission can resume after session pruning or
a worker restart.

The agent may merge its own `state` (8 KB per report, 32 KB merged) but can
never overwrite the user-authored goal/criteria/constraints or the
worker-owned plan/artifacts. Secret-shaped state keys are redacted at merge
time and again at render time, and the worker passes the run's known secret
values through an exact-value scrub before the prompt is sent. The rendered
dossier is capped at 36,000 characters to fit the complete validated goal,
criteria and constraints plus bounded memory. Recent summaries, artifacts and
decisions render newest first. Optional `mission_report.handoff` replaces
working notes (1,500 characters) and `decision` adds a dated entry (500
characters, consecutive duplicates suppressed, latest 50 retained). Omission
preserves prior values. Both appear on the Plan tab. The worker supplies the
previous report time and the current budget in every fresh prompt.

## Long-term memory

Missions archive their decisions and outcomes as reports settle. The agent
can add up to four new entries per report in `memories`, each with a
`kind` of `decision`, `result` or `lesson` and up to 600 characters of
`text`. Entries work best when they identify the situation, the result and
what to repeat or change. The archive also captures `decision`, `summary`
and `result` from the report. Exact duplicates of the same kind are skipped.

At the start of a fresh cycle, the worker uses the latest owner message,
the first ready task, the previous next step and the goal to find up to six
relevant entries. While working, the agent can call `recall_mission_memory`
with focused keywords or record IDs and an optional entry kind. PostgreSQL
ranks keyword matches across the mission's full archive. The search needs
no embedding provider. Entries carry their date and source cycle so the
agent can weigh them against current instructions and verify outcomes.

Only a settled report enters the archive. The archive write shares the
transaction that applies the report and records its settlement. AgentOS
redacts known per-run credentials from these report fields before they
reach the callback mailbox. The worker also scrubs them before settlement.
The recall callback requires the active cycle's mission token and matches
the mission, organization and owner. The archive excludes raw tool logs,
merged state and chat transcripts.

The archive starts with reports settled after the upgrade. The existing
dossier and Chat history remain available. Entries stay with the mission
until deletion, independently of dossier and journal retention.

## Claim, lease, and recovery (`lib/missions/scheduler.ts`)

- A worker claims one due, unleased (or lease-expired) mission with
  `FOR UPDATE SKIP LOCKED`, then checks the user's concurrent-cycle cap under
  a per-user advisory lock. The cap check is authoritative after the lock; a
  capped candidate is rolled back and the next candidate is tried, so one
  busy user cannot park the worker.
- The claim sets the lease owner, expiry, and heartbeat, and moves the
  mission to `running`.
- Recovery finds `running` missions whose lease expired (or whose owner is
  missing), re-checks under `SKIP LOCKED`, marks the in-flight cycle
  `interrupted`, and clears the thread's stale `run_state` lock. If no report
  landed, the cycle is also `uncertain`, its consumed messages become pending
  again (at-least-once delivery of a steer), and the failure counts toward the
  pause threshold. If a report landed before the crash and the cycle has no
  unresolved tool attempts, the next claim reconciles it with
  `getLatestReportedCycle`. An unresolved tool attempt puts the mission into
  owner review. Repeated interruptions also ask for a recovery review. A
  report on a cycle the user explicitly stopped or interrupted is the one
  exception: it is discarded rather than reconciled, because the user ended
  that cycle and (for interrupt) expects the queued steer to run next.

## HTTP API

All session routes require a signed-in user (or the solo synthetic admin)
and resolve the mission by `(user_id, org_id)`; org admins get no override, so
another user's mission is a 404. Every route answers 503
`MISSIONS_NOT_CONFIGURED` when `MISSION_CALLBACK_SECRET` is missing or too
short — a deployment in that state cannot receive a report, so the UI hides
the surface instead of showing a list that can never progress.

| Method | Path | Purpose | Limit |
| --- | --- | --- | --- |
| GET | `/api/missions` | launcher's missions, newest first | `missionRead` |
| POST | `/api/missions` | create on a builder agent (active cap, default 5) | `missionCreate` |
| GET | `/api/missions/:id` | detail + latest cycle/report + open blocker + `leaseStaleAfterMs`; `include=timeline,messages&after=&messagesAfter=&messagesLimit=` | `missionRead` |
| PATCH | `/api/missions/:id` | title (mirrored to the thread), `emailNotifications`, `schedule`, `constraints` | `missionMutate` |
| DELETE | `/api/missions/:id` | delete mission + thread rows + tombstones the thread; removes artifact objects after commit; 409 `MISSION_LIVE` while leased | `missionMutate` |
| POST | `/api/missions/:id/seen` | clear `needs_attention` | `missionMutate` |
| GET | `/api/missions/:id/messages` | curated chat history (`before`, `limit`) | `missionRead` |
| GET | `/api/missions/:id/timeline` | journal events (`after`, `order=asc\|desc`) | `missionRead` |
| GET | `/api/missions/:id/artifacts` | artifact metadata, newest first (no storage keys) | `missionRead` |
| GET / POST | `/api/missions/:id/triggers` | list or create event triggers with `{source, label}` | `missionRead` / `missionMutate` |
| PATCH / DELETE | `/api/missions/:id/triggers/:triggerId` | rotate a bearer token, save an Etsy signing secret, or remove the trigger | `missionMutate` |
| POST | `/api/internal/mission-triggers/:triggerId` | receive a signed Etsy webhook or a bearer-authenticated generic webhook | `missionTrigger` |
| POST | `/api/missions/:id/steer` | `{message, interrupt?}` | `missionMutate` |
| POST | `/api/missions/:id/pause` | pause now, or queue the command while running | `missionMutate` |
| POST | `/api/missions/:id/takeover` | request owner control, interrupting an active run | `missionMutate` |
| POST | `/api/missions/:id/takeover/return` | return control with `{requestedAt, note?}` from the current takeover | `missionMutate` |
| POST | `/api/missions/:id/resume` | resume a paused mission (budget pauses need headroom) | `missionMutate` |
| POST | `/api/missions/:id/stop` | cancel; a running mission gets a stop command | `missionMutate` |
| POST | `/api/missions/:id/reopen` | `{message?}`; completed → queued | `missionMutate` |
| POST | `/api/missions/:id/recovery` | review failed work with `{reviewId, note}` and queue a fresh cycle when permitted | `missionMutate` |
| POST | `/api/missions/:id/retry` | failed → queued | `missionMutate` |
| POST | `/api/missions/:id/budget` | absolute `{maxCycles}`; +500/request, lifetime 2000 | `missionMutate` |
| POST | `/api/missions/:id/blockers/:bid/resolve` | resolve the open input, tool or connection request | `missionMutate` |
| POST | `/api/missions/:id/blockers/:bid/secret` | write-only credential save, then resolve the secret blocker | `missionMutate` |

`POST` and `PATCH` accept a nullable `schedule`. A daily example is
`{"frequency":"daily","time":"09:00","tz":"Europe/London"}`. Weekly uses
`"frequency":"weekly"` and a required integer `weekday` from 0 (Sunday)
through 6 (Saturday). API creation starts immediately unless
`startOnSchedule: true` is supplied with a schedule. The dialog sends that
flag when **Start working now** is unchecked. A settings write that races a claim
returns 409. Send `constraints: null` to clear standing instructions.

`after` is the timeline event-id cursor; `messagesAfter` is the message
`seq` cursor and the response's `messagesCursor` is the next value to send.
Both are monotonic per mission, so one combined poll can fetch only what the
UI has not seen without re-reading the newest page. `order=desc` on the
standalone timeline route returns the newest page first; the Timeline tab
uses it to seed without replaying the oldest events, then continues forward
from the newest id through the combined poll. The timeline route also accepts
`before` to page backward, and an initial message page advertises
`messagesHasMore` when older history exists.

JSON request bodies on these session routes are capped at 256 KiB; an
oversized body is rejected with 413 before zod parses it. `GET /api/missions/:id`
also derives `leaseStaleAfterMs` from `MISSION_HEARTBEAT_MS` and
`MISSION_LEASE_TTL_MS` (falling back to the defaults when unset/invalid) so
the UI's liveness warning follows the worker's configured timing.

**Internal report callback.** `POST /api/internal/missions/:id/report`
(mission bearer token, 64 KiB body cap) is a first-write-wins mailbox: it
stores only the first report for a cycle, never mutates mission or cycle
status, and returns `{ok: true, cycle_id, stored: false}` for a duplicate or
later write (the first stored report stays authoritative). A later callback
for a cycle marked `report_discarded` is likewise ignored. This is why a
model that calls `mission_report` twice in one cycle cannot rewrite the
outcome — the first report wins.

Two planes keep control deadlock-free (plan §6.3). A mission with no worker
lease is transitioned synchronously by the route. Stop closes open
requests. A task request can stay open when paused. Steering and reopening
queue their messages as part of the transition. Reopen and retry check the
active cap under the same per-user advisory lock as a worker claim. A `running` mission is controlled through
`mission_commands`: pause/stop/interrupt/steer are applied by the worker on
its command poll or at the cycle boundary, and a lost worker never consumes a
command it cannot apply. Steering and report settlement serialize on
the mission row. If a message arrived after prompt creation, a successful
report queues a follow-up immediately, even after `done`. Pauses, budget
limits, failures and open blockers still take precedence.

Creation validates that the agent is a builder agent in the caller's org with
a resolvable AgentOS endpoint. `MISSION_ACTIVE_LIMIT` (default 5) caps the
owner's `queued`/`running`/`waiting`/`blocked`/`paused` missions; terminal
missions do not count. The active-cap read happens at request time, like the
rate-limit env overrides (`MISSION_READ_RATE_MAX`/`MISSION_MUTATE_RATE_MAX`/
`MISSION_CREATE_RATE_MAX`).

**Mission threads are not chat threads.** The CopilotKit runtime rejects a
`/run` or `/suggest` on a mission thread with 409 `MISSION_THREAD`, and
`PATCH`/`DELETE /api/threads/:id` refuse one too — `deleteThread` would
tombstone the id and permanently brick a mission that still has budget. The
runner's thread-cache refresh excludes mission threads in SQL
(`missions.thread_id`), so they never leak into Conversations while the
missions API is loading or disabled (503); the client-side mission-thread
filter is a second layer. The worker calls `runner.run()` directly, so these
HTTP guards do not affect it. The conversation list is filtered on the server
as well, so a mission thread cannot surface as a normal chat while the
missions list is loading or disabled. Mission deletion uses SQL for the
thread tables (the runner's owner check is a process-local cache), inserts the
`deleted_threads` tombstone, and removes the mission row in one transaction. The artifact storage keys are read before
the cascade and the objects are deleted after commit; a failed object delete
is logged and never resurrects the mission.

## Artifacts and storage

Mission cycles can save images/files with the dispatcher-injected
`save_artifact(name, mime, url?, base64?, metadata?)` tool. The tool POSTs to
`/api/internal/missions/:id/artifacts` with the same mission token as the
report callback and returns only `{artifact_id}` — no bucket key, URL, or
signed link.

- **Bytes.** Exactly one of `url` (https only) or `base64`. URLs are fetched
  with `assertSafeUrl` + `fetchGuardedRedirects`, so private/link-local
  endpoints and redirects into them are refused. The body is counted as it
  streams and capped at 25 MB decoded / 35 MB request; base64 is decoded
  directly. The declared MIME is never trusted: the bytes are sniffed and a
  mismatch is a 400.
- **Generated assets.** A toolkit that produces bytes in-process (the local
  `dalle` GPT Image toolkit) returns a short-lived `agentos-asset://…` URL
  instead of making the model copy multi-megabyte base64. The agent-builder's
  `save_artifact` resolves that reference to base64 before POSTing to the
  https-only route; unknown or expired references fail with a readable tool
  error so the agent can regenerate within the same cycle. Assets are
  process-local and bounded (32 files / 256 MB / 1 hour).
- **MIME allowlist.** PNG, JPEG, WebP, GIF, PDF, CSV, plain text, and zip.
  SVG and HTML are deliberately excluded — an inline response from the app
  origin would be a stored-XSS primitive.
- **Caps.** 50 artifacts and 500 MB per mission, enforced in code under the
  mission row lock. Bytes are uploaded before the transaction; if the cap
  loses the race the just-uploaded object is deleted again and the agent gets
  a readable 409. `metadata` is capped at 4 KB and passed through the dossier
  state sanitizer before it is stored, so secret-shaped keys (API keys,
  tokens, passwords, etc.) are redacted. `toPublicArtifact` applies the same
  sanitizer at read time so legacy rows can never return a credential-shaped
  field verbatim.
- **Storage.** `lib/storage/client.ts` talks to any S3-compatible store:
  `STORAGE_ENDPOINT`, `STORAGE_REGION`, `STORAGE_BUCKET`,
  `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY`, and
  `STORAGE_FORCE_PATH_STYLE`. The bucket is private and keys are random
  (`missions/<missionId>/<uuid>`); the app proxies downloads. The bundled
  compose stack runs a MinIO-compatible server (`pgsty/silo` — upstream
  MinIO deleted its community images in September 2026) and creates the
  bucket once at startup. Hosted deployments can use any compatible private
  bucket, including Railway Buckets. For a Railway bucket, reference its
  `ENDPOINT`, `REGION`, `BUCKET`, `ACCESS_KEY_ID`, and `SECRET_ACCESS_KEY`
  as the matching `STORAGE_*` variables on the TackUI web service. New Railway
  buckets use virtual-hosted addressing, so leave
  `STORAGE_FORCE_PATH_STYLE=false`.
  An unconfigured bucket answers 503 `ARTIFACT_STORAGE_UNAVAILABLE`; the
  rest of the app boots normally.
- **Download.** `GET /api/artifacts/:id` accepts either the owner's session
  (rows are matched by user/org) or a mission token bound to the artifact's
  mission. A token for another mission is a 403 even if the id leaks.
  Raster images render `inline`; everything else is `attachment` with an
  RFC 5987 filename. Responses carry `Cache-Control: private, no-store`,
  `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: sandbox`.
  The bucket key never leaves the server. The proxy bypasses the cookie gate
  for this route (the route does its own token/session check) but the global
  per-IP flood cap still applies.
- **Cleanup.** Mission delete captures storage keys inside the transaction,
  deletes the metadata rows via the mission cascade, then removes objects
  best-effort after commit. A failed delete is logged with the mission id and
  key (never the bytes) and left for bucket lifecycle/reaping.

## Blockers and the resolver (`lib/missions/blockers.ts`, `lib/missions/resolver.ts`)

A mission can have one open request. Its card stays in Chat while the mission
is queued, working, waiting or blocked. A report can open a task request by
setting `blocker.task_id` to the ID of a task marked `blocked` in its plan.
The worker schedules a follow-up if a separate task is ready. The pending
task and tasks that depend on it stay on hold. Other work uses the usual
budget, wake interval and quiet hours. When no independent work remains,
the mission waits for your answer. Mission-wide requests, including missing
run-gate credentials, still stop work.

The detail response carries the open request as `blocker`. A report puts
provider fields under `request`, while the run gate stores them at the top
level. `normalizeMissionBlocker` handles both shapes. Additional obstacles
can be noted in the task plan while a request is open.

- **Input.** The canonical question shape is
  `{key, label, type: "text"|"select", options?, placeholder?}`; the
  normalizer also accepts the legacy aliases agents have reported
  (`{id, question, type: "single_choice"}` and string or `{label,value}`
  options) and maps them into that shape. Select questions render as a
  radio choice list; text questions as a text input. The card refuses to
  submit until every question is answered, and the route repeats that check
  (including rejecting an input blocker whose declared questions could not be
  read, rather than resolving it with no answers). An unreadable question list
  shows a reload notice instead of a "Check again" button. Stored answers go
  into the blocker's resolution and become a pending user message in the same
  transaction — the next cycle's prompt receives them through the dossier's
  queued-message section. Answers are mission history, not encrypted storage;
  the card warns against entering passwords or API keys there. The
  `mission_report` tool description and cycle prompt both document the exact
  canonical shape so new blockers stay on-contract.
- **Secret.** The card is write-only: field keys are pinned to the blocker's
  declared fields, values are encrypted through the credential store under
  the per-user keyed lock (merged over the fields already stored, never
  logged or echoed), and the resolve happens in a SECOND transaction. A blank
  field keeps the saved value; at least one new value is required. If the
  mission already left the blocked state, the credential stays saved and the
  response says so instead of rolling the save back. "Check again"
  re-resolves once the credential is present.
- **Tool.** The worker enriches the blocker payload with the deterministic
  resolver outcome when it opens the card; resolving re-runs the resolver
  against live state. Still missing → 409 with the current reason; catalog
  unavailable → 503, and the mission stays blocked rather than resolving on
  absent evidence. When the resolver reports `attached: true`, the card reads
  as a tool error with a "Retry mission" action rather than a missing
  capability/attach prompt. The cycle prompt and report tool also instruct
  the agent not to open a `tool` blocker for an API error from an already
  attached tool — fix the call or report `continue`/`wait` with the error in
  `next_step`.
- **Connection.** The card shows provider, stage (app credentials / OAuth /
  scopes), required scopes, and the authorize URL. When the app pair is
  missing it embeds the provider's app form (fields and copy come from the
  connection provider metadata) and saves write-only; "Connect account"
  starts the PKCE flow and "Check again" re-runs the run gate's live
  readiness check. A connection resolve
  is accepted only when `connectionReadiness` passes (app → grant → scopes);
  otherwise it returns 409 `MISSION_BLOCKER_UNRESOLVED` with the
  stage-specific remedy instead of queueing a cycle the gate would
  immediately block again. The OAuth callback auto-resolves open connection
  blockers for the user/provider. See [connections.md](./connections.md).
- **Approval.** The card names the risky action and its arguments and records
  accept/deny with an optional note through
  `POST /api/missions/:id/approvals/:bid`. With no budget headroom it returns
  409 `MISSION_BUDGET_EXHAUSTED` and leaves the card open for a top-up.

The answer and its delivery are recorded together. A waiting or blocked
mission queues immediately. When a cycle is running, it finishes with its
original task restrictions and the next cycle receives the answer. A user
pause stays in effect when an answer arrives.

`lib/missions/resolver.ts` answers "who can actually fix this?" in order: the
agent snapshot's attached tools (already attached → `add_to_agent` with
`attached: true`), the platform catalog (enabled, available, and
deliverable but unattached → `add_to_agent`; installed but disabled →
`enable_toolkit`; enabled but unavailable/undeliverable →
`build_integration`), the org's MCP connectors (exists but unattached →
`add_connector`, fixed by the agent author), a small code-owned alias table,
and finally `build_integration`. Matching normalizes the service name and strips
trailing qualifiers ("Etsy API v3" is "etsy"), and treats every function of one
toolkit as a single attachment — the builder's default "take the whole
toolkit" stores one entry per function. Product words may match a callable or
a connector when the candidate also names the same known vendor (a "Sheet
Sync" connector whose URL is on googleapis.com); generic qualifiers ("admin",
"sync", "integration") never count as products, and a bare vendor word never
decides the product, so neither an attached Google Calendar toolkit nor an
Excel sheet tool satisfies a Google Sheets gap. A very short key ("git") must
match a whole word, not a substring of "digitalocean", and a bare vendor gap
that matches several toolkits stays ambiguous instead of claiming a match.
When the capability text names a function verbatim (e.g. `"create_image (square
PNG product image)"`), that exact function name decides the match for both the
agent snapshot and the catalog — generic product words can collide across
unrelated toolkits (`"image"` matches both `create_image` and
`upload_listing_image`), so they never override an explicit function name.
The actor follows the resolution — agent author,
org admin, platform admin (self-host names the operator), or developer — and
an unknown capability never escalates to a generic "contact an admin". The
gate's missing/unreadable MCP connector blockers resolve through the same
card; the re-check reads the agent's CURRENT requirements (what the run gate
actually checks), so deleting and recreating a connector under a new id works
once the agent is re-saved. When more than one healthy toolkit matches, the
card lists them and asks the author to attach one. Actor names stay
role-based: the agent snapshot carries no owner identity, so the card names
the role that can act rather than guessing a person.

## Spending limits

Set a USD limit when creating a mission or in **Plan → Spending limit**.
Enter the maximum amount to reserve per model request and for each tool
the mission may call. Tool names are exact, including names discovered
through MCP. Enter zero for a tool that is free. Unpriced tools stay
unavailable. Mission reporting and recall of the mission's own archive
remain available. Tool permissions and action approvals still apply.

Before dispatching a model request or a priced tool call, AgentOS asks
TackUI to reserve its configured amount. All concurrent calls draw from
the same mission limit. Failed attempts remain reserved because the service
may still have charged. The balance carries across wakes and restarts.
The worker stops before authorizing an operation that would exceed the
limit. Plan shows the amount needed and offers a higher limit for the owner
to approve. You can also edit the amounts between runs, leave the mission
paused, or stop it. Raising the spending limit leaves a user pause in
effect and does not bypass the cycle budget or a tool approval.

These amounts are owner-configured estimates, not prices fetched from a
provider. Use upper bounds that cover side effects, internal retries, and
any additional requests made by a tool. Reservations and provider invoices
can differ. The spending limit applies to supported platform model
requests and locally dispatched tools. Provider-hosted tools and additional
model pipelines that cannot be metered are unavailable in spending-limited
runs. Missions without a spending limit keep their current behavior.

## Tool permissions

Enable **Set custom tool permissions** when launching a mission, or open
**Plan** and choose **Edit tool permissions** between runs. Set the default
for unlisted tools and add rules by exact name. Use **Deny** for unlisted
tools and allow individual names to create an allowlist. Plan suggests
attached function names and names discovered during a run, including MCP
tools. New tools follow the unlisted rule. Missions without a custom policy
use their existing approval mode.

Each rule applies to the named function wherever it is attached. Allow lets
the function run automatically. Require approval pauses before it executes.
Deny makes the function unavailable and overrides a previously recorded
approval if the worker has yet to execute it. The dispatcher applies the
policy to the final list of functions after MCP discovery. It excludes
ambiguous duplicate names and provider-hosted tools that cannot be gated
locally. The mission reporting function stays available.

A batch of guarded calls appears as one request covering the listed calls
and their arguments. Approve authorizes that batch once. Deny rejects the
batch. While a request is open, independent cycles keep tools permitted to
run automatically and defer tools that need another approval. Permissions
govern function calls. A broad tool can still perform actions permitted by
its own service credentials, so use narrow tool grants for an allowlist.

## Tool approvals

Without custom permissions, a mission in `ask_before_risky` mode pauses before a risky write. The worker
sends its code-owned `MISSION_RISK_TOOLS` list (`publish_listing`,
`delete_listing`, `update_inventory`, `update_listing`) in `mission_context`;
the dispatcher arms only those Functions with Agno's
`requires_confirmation` after every per-run Function is attached. Construction
is per run, so interactive chat is never armed. Phase-1 Etsy draft creation
(`create_draft_listing`) and image upload (`upload_listing_image`) are
deliberately safe and stay unguarded.

- **Tool-level (Agno pause).** A run that finishes with a risk tool call and
  no `TOOL_CALL_RESULT` for it is a confirmation pause. The worker marks the
  cycle `waiting_approval` and opens an approval card in the same transaction.
  A dispatcher-emitted `mission.approval_required` event takes precedence.
  With a saved backlog the worker identifies the focus task before the cycle.
  It uses the single task in progress or the first ready task. If the focus
  is ambiguous or the backlog is unavailable, the whole mission waits.
  During independent cycles AgentOS withholds the guarded tools.
- **Resume.** The approval route records `{accepted, note?}` on the blocker.
  The next claim reads the resolved decision and
  re-runs the full run gate (credentials, connection readiness, owner/agent
  revalidation); a blocked gate surfaces a fresh blocker instead of resuming
  a run that cannot proceed. The resume is a new AG-UI run on the same
  thread with one trailing `role:"tool"` message — `{"accepted":true}` or
  `{"accepted":false,"note":"…"}` — which the dispatcher routes to
  `resume_paused_run`. Accept continues the paused call; denial returns a
  tool result the model can react to, so it can propose a safe alternative
  rather than retrying the write. The resume charges budget once. If other
  cycles ran in the meantime, the continuation is linked to the original
  cycle and recorded after them. The callback retains the tool outcome and
  leaves changes to the current plan and durable state for a fresh cycle.
  Without intervening work the worker resumes the original cycle. If the decision is missing, the cycle
  settles as a failure and requeues. A note submitted with **Approve** is
  stored as a queued user message for the mission's next cycle — the paused
  tool call itself re-executes with its original arguments, and Agno only
  reads `note` on rejection — so what the user typed is never dropped. A note
  submitted with **Deny** rides the rejection tool result and guides the
  model's retry.
- **Protocol-level.** A `blocked` report with `kind:"approval"` has no
  tool call to resume. Use it for decisions separate from approving a guarded
  tool. Its `request` may describe the action, but a
  model-supplied `toolCallId` is deliberately not trusted or carried at the
  top level of the blocker payload (the raw request may still echo it under
  `payload.request`; nothing reads that value). Accept/deny queues a user
  message (`Approved: …` / `Denied: …`) for the next cycle, so the model sees
  the decision in its dossier.

## UI shell (`/app`)

The app keeps its single `ChatShell` surface; missions are a section of the
existing sidebar and a view in the main pane, not a new route tree.

- **Sidebar.** The expanded sidebar lists missions under the agents:
  needs-attention first, then running, queued/waiting, paused, completed,
  and failed/cancelled. A row carries the agent avatar with a status dot,
  the title, a live subtitle ("Needs you", the current activity, the next
  wake, or a pause reason), and `cycles_used / max_cycles`. A `blocked`
  mission stays in the needs-you count and keeps its amber row/tile state
  even after opening it clears `needs_attention`, so the sidebar does not
  disagree with the header's "Needs you" while the blocker is open. Up to five
  finished missions stay visible behind a "Show older" toggle; active rows
  and the active mission are never hidden. The collapsed rail shows a few
  mission tiles (first letter after stripping the auto-generated `Mission: `
  prefix, plus status dot) and a new-mission button, keeping the active tile
  visible. When `GET /api/missions` answers `503 MISSIONS_NOT_CONFIGURED`,
  the section is hidden — a deployment without `MISSION_CALLBACK_SECRET`
  cannot receive reports, so a visible list would be a dead end.
- **Thread filtering.** Mission threads are excluded from the runner's
  thread list in SQL (`refreshCacheFromDB` joins `missions`), so they stay
  out of each agent's Conversations list even when the missions API is
  loading or disabled; the client-side `missionThreadIds` filter is a second
  layer. The runtime's thread APIs still work for replay, while the
  server-side guards above remain the authority.
- **New mission dialog.** Agent picker (builder agents only), schedule, goal,
  success criteria, constraints, approval mode, optional quiet hours with a
  browser-timezone default, and per-mission email opt-in. The cycle budget
  (25/50/100/200/custom) and cycle timeout (15–120 min) live under a
  collapsed **Advanced settings** disclosure; defaults are 100 cycles and
  60 minutes. The minimum wake interval is an internal anti-loop guard
  (5 minutes) and is not user-configurable. `POST /api/missions` starts the
  mission and selects it. With no builder agent the dialog explains why and
  links to the builder, with a Cancel control to close the empty picker.
  Creation requests time out after 15 s.
  For Until done with an Etsy-connected tool, a "Use Etsy drafts
  template" action prefills the goal, criteria, and constraints for the
  first Etsy mission (five drafted, illustrated listings; drafts only,
  never publish). The template is editable and is not applied
  automatically — switching agents never silently rewrites a goal the user
  already typed.
- **Mission view.** The sticky header shows the title with Rename/Delete
  actions, status pill, agent, current activity, budget, next wake, last
  update, and email toggle, with Pause/Resume/Reopen/Retry/Stop controls. The
  title can be edited in place (PATCH mirrors it to the mission thread), and
  Delete asks for confirmation through the shared `ConfirmDialog`; deleting
  a live mission surfaces the server's 409 message, and deleting the active
  mission clears the selection and URL. Running Pause/Stop controls keep a
  disabled pending label until the worker settles the command or a poll
  shows the mission left `running`, preventing duplicate queued commands.
  Reopen/Retry stay available only when they can succeed: a failed mission
  whose agent was deleted hides Retry and points to starting a new mission.
  A top-up button appears when the remaining budget is close (within 10%, at
  least 2 cycles) or exhausted — including terminal missions at 0 remaining
  so Reopen/Retry can work — except at the 2,000-cycle lifetime cap, where no
  top-up is possible and the banner points to a new mission instead. The tabs
  are Chat, Plan, Artifacts, and Timeline, exposed as a proper tablist with
  `role="tab"`/`role="tabpanel"` wiring; the chat pane stays mounted while
  another tab is shown, preserving draft and scroll state.
  - **Chat** renders the curated `mission_messages` thread as markdown
    (`ReactMarkdown` + GFM, with `dir="auto"`), with the open blocker card
    above it. Older history loads on demand in 50-message pages while
    preserving scroll position, and new messages only auto-scroll when the
    reader is near the bottom. The card is typed by blocker kind: an input
    form, write-only credential fields, a connection card, the tool card
    showing the resolver's reason, actor, candidates, and a "Check again"
    action, or the approval card (action, arguments, note, Accept/Deny).
    Accept/Deny is disabled while a request is in flight; a budget error
    leaves the card open for a top-up.
  - **Plan** shows the goal, success criteria, constraints, the ranked
    tasks with priorities, dependencies and deadlines, and the dossier's
    decisions and notes.
  - **Artifacts** lists the mission's saved files from
    `GET /api/missions/:id/artifacts`: raster images render as inline
    previews through the authenticated download route, other MIME types show
    a type tile, and every card carries name, MIME, size, producing cycle,
    and a download link. The tab fetches on open, polls every 5 s only while
    the mission is `queued`/`running`/`waiting`, and fetches once more when
    the status changes; terminal missions do not poll. 401/404/503 stop the
    poll and show the reason.
  - **Timeline** shares one initial fetch with the Chat activity panel. If
    loading fails, Retry starts a new request. The tab seeds the newest
    200 journal events, groups them by cycle
    newest-first, pages older history on demand, and expands tool
    calls/results behind a disclosure. Payload keys that look like
    credentials — including inside the JSON strings tool args/results arrive
    as — are redacted recursively, and long values are truncated before
    rendering.
  Banners explain a paused mission by reason, a failed last cycle, and a
  running mission whose lease heartbeat is older than the detail's
  `leaseStaleAfterMs` ("worker unavailable — retrying"). Resume is offered
  whenever the mission has budget headroom (`cyclesUsed < maxCycles`); a
  budget pause without headroom offers the top-up instead (the server refuses
  Resume without headroom), and at the lifetime cap neither is offered — the
  banner explains the cap and suggests a new mission. A queued mission past
  its wake time reads "waiting for a slot" rather than implying a dead
  worker. The request banner links back to Chat while a request is open.
- **Budget top-up.** The dialog takes a number of cycles to add, shows the
  resulting `used / cap`, and submits the absolute cap (replay-safe) to
  `POST /budget`. It enforces the +500-per-request and 2,000-lifetime limits
  client-side as well as server-side, surfaces the route's 400 validation
  messages and 429 retry copy, times out a stalled request after 15 s, and
  the server resumes a budget-paused mission in the same transaction. Budget
  increases use `GREATEST(max_cycles, $new)` so a stale concurrent top-up can
  never lower the cap.
- **Composer.** Sending steers the mission (`POST /steer`); while a cycle
  is running an **Interrupt now** checkbox sends `{interrupt: true}`. On a
  completed mission the send action is Reopen (with the message queued for
  the new cycle). When the mission is blocked, the composer gives way to a
  notice pointing to the request card. During independent work, Chat still
  accepts steering messages. Answer the request through its card. Failed and cancelled missions show Retry/stop copy instead
  of a composer. Enter-to-send follows the same pointer contract as the
  chat composer: coarse pointer inserts a newline, fine pointer sends.
- **Live activity in Chat.** While a cycle runs, the bottom of the Chat
  thread shows a spinner with the worker's current activity (`currentActivity`
  updates per model/tool step: thinking, using a tool, writing a response),
  and a compact list of the latest tool/artifact/blocker journal events using
  the timeline's redacted summaries. Queued and waiting missions show their
  next scheduled cycle (or "starting as soon as a worker is free" when the
  wake is due); blocked missions point back to the card. Resolving an input
  blocker immediately moves the Chat into the queued state while the worker
  picks the mission up.
- **Polling.** One combined request —
  `GET /api/missions/:id?include=messages&messagesAfter=<message seq>` —
  every 2 s (up to 30 s when waiting over 30 s for a future wake) while
  the mission is `queued`, `running`, `waiting`, or
  `blocked` (blockers can resolve externally or from another tab). An
  in-flight tick is skipped rather than stacked, a stalled request is
  aborted after 10 s so it cannot wedge the guard, and a response older than
  the one on screen (by `updatedAt`) is ignored. Messages merge by id and
  the cursor only moves forward; terminal missions stop polling, and a
  404/401/503 stops the timer and shows the reason instead of polling a
  mission that no longer exists. An active mission seeds the newest timeline
  page (descending) on open for the Chat live activity card, then adds
  `include=timeline&after=<event id>` to the same poll so events and messages
  arrive in one round trip; both cursors are forward-only and merged by id.
  A terminal mission still seeds the timeline only when its tab is opened.
  Worker liveness comes from the detail's `leaseHeartbeatAt`: while a
  mission is `running`, a heartbeat older than the server-provided
  `leaseStaleAfterMs` (3× the configured heartbeat, capped at the lease TTL)
  shows the worker-unavailable banner. The sidebar list polls every 15 s and
  on focus while the tab is visible. While the tab is hidden polling pauses;
  becoming visible polls immediately. Opening a mission calls `/seen`
  immediately, when a poll brings in attention-worthy state while it is
  open, and when a hidden tab becomes visible; a stale response never rewinds
  the header.
- **Stop and delete.** Stopping is confirmed through the shared
  `ConfirmDialog`; the mission goes to `cancelled` and cannot be resumed
  (reopen is only for completed missions, retry only for failed ones).
  Deleting is also confirmed through `ConfirmDialog`, calls
  `DELETE /api/missions/:id`, and removes the mission from the sidebar and
  URL when it was active.
- **Deep link.** `/app?mission=<id>` selects the mission after the list
  loads and stays in the URL so a refresh or OAuth/setup round trip returns
  to the same mission; selecting an agent, new chat, or a thread clears it,
  as does deleting the active mission. `?agent=` still strips itself after
  selecting.

## Worker (`scripts/mission-worker.ts`)

`npm run worker` starts the only process that executes mission cycles. The
Next app never calls the agent runner for a mission; the session routes
record intent (status changes, commands, resolved blockers) and the worker
carries it out.

- **Boot.** The script loads env the way Next does (`.env.local` in dev, the
  real environment in production) before importing app modules, then
  validates the worker's own environment: `DATABASE_URL`, a ≥32-byte
  `MISSION_CALLBACK_SECRET`, an absolute http(s)
  `MISSION_CALLBACK_BASE_URL`, and `DB_ENCRYPTION_KEY` whenever auth is
  enabled. It waits (bounded, 60 × 2 s) for migration `0037` to appear and
  never runs migrations itself — the app applies them at boot. A missing
  migration fails with an operator-facing message instead of a crash loop.
- **Loop.** Up to `MISSION_WORKER_CONCURRENCY` cycles run at once. The
  worker claims one due mission at a time through `claimDueMission`
  (lease-safe, per-user cap), runs it with `runMissionWithRunner` (the
  shared `PostgresAgentRunner` injected explicitly; `runMission` takes its
  runner through deps so tests can fake it), and polls again. Recovery runs
  at boot and every `MISSION_RECOVERY_INTERVAL_MS`; a claim or recovery
  error is logged and does not kill the loop.
- **Direct dispatch seeds the agent.** The worker calls `runner.run()`
  directly instead of going through CopilotKit's HTTP run handler, so the
  executor copies the cycle's `messages`, `threadId`, and `state` onto the
  `AbstractAgent` before dispatch. `HttpAgent.runAgent()` serializes the
  agent's own fields (`prepareRunAgentInput` ignores the parameters it is
  handed), and without the copy every cycle would reach the backend on a
  fresh thread with an empty conversation. `lib/missions/run-cycle.test.ts`
  pins the dispatched thread and prompt.
- **Per-cycle revalidation.** Before spending budget the executor re-checks
  that the launcher is still a member of the mission's org (solo: still the
  synthetic user) and that the agent still exists as a builder agent. A stale
  owner pauses `owner_unavailable`; a missing or converted agent pauses
  `agent_config`. An unexpected exception anywhere in preflight (owner/agent
  lookup, gate, quota) is caught by the `runMission` wrapper, which pauses the
  mission with reason `error` and releases its lease instead of leaving the
  claim stranded until TTL recovery.
- **Prompt and context.** The cycle sends one user message: the rendered
  dossier (goal, criteria, constraints, plan, and messages received while
  asleep) plus the wake reason and timing. Server-side dependencies — the
  builder gate's credentials plus `mission_context`
  (`{mission_id, cycle_id, approval_mode, risk_tools}`) and
  `mission_callback_token` — travel as run context, never in the persisted
  input. The dispatcher turns those deps into the `mission_report` and
  `save_artifact` tools; both read the live deps at call time. The callback
  token expires at cycle timeout + 15 minutes.
- **Commands.** `pause` applies at the cycle boundary; `stop` stops the
  in-flight run and cancels the mission, while `interrupt` stops it and
  requeues the mission (`wake_reason='steer'`); `steer` only marks the
  command applied because the route already queued the message. A report
  that already landed (or arrives late) on a user-stopped/interrupted cycle
  is discarded (`mission_cycles.report_discarded`) and excluded from late
  reconciliation, so the user's signal wins: an interrupt always starts the
  queued steer promptly instead of settling back into an old wait. Every
  applied command is stamped. A transition out of the running plane
  (terminal, or `running → paused/blocked`) supersedes remaining pending
  commands in the same transaction, and the worker's transition-causing
  command is marked applied, so a stale stop/pause cannot fire after a later
  resume or reopen. The boundary sweep still honors a command that lands just
  after the final poll.
- **Approval pauses (plan §7.5).** A run that ends with a tool call from the
  risk list unanswered by `TOOL_CALL_RESULT` is a confirmation pause: the
  cycle becomes `waiting_approval` (it does not consume another budget unit),
  the active task waits for approval, and an `approval` blocker carries
  `{action, args?, toolCallId, pauseType: "confirmation"}`. The dispatcher's
  `mission.approval_required` custom event wins when present. The risk list is
  code-owned in `lib/missions/run-cycle.ts` and mirrored in the dispatcher's
  `DEFAULT_RISK_TOOLS` fallback; the worker always sends its list in the
  mission context. See "Tool approvals" above for the resume contract.
- **Settlement.** A report is read from the cycle row, never from model text,
  and processed once — the `report_processed` journal row is the
  idempotency marker, looked up by type/cycle rather than scanning the
  retained event window. Every incoming report must include the complete
  current `plan` and `state` (empty array/object when there is nothing to
  record): the callback route rejects a submission missing either, and the
  prompt/tool schema require step statuses to be updated before reporting so
  the Plan tab and the next cycle's dossier cannot silently drift. Continues/
  wakes update the dossier and schedule the next claim; `blocked` opens the
  one mission card. `done` completes a finite goal or leaves a recurring mission active.
  `failed` counts toward the three-strike
  pause. A missing report gets one corrective retry inside the same cycle. A
  late report found on a settled cycle is reconciled at the next claim
  without spending budget; the reconciler uses the most recent cycle that has
  a report, not merely the highest sequence number. Gate-delivered secret
  values are scrubbed from every report-derived field (chat messages, title,
  plan, dossier, blocker payload, and the stored cycle report) before
  persistence. A blocked transition, blocker row, message, and event commit
  atomically; a pause/stop that wins over a blocked report discards the
  blocker rather than leaving an orphan card. A custom approval event never
  erases an earlier valid one, and resolved-approval lookup queries the
  mission's blocker rows by cycle rather than a recent-list cap.
- **Timeout and interruption.** A run past the cycle timeout is stopped and
  gets a bounded grace window. If it settles, the cycle is `timed_out` and
  counts a failure; if it ignores the stop, the cycle is `interrupted` +
  `uncertain`, consumed messages are re-delivered, and the lease is left to
  expire rather than released under a possibly-writing run. The corrective
  report retry follows the same rule when its timeout is truncated.
- **Shutdown.** SIGINT/SIGTERM stop new claims, abort in-flight runs (which
  mark their cycle interrupted, re-deliver messages, and return the mission
  to `queued` without counting a failure), and wait up to 30 s. A claim that
  lands after shutdown is returned to `queued`, and a run whose signal is
  already aborted never starts. Recovery settles anything a hard exit leaves
  behind.

| Variable | Default | Notes |
| --- | --- | --- |
| `MISSION_WORKER_CONCURRENCY` | `4` | Cycles in flight per process. |
| `MISSION_MAX_CONCURRENT_PER_USER` | `1` | Claim-time cap; raising it lets one user's missions overlap. |
| `MISSION_LEASE_TTL_MS` | `120000` | Must exceed the heartbeat. |
| `MISSION_HEARTBEAT_MS` | `30000` | Lease renewal interval. |
| `MISSION_COMMAND_POLL_MS` | `3000` | Clamped to 1000–10000. |
| `MISSION_WORKER_POLL_MS` | `1000` | Delay when the claim finds nothing. |
| `MISSION_RECOVERY_INTERVAL_MS` | `30000` | Expired-lease sweep cadence. |
| `SAAS_MODE` / `BILLING_ENABLED` | app value | Must match the app: the worker re-runs the run gate, and these decide whether the plan/platform-key quota path is enforced. |

All `MISSION_*` values are integers; junk fails boot. The detail route reads
`MISSION_HEARTBEAT_MS` and `MISSION_LEASE_TTL_MS` (with defaults) to derive
the UI's `leaseStaleAfterMs`; the rest of the worker-only settings stay with
the worker, and the app boots before the worker's callback environment
exists. The app also reads `MISSION_ACTIVE_LIMIT` (default 5), the mission
rate overrides at request time, and the same `SAAS_MODE`/`BILLING_ENABLED`
flags the worker uses.

## Notifications

A running agent can call `notify_mission_owner` for a verified update that
needs attention before the next check-in, such as a stock alert or a completed
milestone. Set expectations in the mission's standing instructions. Requests
for a decision still use the existing blocker or approval card in Chat, with
their own immediate notifications.

An alert appears in Chat as an **Important update**, flags the sidebar on its
next refresh, and records a Timeline entry. Important updates can arrive
during quiet hours while a cycle is already running. For a mission with a custom tool policy,
set **notify_mission_owner** to **Allow** in Plan to enable automatic alerts.
The normal approval and deny decisions apply. The internal alert tool has no
charge against the mission's spending limit.

The agent supplies a stable key for each update. A retry with the same key
reuses the existing Chat message. The limit is three new alerts per mission
per rolling hour. Blockers, approvals, and scheduled check-ins have their
own delivery rules. The unread alert flag survives cycle completion, failure,
and rescheduling until the owner views the mission.

In-app attention is independent of email. `needs_attention` is set on
scheduled check-ins, new requests, `completed`, `failed`, and system pauses (budget, quota,
failures, stalled, agent/owner configuration, worker error), and cleared when
the mission view opens through `POST /api/missions/:id/seen` (immediately,
when a poll brings in attention-worthy state while open, and when a hidden
tab becomes visible). Clearing only flips `needs_attention` and does not bump
`updated_at`, so reviewing a completed mission never reorders the sidebar. A
user pause does not set it. The sidebar sorts needs-attention first and shows
the badge; a mission that is still `blocked` keeps the sidebar's "Needs you"
count and amber row/tile treatment after `needs_attention` is cleared,
because its blocker is still unanswered.

Email is per-mission opt-in (the creation checkbox and the header toggle both
PATCH `emailNotifications`). When enabled, `notifyMissionTransition`
(`lib/missions/notifications.ts`) sends alerts and transition emails. A
user-initiated pause and routine background progress generate no email.
The web app sends alert emails through the configured Resend sender. Each
email contains the mission title and a link to Chat. The alert details
stay in Chat.
Scheduled check-ins use `check_in:<scheduled timestamp>` for deduplication.
If the same run exhausts the budget, the pause or open-request email takes precedence.
Dedupe is a unique
`notification_sent` mission event claimed with `ON CONFLICT DO NOTHING`:
`blocked:<blocker id>` for a card (a mission can block again after a
resolve), `alert:<message id>`, `completed:<cycle id>`, `failed:<cycle id|preflight>` for the
pre-cycle agent-deletion case, and `paused:<reason>:<cycle id|last cycle
start|gate>`. The unique index makes two concurrent workers settling the same
transition race safely. The email is link-only: mission title, the human pause
reason, and an `/app?mission=<id>` link built from
`BETTER_AUTH_URL`/`APP_URL`; it never includes transcripts, tool arguments,
credentials, or artifact contents. Without `RESEND_API_KEY` delivery is a
no-op; a send or marker failure is logged and never changes the cycle
outcome. Delivery is at-most-once: the marker is claimed before the provider
call, so a transient send failure is not retried (a later transition with a
new key will send again).

## Failure recovery

If AgentOS no longer has the Mission's builder agent, the Mission pauses
with a configuration error. Restore the agent before resuming or launch
another Mission with an available agent.

The dispatcher records an attempt before calling a tool that may have
external effects. A tool exception ends the run before the next model request,
including when the run is continuing from an approval. If a
cycle fails or its lease expires after an attempt,
the mission asks for a recovery review in Chat. It lists up to sixteen
tool names from the cycle. Tool arguments and responses stay out of that
record. The built-in Etsy readers do not create recovery receipts. Other
attached tools, including MCP tools, are treated conservatively because TackUI
cannot verify how their services handle repeated requests.

Check the connected service for the outcome and write down what completed,
what remains, and which actions are safe to try again. **Confirm recovery
review** passes those notes, the pending messages and events, and the last
settled checkpoint to a fresh cycle. Spending limits, open requests, and
owner control can keep the mission on hold. A tool confirmation parked
before recovery is retired so a fresh cycle can review its arguments.

A failure before a tracked tool attempt gets a retry with backoff.
Repeated failures and repeated reports without progress open a recovery
review. A corrective attempt for a missing report exposes only the report
tool. A failed cycle re-delivers its inputs and preserves the last settled
plan. The browser badge and opt-in mission email draw attention to new
reviews.

## Human takeover

Choose **Take over** on an active mission. If it is running, wait for
**You’re in control** before modifying the same records. The worker requests
cancellation. If cancellation times out, the worker retains the lease until
recovery, and the mission shows that takeover is pending. An interrupted
tool may already have changed an external record, so verify its outcome.

Chat shows the last saved checkpoint and the activity at the time of the
request. Review the plan, artifacts, and Timeline for more context. Make
your changes in the connected apps and leave notes in Chat or in the handoff
form. Owner control holds future runs while new events can still queue.
Open a mission on another tab or after a restart to see the same control
state.

**Hand back to agent** queues a fresh cycle with your notes and the retained
plan and checkpoint. The agent checks external state and reconciles its
plan before continuing. Queued messages and events from an interrupted
cycle are redelivered. A tool call awaiting confirmation is retired at
handoff, and any action still needed goes through the current tool
permissions. Other open requests and budget limits still apply. The agent's
check-in schedule continues from its existing calendar.

## Event triggers

Open an existing mission and choose **Plan → Event triggers**. Add a trigger
and tell the agent in its goal or standing instructions what to do when the
event arrives. A mission can have up to ten triggers. Keep ongoing work on a
daily or weekly schedule for owner check-ins. A finite mission accepts events
while active and returns HTTP 410 for new deliveries after it ends.

- **Generic webhook.** Save the endpoint URL and the bearer token shown on
  creation. The trigger card includes an example request. Configure the sender to POST JSON with
  `Authorization: Bearer <token>` and an `Idempotency-Key` unique to the
  event. Reuse the same key when retrying. For example, send
  `{"type":"order.created","data":{"orderId":"123"}}`. The body limit is 8 KB.
  Rotate the token in Plan if you lose it or need to replace it.
- **Etsy paid order.** Connect your shop in **Connections**, then add an
  **Etsy paid order** trigger. In the Etsy developer Webhook Portal, register
  the public HTTPS endpoint for `order.paid` and paste its signing secret
  into Plan. TackUI verifies the signature, timestamp, and connected shop.
  The agent receives the shop and receipt IDs. Fetching order details
  requires an attached tool with the appropriate Etsy permissions.
  [Etsy webhook documentation](https://developers.etsy.com/documentation/essentials/webhooks/)

A new delivery returns HTTP 202 and a duplicate returns HTTP 200. A full queue
returns HTTP 429 with `Retry-After`. The worker takes up to eight events per
cycle from a queue of 50 per mission. Events can advance the next work wake
while leaving the owner check-in on its schedule. They wait through quiet
hours, the minimum wake interval, retry backoff, and mission pauses or
blockers. The normal cycle budget, spending limits, and tool permissions
still apply. Pending events that arrive during a run can schedule a follow-up.

The cycle prompt presents event payloads as external data. Timeline records
receipt and event type. A worker failure can redeliver an event under the
same ID. Successful settlement clears its original payload. Processed
delivery IDs are kept for deduplication for at least 14 days and pruned on
subsequent arrivals. Removing a trigger discards its pending deliveries.
The app and worker use migration `0034` for trigger configuration and
queued deliveries.

## Running and dogfooding

The web app and worker are separate processes with the same database.
Upgrade the app, worker and AgentOS together. Restart the worker on the
updated code before using takeover. Update AgentOS alongside the worker for the recovery-enabled run endpoint. Stop older workers before
using hybrid schedules because older workers can overwrite work wakes.
The app applies migration 0033 at boot to store spending limits and
reservations. Deploy the app, worker and AgentOS together and stop older
workers before enabling spending limits or custom permissions. The worker
uses separate AgentOS routes for protected runs. An older dispatcher that
lacks the required route cannot execute those runs.

```bash
# Local: app on :3000 (its boot runs migrations)
npm run dev
# In another terminal, same env (MISSION_CALLBACK_SECRET >= 32 bytes,
# MISSION_CALLBACK_BASE_URL, DB_ENCRYPTION_KEY, STORAGE_* for artifacts):
npm run worker

# Bundled stack: app + worker + Postgres + MinIO/Silo + AgentOS
docker compose up -d

# Build that same stack from the checkout
docker compose -f docker-compose.dev.yml up -d --build
```

`npm run build:worker` produces `dist/mission-worker.cjs`; the production image
also includes its traced runtime dependencies and runs it as the `worker`
service. Compose waits for the app and AgentOS to be
healthy. With an empty `MISSION_CALLBACK_SECRET`, the worker container logs
that Missions are disabled and stays idle. Set the secret in the Compose
`.env` file and run `docker compose up -d` to recreate the services with
Missions enabled. A mission is only launchable on a builder
agent (AgentOS must be running). Smoke checks: `GET /api/health?deep=true`
returns `{ok:true,db:true}`, `GET /api/missions` returns `[]` (not 503), and
the worker logs `schema ready; claiming due missions`.

One-week dogfood checklist:

- Start a recurring mission and set a check-in about 15 minutes ahead.
  Ask the agent to follow up in six minutes and include both observations
  in the check-in. Look for two times on Plan, background summaries in
  Timeline, and one scheduled update in Chat. Check the next calendar slot.
- Launch a text-only mission; verify cycles, summaries, Plan/Timeline, wake,
  pause/resume/steer/stop/reopen, and that its thread is not in Conversations.
- Resolve an input blocker and a missing BYOK credential; verify the answer
  reaches the next cycle and the mission resumes without a manual retry.
- Connect an Etsy shop and run the Etsy drafts template: five drafts, one
  image each, artifact previews, and a done report. Confirm no publish call.
- Trigger a risky write, approve once and deny once; verify the same cycle
  resumes, denial lets the model choose another path, and budget is charged
  once per resume.
- Exhaust the budget and top it up; kill the worker mid-cycle and verify
  lease recovery/interrupted-cycle handling.
- Opt into email; verify a blocked/completed/system-paused message arrives
  and a user pause sends none. Check the header toggle persists.
- Open the mission on a phone: sticky header, one-line composer, blocker
  card, artifact previews, and no document scroll.

Credential and real-provider gaps: Etsy has no sandbox, so connect a real
Seller App and use Developer Mode for manual checks; every automated Etsy
test mocks HTTP and `ETSY_*` URL overrides exist only for tests. Mission
email needs a verified Resend sender; artifacts need a reachable bucket.

## Limitations and deferred work

- Etsy has no sandbox. Every Etsy test mocks HTTP; connecting a real shop and
  creating drafts happens in Etsy Developer Mode. Real publish/delete/
  inventory tools are a phase-2 follow-up.
- The separate full-stack browser journey (`npm run test:e2e:missions`)
  runs the app, worker, and AgentOS with local model and Etsy fixtures.
  Real seller credentials and provider behavior still need the manual
  check above. See [the Mission E2E harness](./e2e.md#full-stack-mission-journey).

Everything else in this document exists (`app/api/missions/`,
`components/missions/`, `app/api/connections/`,
`agent-builder/toolkits/etsy.py`, `lib/missions/`,
`lib/storage/`, `app/api/internal/missions/[id]/report/route.ts`,
`app/api/internal/missions/[id]/artifacts/route.ts`, and
`scripts/mission-worker.ts`).
