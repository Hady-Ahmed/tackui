-- A grant applies only to the reviewed knowledge base on one listing.
-- Existing listings start private because base-wide settings did not
-- record which listings their owners intended to share documents through.
ALTER TABLE agent_templates ADD COLUMN IF NOT EXISTS shared_knowledge_base_id TEXT;
