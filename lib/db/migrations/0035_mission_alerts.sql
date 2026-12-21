-- Keep unread alerts independent of the worker's status and check-in badges.
ALTER TABLE missions ADD COLUMN IF NOT EXISTS has_unread_alert BOOLEAN NOT NULL DEFAULT FALSE;

CREATE UNIQUE INDEX IF NOT EXISTS idx_mission_alert_key
  ON mission_messages (mission_id, (metadata->>'alertKey')) WHERE kind = 'alert';
CREATE INDEX IF NOT EXISTS idx_mission_alert_rate
  ON mission_messages (mission_id, created_at DESC) WHERE kind = 'alert';
