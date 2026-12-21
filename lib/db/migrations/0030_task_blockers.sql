-- A decision can arrive during a work cycle. Keep the restriction the
-- worker actually started with even after the open card has been resolved.
ALTER TABLE mission_cycles ADD COLUMN IF NOT EXISTS pending_task_id INTEGER;
-- An approval continuation after intervening work gets a fresh sequence
-- number so recovery and report reconciliation still follow execution order.
ALTER TABLE mission_cycles ADD COLUMN IF NOT EXISTS resumed_from TEXT;
