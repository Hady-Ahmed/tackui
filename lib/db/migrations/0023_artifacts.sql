-- Mission artifacts (plan §5.2). Rows are metadata only; the bytes live in
-- the private object bucket under storage_key. The mission FK cascades, but
-- the S3/R2/MinIO objects are removed explicitly after the delete commits.
CREATE TABLE IF NOT EXISTS artifacts (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  mission_id   TEXT REFERENCES missions(id) ON DELETE CASCADE,
  cycle_id     TEXT,
  name         TEXT NOT NULL,
  mime         TEXT NOT NULL,
  size         BIGINT NOT NULL,
  storage_key  TEXT NOT NULL UNIQUE,
  sha256       TEXT,
  metadata     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_artifacts_mission
  ON artifacts (mission_id, created_at);
