-- Record possible external effects before a dispatcher invokes a tool.
ALTER TABLE mission_cycles ADD COLUMN IF NOT EXISTS recovery_tools JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE missions ADD COLUMN IF NOT EXISTS recovery_review JSONB;
ALTER TABLE mission_cycles ADD COLUMN IF NOT EXISTS recovery_resolved_at TIMESTAMPTZ;
