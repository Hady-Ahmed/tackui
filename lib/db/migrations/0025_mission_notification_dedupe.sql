-- Mission notification dedupe (PR 10).
--
-- One `notification_sent` marker per (mission, dedupe key). The notification
-- helper claims the key with `ON CONFLICT DO NOTHING`; the unique index is what
-- makes that atomic. Without it, two workers settling the same transition at
-- READ COMMITTED could both see no marker and both send an email.
CREATE UNIQUE INDEX IF NOT EXISTS mission_notification_dedupe
  ON mission_events (mission_id, (payload->>'key'))
  WHERE type = 'notification_sent';
