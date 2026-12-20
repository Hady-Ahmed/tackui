-- next_wake_at remains the indexed dispatch time. Keep both intentions so
-- a steer or check-in cannot erase a later follow-up requested by the agent.
ALTER TABLE missions ADD COLUMN IF NOT EXISTS next_check_in_at TIMESTAMPTZ;
ALTER TABLE missions ADD COLUMN IF NOT EXISTS work_wake_at TIMESTAMPTZ;
ALTER TABLE missions ADD COLUMN IF NOT EXISTS last_check_in_at TIMESTAMPTZ;

-- Under 0028, waiting recurring missions only slept for the calendar.
-- Active rows derive their first slot from the last report at read time.
UPDATE missions SET next_check_in_at = next_wake_at
WHERE schedule IS NOT NULL AND status = 'waiting' AND next_check_in_at IS NULL;
