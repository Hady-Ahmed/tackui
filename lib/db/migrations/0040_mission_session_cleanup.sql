CREATE TABLE mission_session_cleanup (
  mission_id       TEXT        PRIMARY KEY,
  thread_id        TEXT        NOT NULL,
  attempts         INTEGER     NOT NULL DEFAULT 0,
  next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX mission_session_cleanup_due_idx
  ON mission_session_cleanup (next_attempt_at, mission_id);
