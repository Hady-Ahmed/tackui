ALTER TABLE missions DROP CONSTRAINT missions_paused_reason_check;
ALTER TABLE missions ADD CONSTRAINT missions_paused_reason_check CHECK (
  paused_reason IS NULL OR paused_reason IN
    ('user','budget','failures','stalled','quota','mission_config','owner_unavailable','error','credential_rejected','free_model_limit')
);
