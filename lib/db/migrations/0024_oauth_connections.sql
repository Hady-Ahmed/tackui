-- 0024_oauth_connections (missions plan §5.3) — per-user third-party OAuth
-- connections. Etsy Seller Apps are personal: one row per (user, provider).
-- The lookup key is (user_id, provider); org_id records where the connection
-- was created for audit/display, not an access boundary.
CREATE TABLE IF NOT EXISTS oauth_connections (
  id                      TEXT PRIMARY KEY,
  user_id                 TEXT NOT NULL,
  org_id                  TEXT NOT NULL,
  provider                TEXT NOT NULL,          -- 'etsy'
  app_source              TEXT NOT NULL DEFAULT 'byo'
    CHECK (app_source IN ('byo','platform')),
  app_name                TEXT,                    -- non-secret label
  keystring_encrypted     TEXT,
  app_secret_encrypted    TEXT,
  refresh_token_encrypted TEXT,
  access_token_encrypted  TEXT,
  access_expires_at       TIMESTAMPTZ,
  scopes                  TEXT[] NOT NULL DEFAULT '{}',
  shop_id                 TEXT,
  shop_name               TEXT,
  status                  TEXT NOT NULL DEFAULT 'disconnected'
    CHECK (status IN ('disconnected','connected','needs_reauth','error')),
  last_error              TEXT,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, provider)
);

-- Short-lived PKCE/CSRF row, not a cookie, so a callback that lands on any
-- web process can complete the flow. The verifier is encrypted like every
-- other secret; the state itself is stored only as a hash.
CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash              TEXT PRIMARY KEY,
  user_id                 TEXT NOT NULL,
  provider                TEXT NOT NULL,
  code_verifier_encrypted TEXT NOT NULL,
  return_to               TEXT,
  expires_at              TIMESTAMPTZ NOT NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_oauth_states_expiry ON oauth_states (expires_at);
