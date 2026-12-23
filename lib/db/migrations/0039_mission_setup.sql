ALTER TABLE missions DROP CONSTRAINT missions_paused_reason_check;
ALTER TABLE missions ADD CONSTRAINT missions_paused_reason_check CHECK (
  paused_reason IS NULL OR paused_reason IN
    ('user','budget','failures','stalled','quota','mission_config','owner_unavailable','error')
);
ALTER TABLE missions DROP COLUMN agent_id;
ALTER TABLE missions DROP CONSTRAINT missions_approval_mode_check;
ALTER TABLE missions DROP COLUMN approval_mode;
ALTER TABLE missions DROP COLUMN tool_policy;
ALTER TABLE missions DROP COLUMN spending_policy;
ALTER TABLE missions DROP COLUMN spending_used;
ALTER TABLE missions DROP COLUMN spending_request;
ALTER TABLE missions ADD COLUMN model JSONB NOT NULL;
ALTER TABLE missions ADD COLUMN tools JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE missions ADD COLUMN owner_alerts BOOLEAN NOT NULL DEFAULT false;
DROP TABLE mission_spending;
