-- NULL keeps existing goal-driven missions on the agent's wake policy.
ALTER TABLE missions ADD COLUMN IF NOT EXISTS schedule JSONB;
