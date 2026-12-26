CREATE TABLE approved_mcp_servers (
  id text PRIMARY KEY,
  name text NOT NULL,
  url text NOT NULL UNIQUE,
  instructions text NOT NULL DEFAULT ''
);
