CREATE TABLE IF NOT EXISTS composio_connections (
  user_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  account_id TEXT NOT NULL UNIQUE,
  PRIMARY KEY (user_id, slug)
);
