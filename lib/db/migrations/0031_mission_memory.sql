-- The journal and dossier retain short windows. Memory stays with the mission
-- until it is deleted and carries the cycle that produced each entry.
CREATE TABLE IF NOT EXISTS mission_memory (
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  cycle_id TEXT NOT NULL REFERENCES mission_cycles(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('decision', 'result', 'lesson')),
  body TEXT NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (mission_id, cycle_id, position)
);
CREATE INDEX IF NOT EXISTS idx_mission_memory_recent
  ON mission_memory (mission_id, recorded_at DESC);
