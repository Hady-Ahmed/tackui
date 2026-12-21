ALTER TABLE missions ADD COLUMN IF NOT EXISTS spending_policy JSONB;
ALTER TABLE missions ADD COLUMN IF NOT EXISTS spending_used BIGINT NOT NULL DEFAULT 0;
ALTER TABLE missions ADD COLUMN IF NOT EXISTS spending_request JSONB;
ALTER TABLE missions DROP CONSTRAINT IF EXISTS missions_paused_reason_check;
ALTER TABLE missions ADD CONSTRAINT missions_paused_reason_check CHECK (
  paused_reason IS NULL OR paused_reason IN
    ('user','budget','spending','failures','stalled','quota','agent_config','owner_unavailable','error')
);

CREATE TABLE IF NOT EXISTS mission_spending (
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  cycle_id TEXT NOT NULL REFERENCES mission_cycles(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('model', 'tool')),
  name TEXT NOT NULL,
  amount BIGINT NOT NULL CHECK (amount > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (mission_id, id)
);
