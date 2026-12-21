ALTER TABLE missions ADD COLUMN IF NOT EXISTS takeover_requested_at TIMESTAMPTZ;
ALTER TABLE missions ADD COLUMN IF NOT EXISTS takeover_activity TEXT;
