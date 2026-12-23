-- 0022_missions.sql — the missions subsystem (supervisor + worker).
--
-- A mission is a long-lived, user-launched background thread: a dossier
-- (goal/decisions/plan/artifacts), a bounded cycle per wake, a lease that
-- keeps exactly one worker on it, and a durable command/event journal the
-- web UI polls. It is NOT one infinite model run; the worker claims a due
-- mission, runs one bounded cycle, and reschedules it.
--
-- Why these tables, in one migration:
--
--   missions          the mission row itself. user_* is a SNAPSHOT of the
--                     launcher so the worker can build a RequestUser with no
--                     browser session; it is re-validated against the member
--                     table on every cycle (a snapshot is not a grant).
--                     lease_owner/lease_expires_at move together: a lease
--                     owner without an expiry would be unclaimable and
--                     unrecoverable.
--   mission_cycles    one row per bounded run attempt, with the authoritative
--                     report JSONB. The worker reads the report here, not
--                     from model text.
--   mission_events    the UI/journal trail, append-only and pruned by the app
--                     (newest 2,000 per mission; payloads truncated at 8 KB).
--   mission_messages  the CURATED chat stream (cycle summaries, user steers,
--                     system cards). The full transcript still lives in
--                     agent_runs/thread_messages. consumed_at is the
--                     exactly-once marker for queued user messages.
--   mission_blockers  at most ONE open blocker per mission, enforced by a
--                     partial unique index: a single card at a time keeps the
--                     mission state unambiguous.
--   mission_commands  durable control plane for a RUNNING mission. The web
--                     process cannot call runner.stop() on the worker's run,
--                     so stop/interrupt/steer/pause are rows the worker applies
--                     in its own process.
--
-- Status values are deliberately terminal-or-explicit: a blocked/paused/
-- completed mission is never claimed. Wake times are NOT NULL because the
-- claim query compares next_wake_at to now(); a NULL wake would make a queued
-- mission unclaimable forever.
--
-- pg-mem note: the app's migration test runs this file against pg-mem, which
-- accepts the DDL (including the partial unique index) but does not implement
-- FOR UPDATE SKIP LOCKED — the claim/recovery tests therefore use the real
-- Postgres harness (lib/db/test-postgres.ts).

CREATE TABLE IF NOT EXISTS missions (
  id                    TEXT PRIMARY KEY,
  org_id                TEXT NOT NULL,
  user_id               TEXT NOT NULL,
  -- Snapshot of the launcher for the worker's ALS; no session in a worker.
  user_name             TEXT NOT NULL,
  user_email            TEXT,
  user_role             TEXT NOT NULL DEFAULT 'user',
  agent_id              TEXT NOT NULL,
  thread_id             TEXT NOT NULL UNIQUE,
  title                 TEXT NOT NULL,
  goal                  TEXT NOT NULL,
  success_criteria      TEXT,
  constraints           TEXT,
  status                TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','running','waiting','blocked','paused',
                      'completed','failed','cancelled')),
  paused_reason         TEXT
    CHECK (paused_reason IS NULL OR paused_reason IN
      ('user','budget','failures','stalled','quota','agent_config',
       'owner_unavailable','error')),
  approval_mode         TEXT NOT NULL DEFAULT 'ask_before_risky'
    CONSTRAINT missions_approval_mode_check CHECK (approval_mode IN ('auto','ask_before_risky')),
  max_cycles            INTEGER NOT NULL DEFAULT 100,
  cycles_used           INTEGER NOT NULL DEFAULT 0,
  consecutive_failures  INTEGER NOT NULL DEFAULT 0,
  stall_count           INTEGER NOT NULL DEFAULT 0,
  -- NOT NULL: the claim query compares it to now(); a null wake would make a
  -- queued mission unclaimable forever. Create always sets it.
  next_wake_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Why the mission is due next. The transition that queues it sets this;
  -- the worker copies it onto the new cycle and resets it to 'wake'.
  wake_reason           TEXT NOT NULL DEFAULT 'create'
    CHECK (wake_reason IN ('create','wake','steer','blocker_resolved',
                           'approval_resolved','reopen','retry')),
  quiet_hours           JSONB,         -- {start:"22:00", end:"08:00", tz:"Europe/London"} | null
  min_wake_minutes      INTEGER NOT NULL DEFAULT 5
    CHECK (min_wake_minutes BETWEEN 1 AND 1440),
  -- One cycle is one bounded model run. 120 is the hard ceiling.
  cycle_timeout_minutes INTEGER NOT NULL DEFAULT 60
    CHECK (cycle_timeout_minutes BETWEEN 15 AND 120),
  email_notifications   BOOLEAN NOT NULL DEFAULT FALSE,
  needs_attention       BOOLEAN NOT NULL DEFAULT FALSE,
  current_activity      TEXT,
  current_activity_at   TIMESTAMPTZ,
  last_activity_at      TIMESTAMPTZ,
  -- Set when a cycle starts; the minimum-wake clamp measures from the start,
  -- not the report time (a long cycle has already satisfied the interval; a
  -- crash-loop is still clamped to 5 min).
  last_cycle_start      TIMESTAMPTZ,
  last_report_at        TIMESTAMPTZ,
  last_notified_status  TEXT,
  last_notified_at      TIMESTAMPTZ,
  dossier               JSONB NOT NULL DEFAULT '{}'::jsonb,
  plan                  JSONB NOT NULL DEFAULT '[]'::jsonb,
  lease_owner           TEXT,
  lease_expires_at      TIMESTAMPTZ,
  lease_heartbeat_at    TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- A lease owner without an expiry is unclaimable and unrecoverable; both
  -- columns move together.
  CHECK (lease_owner IS NULL OR lease_expires_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_missions_user_status
  ON missions (user_id, status);
CREATE INDEX IF NOT EXISTS idx_missions_due
  ON missions (status, next_wake_at)
  WHERE status IN ('queued','waiting');
CREATE INDEX IF NOT EXISTS idx_missions_lease
  ON missions (lease_expires_at)
  WHERE lease_owner IS NOT NULL;

CREATE TABLE IF NOT EXISTS mission_cycles (
  id          TEXT PRIMARY KEY,
  mission_id  TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  run_id      TEXT,
  status      TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running','completed','failed','timed_out',
                      'interrupted','waiting_approval')),
  wake_reason TEXT NOT NULL
    CHECK (wake_reason IN ('create','wake','steer','blocker_resolved',
                           'approval_resolved','reopen','retry')),
  -- Persisted for quota accounting/reporting: which cycles spent the platform
  -- key. An approval resume re-runs the gate and is charged for its own run;
  -- do not infer BYOK vs platform from the old cycle.
  platform_key_run BOOLEAN NOT NULL DEFAULT FALSE,
  report      JSONB,
  error       TEXT,
  uncertain   BOOLEAN NOT NULL DEFAULT FALSE,
  started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at    TIMESTAMPTZ,
  UNIQUE (mission_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_mission_cycles_mission
  ON mission_cycles (mission_id, seq DESC);

CREATE TABLE IF NOT EXISTS mission_events (
  id          BIGSERIAL PRIMARY KEY,
  mission_id  TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  cycle_id    TEXT,
  type        TEXT NOT NULL,
  payload     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_mission_events_mission
  ON mission_events (mission_id, id);

CREATE TABLE IF NOT EXISTS mission_messages (
  id          TEXT PRIMARY KEY,
  -- Monotonic per-table order. created_at is the transaction start, so two
  -- messages inserted in one transaction tie; steering order must not be
  -- left to a random UUID tiebreak.
  seq         BIGSERIAL NOT NULL UNIQUE,
  mission_id  TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  cycle_id    TEXT,
  role        TEXT NOT NULL CHECK (role IN ('user','assistant','system')),
  kind        TEXT NOT NULL DEFAULT 'message',
              -- message/user_goal/steer/summary/result/blocker/approval/system
  content     TEXT NOT NULL,
  metadata    JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Steer/queued messages stay pending until a cycle prompt includes them.
  -- Consumption is claimed transactionally at prompt-build time (exactly
  -- once), then stamped here; never re-injected on a later cycle.
  consumed_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_mission_messages_mission
  ON mission_messages (mission_id, seq);
CREATE INDEX IF NOT EXISTS idx_mission_messages_pending
  ON mission_messages (mission_id, seq)
  WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS mission_blockers (
  id          TEXT PRIMARY KEY,
  mission_id  TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  cycle_id    TEXT,
  -- DB/wire values are the short forms. Prose/UI labels use the human
  -- aliases: input→needs_input, secret→needs_secret,
  -- connection→needs_connection, tool→needs_tool. approval has no alias.
  kind        TEXT NOT NULL CHECK (kind IN ('input','secret','connection','tool','approval')),
  status      TEXT NOT NULL DEFAULT 'open'
              CHECK (status IN ('open','resolved','cancelled')),
  title       TEXT NOT NULL,
  detail      TEXT NOT NULL,
  payload     JSONB NOT NULL DEFAULT '{}'::jsonb,
  resolution  JSONB,
  resolved_by TEXT,
  resolved_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- At most one open blocker per mission. A single card at a time keeps the
-- mission state unambiguous and the UI simple.
CREATE UNIQUE INDEX IF NOT EXISTS mission_one_open_blocker
  ON mission_blockers (mission_id) WHERE status = 'open';

CREATE TABLE IF NOT EXISTS mission_commands (
  id          BIGSERIAL PRIMARY KEY,
  mission_id  TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  type        TEXT NOT NULL
    CHECK (type IN ('pause','resume','stop','interrupt','steer',
                    'approve','resolve','budget','retry','reopen')),
  payload     JSONB NOT NULL DEFAULT '{}'::jsonb,
  status      TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','applied','superseded')),
  error       TEXT,              -- last apply failure; transient retries, invalid supersedes
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  applied_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_mission_commands_pending
  ON mission_commands (mission_id, status, id);
