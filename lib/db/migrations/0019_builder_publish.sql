-- 0019_builder_publish.sql — builder-origin catalog listings (publish core).
--
-- Phase 3 of the agent builder: a builder agent can be published to the
-- catalog as a NEW kind of listing. The catalog gains a second publication
-- model alongside the managed-plugin platform templates:
--
--   platform (today, unchanged): installed agents are entitlements/live
--     references — the runtime resolves endpoint/auth from the template on
--     every request, and template edits propagate to every installed org.
--   builder (new): the listing LIVE-TRACKS the author's agent component;
--     installed agents are OWNED COPIES — full builder agents the installer
--     owns and edits, BYOK, isolated, never re-synced. Rationale: builder
--     runs are 100% BYOK (a live reference would execute the author's
--     config with other orgs' credentials), installers must customize
--     (attach their own knowledge base, tweak instructions), isolation
--     needs per-install identity, and the author deleting their agent must
--     not break installs.
--
-- agent_templates gains:
--   origin          'platform' | 'builder'. Existing rows are platform —
--                   the DEFAULT is what makes this migration safe under
--                   old code, which keeps writing rows without the column.
--   source_agent_id the tackui agents row the listing live-tracks (the
--                   publish source). No FK: agents are org runtime tables
--                   created outside this migration set (same convention as
--                   agents.source_template_id); the builder DELETE flow
--                   unpublishes the listing before removing the row, so
--                   orphaned references are bounded to failure windows.
--   author_user_id  the member who published (attribution that survives
--                   membership changes — same semantics as
--                   agents.author_user_id). Drives the author branch of
--                   the unpublish predicate.
--   author_org_id   the org the author published from (the org whose name
--                   is on the listing). Drives the governance branch of
--                   the unpublish predicate (an admin of THIS org can
--                   unpublish) and future takedown work.
--
--   The card-copy columns (name/slug/tagline/description/icon/category)
--   are REUSED for builder listings: there they are author-authored
--   listing metadata, distinct from the agent's own config (the live
--   agent keeps its own name/description). endpoint/auth_mode/jwt_* stay
--   platform concepts: builder rows store endpoint '' and auth_mode
--   'none' (the installed copy is a full builder agent whose runtime
--   config resolves from platform env — the listing's endpoint column
--   carries nothing), and required_plan/quotas stay NULL (builder
--   listings are free in v1 — BYOK means no platform cost; the dormant
--   platform-key quota tier stays dormant).
--
--   agent_templates_source_agent_uniq — ONE listing per source agent.
--   The partial unique index (NULLs distinct, so platform rows are
--   unaffected) is the DB-level backstop for the publish route's
--   find-then-insert race — two concurrent publishes of the same agent
--   produce exactly one listing, the loser surfaces 23505 and re-reads
--   the winner (same pattern as 0015's agents_org_template_uniq). It
--   doubles as the lookup index for by-source-agent access (publish,
--   unpublish, the auto-unpublish on agent delete).
--
-- knowledge_bases gains shareable_on_publish — deliberately deferred from
-- the 0018 KB batch ("an inert toggle invites what does this do?"); it
-- ships now with the publish batch that reads it (the install flow reads
-- the flag AT INSTALL TIME: shareable KBs copy their corpus into the
-- installer's org, non-shareable ones install empty). Owner-controlled,
-- default OFF: existing rows backfill to FALSE, and a KB whose flag was
-- never set shares nothing. No backfill needed — DEFAULT FALSE is the
-- backfill.

ALTER TABLE agent_templates ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'platform';
ALTER TABLE agent_templates ADD COLUMN IF NOT EXISTS source_agent_id TEXT;
ALTER TABLE agent_templates ADD COLUMN IF NOT EXISTS author_user_id TEXT;
ALTER TABLE agent_templates ADD COLUMN IF NOT EXISTS author_org_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS agent_templates_source_agent_uniq
  ON agent_templates (source_agent_id) WHERE source_agent_id IS NOT NULL;

ALTER TABLE knowledge_bases ADD COLUMN IF NOT EXISTS shareable_on_publish BOOLEAN NOT NULL DEFAULT FALSE;
