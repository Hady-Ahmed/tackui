# Missions

A mission is a long-lived, user-launched background thread. Unlike a chat
run, which answers one message and stops, a mission keeps working toward a
goal across many bounded **cycles** until it finishes, fails, or the user
stops it. The web app never holds the mission open: a worker claims the
mission, runs one cycle, records the result, and schedules the next wake.

This doc covers the data foundation (schema, state machine, wake arithmetic,
dossier, store, claim/lease recovery). The worker, HTTP API, and UI land in
later changes; where this doc says "the worker does X", the store primitive
exists and the worker is its caller.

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

## Not implemented yet

The worker process (`scripts/mission-worker.ts`), the internal report
callback, the HTTP routes, blocker resolution, artifact storage, and the UI
follow in subsequent changes. `MISSION_CALLBACK_SECRET` and the mission
worker configuration are not required for the app to boot until those
routes exist.
