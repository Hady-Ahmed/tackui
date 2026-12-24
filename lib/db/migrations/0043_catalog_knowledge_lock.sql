-- A listing sets the policy for future installs. Existing copies keep
-- the policy they installed with.
ALTER TABLE agent_templates ADD COLUMN IF NOT EXISTS knowledge_locked BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS knowledge_locked BOOLEAN NOT NULL DEFAULT FALSE;

-- A locked copy is read-only. After uninstalling, its workspace can
-- delete the whole copy from the knowledge-base manager.
ALTER TABLE knowledge_bases ADD COLUMN IF NOT EXISTS locked_for_agent_id TEXT;
