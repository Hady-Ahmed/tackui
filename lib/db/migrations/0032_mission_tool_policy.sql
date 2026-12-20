-- NULL preserves the launch-time approval mode for existing missions.
ALTER TABLE missions ADD COLUMN IF NOT EXISTS tool_policy JSONB;
