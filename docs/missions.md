# Missions

A mission is a long-lived, user-launched background thread. Unlike a chat
run, which answers one message and stops, a mission keeps working toward a
goal across many bounded **cycles** until it finishes, fails, or the user
stops it. The web app never holds the mission open: a worker claims the
mission, runs one cycle, records the result, and schedules the next wake.

This doc covers the data foundation (schema, state machine, wake arithmetic,
dossier, store, claim/lease recovery), the worker that executes cycles, and
the session HTTP API that launches and controls missions. The missions UI,
blocker/approval routes, and artifact storage land in later changes; where
this doc says "the worker does X", the primitive exists in `lib/missions/`
and `scripts/mission-worker.ts` is its caller.

## Statuses and transitions

| Status | Meaning |
| --- | --- |
| `queued` | Due (or will be due) and waiting for a worker. |
| `running` | A worker holds the lease and a cycle is in flight. |
| `waiting` | The agent asked to be woken later (`wait` report). |
| `blocked` | One open blocker needs the user (input, secret, connection, tool, approval). |
| `paused` | Stopped by the user, budget, repeated failures, quota, or an owner/agent configuration problem. |
| `completed` | The agent reported `done`; only a reopen (`completed → queued`) revives it. |
| `failed` | The agent reported `failed` or the mission exhausted its failure budget; retry is `failed → queued`. |
| `cancelled` | Terminal. A cancelled mission cannot be reopened. |

Only `queued` and `waiting` are claimable. A blocked or paused mission is
never claimed: resolving a blocker or resuming writes `queued` first, so the
worker's claim remains the only transition into `running`. A generic status
transition refuses `running` outright (`MISSION_CLAIM_REQUIRED`) — it has no
lease and would be invisible to both the concurrency count and recovery. The
full table lives in `lib/missions/state-machine.ts`; every status transition
carries its expected current status, so a transition that lost a race returns
"no row" rather than corrupting state.

## Schema (`0022_missions.sql`)

- **`missions`** — the mission row: goal, success criteria, constraints,
  status, budget (`max_cycles` / `cycles_used`), schedule (`next_wake_at`,
  `wake_reason`, quiet hours, minimum wake interval, cycle timeout), the
  dossier/plan JSONB, and the lease. `user_*` is a snapshot of the launcher
  so the worker can build a request identity with no browser session; the
  worker re-validates it against the member table on every cycle. A lease
  owner always has an expiry.
- **`mission_cycles`** — one row per cycle attempt (`seq`, `run_id`, status,
  wake reason, the authoritative report JSONB, platform-key spend,
  `uncertain`). The worker reads the report here, never from model text.
- **`mission_events`** — the UI's append-only timeline. The store keeps the
  newest 2,000 rows per mission and truncates payloads at 8 KB.
- **`mission_messages`** — the curated chat stream (goal, steers, cycle
  summaries, blocker/approval cards). The full transcript stays in the
  thread tables. `consumed_at` marks a queued user message as included in a
  cycle prompt; consumption is an atomic claim, so a steer is delivered to
  exactly one prompt.
- **`mission_blockers`** — at most one open blocker per mission, enforced by
  a partial unique index. Opening a second blocked request updates the open
  row rather than stacking cards.
- **`mission_commands`** — the durable control plane for a running mission
  (pause, stop, interrupt, steer, approve, resolve, budget, retry, reopen).
  The web process cannot abort a run living in the worker, so it records the
  intent; the worker applies it and stamps the row. Applying a command and
  stamping it happen in one transaction, so a replay is a no-op.

A mission also owns a normal thread (`thread_metadata` + transcript tables)
so its conversation is inspectable, but normal runs are rejected on that
thread and the sidebar hides it from the regular thread list (later PRs).

## Wake arithmetic (`lib/missions/wake.ts`)

- Creation is a user action and starts immediately; quiet hours and the
  minimum interval do not delay the first cycle.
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

## Dossier (`lib/missions/dossier.ts`)

The dossier is the mission's durable memory and is rendered into every cycle
prompt: goal, success criteria, constraints, plan, decisions, artifacts,
the open blocker, last report, recent messages, and agent state. It exists
because a model session can be pruned; the dossier is what makes a mission
resumable across cycles and worker restarts.

The agent may merge its own `state` (8 KB per report, 32 KB merged) but can
never overwrite the user-authored goal/criteria/constraints or the
worker-owned plan/artifacts. Secret-shaped state keys are redacted at merge
time and again at render time, and the worker passes the run's known secret
values through an exact-value scrub before the prompt is sent. The rendered
prompt is capped at ~4k tokens.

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
  pause threshold. If a report did land before the crash — even on a cycle that
  already settled — the cycle is left as-is and its messages are not replayed;
  the next cycle reads the authoritative report with `getLatestReportedCycle`
  and reconciles it. Repeated interruptions eventually pause the mission.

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
| GET | `/api/missions/:id` | detail + latest cycle/report; `include=timeline,messages&after=&messagesAfter=&messagesLimit=` | `missionRead` |
| PATCH | `/api/missions/:id` | title (mirrored to the thread) / `emailNotifications` | `missionMutate` |
| DELETE | `/api/missions/:id` | delete mission + thread rows + tombstone; 409 `MISSION_LIVE` while leased | `missionMutate` |
| POST | `/api/missions/:id/seen` | clear `needs_attention` | `missionMutate` |
| GET | `/api/missions/:id/messages` | curated chat history (`before`, `limit`) | `missionRead` |
| GET | `/api/missions/:id/timeline` | journal events (`after`) | `missionRead` |
| POST | `/api/missions/:id/steer` | `{message, interrupt?}` | `missionMutate` |
| POST | `/api/missions/:id/pause` | pause now, or queue the command while running | `missionMutate` |
| POST | `/api/missions/:id/resume` | resume a paused mission (budget pauses need headroom) | `missionMutate` |
| POST | `/api/missions/:id/stop` | cancel; a running mission gets a stop command | `missionMutate` |
| POST | `/api/missions/:id/reopen` | `{message?}`; completed → queued | `missionMutate` |
| POST | `/api/missions/:id/retry` | failed → queued | `missionMutate` |
| POST | `/api/missions/:id/budget` | absolute `{maxCycles}`; +500/request, lifetime 2000 | `missionMutate` |

`after` is the timeline event-id cursor; `messagesAfter` is the message
`seq` cursor and the response's `messagesCursor` is the next value to send.
Both are monotonic per mission, so one combined poll can fetch only what the
UI has not seen without re-reading the newest page.

Two planes keep control deadlock-free (plan §6.3). A mission with no worker
lease is transitioned synchronously by the route — pause/stop cancel an open
blocker, steer/reopen queue the message in the same transaction, and
reopen/retry re-check the active cap under the same per-user advisory lock a
worker claim uses. A `running` mission is controlled through
`mission_commands`: pause/stop/interrupt/steer are applied by the worker on
its command poll or at the cycle boundary, and a lost worker never consumes a
command it cannot apply.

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
worker calls `runner.run()` directly, so these HTTP guards do not affect it.
Mission deletion uses SQL for the thread tables (the runner's owner check is
a process-local cache), inserts the `deleted_threads` tombstone, and removes
the mission row in one transaction.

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
  enabled. It waits (bounded, 60 × 2 s) for migration `0022` to appear and
  never runs migrations itself — the app applies them at boot. A missing
  migration fails with an operator-facing message instead of a crash loop.
- **Loop.** Up to `MISSION_WORKER_CONCURRENCY` cycles run at once. The
  worker claims one due mission at a time through `claimDueMission`
  (lease-safe, per-user cap), runs it with `runMission`, and polls again.
  Recovery runs at boot and every `MISSION_RECOVERY_INTERVAL_MS`; a claim or
  recovery error is logged and does not kill the loop.
- **Per-cycle revalidation.** Before spending budget the executor re-checks
  that the launcher is still a member of the mission's org (solo: still the
  synthetic user) and that the agent still exists as a builder agent. A stale
  owner pauses `owner_unavailable`; a missing or converted agent pauses
  `agent_config`.
- **Prompt and context.** The cycle sends one user message: the rendered
  dossier (goal, criteria, constraints, plan, and messages received while
  asleep) plus the wake reason and timing. Server-side dependencies — the
  builder gate's credentials plus `mission_context`
  (`{mission_id, cycle_id, approval_mode, risk_tools}`) and
  `mission_callback_token` — travel as run context, never in the persisted
  input. The callback token expires at cycle timeout + 15 minutes.
- **Commands.** `pause` applies at the cycle boundary; `stop` stops the
  in-flight run and cancels the mission, while `interrupt` stops it and
  requeues the mission (`wake_reason='steer'`); `steer` only marks the
  command applied because the route already queued the message. Every
  applied command is stamped.
- **Approval pauses (plan §7.5).** A run that ends with a tool call from the
  risk list unanswered by `TOOL_CALL_RESULT` is a confirmation pause: the
  cycle becomes `waiting_approval` (it does not consume another budget unit),
  the mission becomes `blocked`, and an `approval` blocker carries
  `{action, args?, toolCallId, pauseType: "confirmation"}`. The dispatcher's
  `mission.approval_required` custom event wins when present. The detector
  ships with an empty risk list; the first write integration populates it.
- **Settlement.** A report is read from the cycle row, never from model text,
  and processed once — the `report_processed` journal row is the
  idempotency marker. Continues/wakes update the dossier and schedule the
  next claim; `blocked` opens the one mission card; `done` completes;
  `failed` counts toward the three-strike pause. A missing report gets one
  corrective retry inside the same cycle. A late report found on a settled
  cycle is reconciled at the next claim without spending budget; the
  reconciler uses the most recent cycle that has a report, not merely the
  highest sequence number.
- **Timeout and interruption.** A run past the cycle timeout is stopped and
  gets a bounded grace window. If it settles, the cycle is `timed_out` and
  counts a failure; if it ignores the stop, the cycle is `interrupted` +
  `uncertain`, consumed messages are re-delivered, and the lease is left to
  expire rather than released under a possibly-writing run.
- **Shutdown.** SIGINT/SIGTERM stop new claims, abort in-flight runs (which
  mark their cycle interrupted, re-deliver messages, and return the mission
  to `queued` without counting a failure), and wait up to 30 s. A claim that
  lands after shutdown is returned to `queued`. Recovery settles anything a
  hard exit leaves behind.

| Variable | Default | Notes |
| --- | --- | --- |
| `MISSION_WORKER_CONCURRENCY` | `4` | Cycles in flight per process. |
| `MISSION_MAX_CONCURRENT_PER_USER` | `1` | Claim-time cap; raising it lets one user's missions overlap. |
| `MISSION_LEASE_TTL_MS` | `120000` | Must exceed the heartbeat. |
| `MISSION_HEARTBEAT_MS` | `30000` | Lease renewal interval. |
| `MISSION_COMMAND_POLL_MS` | `3000` | Clamped to 1000–10000. |
| `MISSION_WORKER_POLL_MS` | `1000` | Delay when the claim finds nothing. |
| `MISSION_RECOVERY_INTERVAL_MS` | `30000` | Expired-lease sweep cadence. |

All values are integers; junk fails boot. The web app does not read these
variables, and it boots before the worker's callback environment exists.
The web app does read `MISSION_ACTIVE_LIMIT` (default 5) and the mission rate
overrides at request time.

## Not implemented yet

Blocker/approval/secret routes, artifact storage, Etsy connections, email
notifications, and the missions UI follow in subsequent changes. The session
API above, the internal report callback, and the worker process already exist
(`app/api/missions/`, `app/api/internal/missions/[id]/report/route.ts`, and
`scripts/mission-worker.ts`).
