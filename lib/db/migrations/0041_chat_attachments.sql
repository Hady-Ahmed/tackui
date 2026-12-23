CREATE TABLE chat_attachments (
  id UUID PRIMARY KEY,
  thread_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  message_id UUID NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size > 0),
  storage_key TEXT NOT NULL UNIQUE,
  extracted_text TEXT,
  ready BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ,
  cleanup_retry_at TIMESTAMPTZ
);

CREATE INDEX chat_attachments_by_thread ON chat_attachments(thread_id, user_id, org_id);
CREATE INDEX chat_attachments_expiry ON chat_attachments(expires_at) WHERE expires_at IS NOT NULL;
