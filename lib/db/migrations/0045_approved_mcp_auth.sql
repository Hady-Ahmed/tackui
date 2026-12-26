ALTER TABLE approved_mcp_servers
  ADD COLUMN auth_mode text NOT NULL DEFAULT 'none' CHECK (auth_mode IN ('none', 'bearer')),
  ADD COLUMN is_active boolean NOT NULL DEFAULT true;
