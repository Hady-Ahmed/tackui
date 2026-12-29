ALTER TABLE missions ADD COLUMN free_model_retry_at TIMESTAMPTZ;

-- Earlier deployments paused automatically on this limit. Give those
-- Missions a fresh quota check. Owner pauses and recovery holds stay put.
UPDATE missions
SET status = 'waiting',
    paused_reason = NULL,
    needs_attention = FALSE,
    free_model_retry_at = now(),
    current_activity = 'Waiting for the free model to become available',
    updated_at = now()
WHERE status = 'paused'
  AND paused_reason = 'free_model_limit'
  AND model->>'provider' = 'openrouter-free'
  AND model->>'id' = 'openrouter/free'
  AND takeover_requested_at IS NULL
  AND recovery_review IS NULL;
