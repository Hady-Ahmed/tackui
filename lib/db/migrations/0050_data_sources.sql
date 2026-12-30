CREATE TABLE data_sources (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  name TEXT NOT NULL,
  settings JSONB NOT NULL,
  secret TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  UNIQUE (org_id, name)
);

ALTER TABLE agents ADD COLUMN data_source_ids TEXT[] NOT NULL DEFAULT '{}';
