ALTER TABLE missions DROP CONSTRAINT IF EXISTS missions_wake_reason_check;
ALTER TABLE missions ADD CONSTRAINT missions_wake_reason_check CHECK (
  wake_reason IN ('create','wake','steer','blocker_resolved','approval_resolved','reopen','retry','event')
);
ALTER TABLE mission_cycles DROP CONSTRAINT IF EXISTS mission_cycles_wake_reason_check;
ALTER TABLE mission_cycles ADD CONSTRAINT mission_cycles_wake_reason_check CHECK (
  wake_reason IN ('create','wake','steer','blocker_resolved','approval_resolved','reopen','retry','event')
);

CREATE TABLE IF NOT EXISTS mission_triggers (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('webhook', 'etsy_order_paid')),
  label TEXT NOT NULL,
  secret TEXT,
  etsy_shop_id TEXT,
  last_received_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_mission_triggers_mission ON mission_triggers (mission_id);

CREATE TABLE IF NOT EXISTS mission_trigger_deliveries (
  id BIGSERIAL PRIMARY KEY,
  trigger_id TEXT NOT NULL REFERENCES mission_triggers(id) ON DELETE CASCADE,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  delivery_key TEXT NOT NULL,
  source TEXT NOT NULL,
  label TEXT NOT NULL,
  event_type TEXT NOT NULL,
  data JSONB NOT NULL,
  received_at TIMESTAMPTZ NOT NULL,
  cycle_id TEXT REFERENCES mission_cycles(id) ON DELETE SET NULL,
  processed_at TIMESTAMPTZ,
  UNIQUE (trigger_id, delivery_key)
);
CREATE INDEX IF NOT EXISTS idx_mission_trigger_pending ON mission_trigger_deliveries (mission_id, id)
  WHERE cycle_id IS NULL AND processed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_mission_trigger_processed ON mission_trigger_deliveries (mission_id, processed_at);
CREATE INDEX IF NOT EXISTS idx_mission_trigger_cycle ON mission_trigger_deliveries (cycle_id);
