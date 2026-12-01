-- 0018_knowledge_bases.sql — knowledge bases become first-class, org-scoped,
-- reusable entities.
--
-- Until now a builder agent's corpus existed only implicitly: its
-- vector-store name (`kb-<component_id>`) was DERIVED on both sides from
-- the agent's AgentOS component id (knowledgeCorpusName in
-- lib/agents/builder.ts; the run-time dispatcher derives the same name),
-- so a corpus was 1:1 with its agent and invisible until the first upload.
-- Reusing a corpus across agents meant re-uploading every document.
--
-- knowledge_bases: the org-scoped registry that makes a corpus a thing you
-- can name, list, and reuse. The vector-store name (storage_key) becomes
-- DATA — created once, referenced by name, shared across agents. New KBs
-- get `kb-<kb_id>`; legacy corpora keep their derived names verbatim (the
-- backfill below), so existing config refs (`"knowledge": {"name": ...}`)
-- keep resolving through the backfilled rows — no config rewrites, no
-- vector restamping, nothing re-embeds. Both sides (tackui + agent-builder)
-- treat the name as opaque from here on.
--
-- Columns:
--   id          12-char lowercase hex, server-generated — the same
--               convention as agent ids (generateAgentId in
--               lib/agents/agent-store.ts). Never client-supplied. The
--               composite PK (id, org_id) mirrors agents (migration 0003):
--               app-side ids are random, so intra-org collisions are
--               effectively impossible, and org scoping stays explicit in
--               the row identity.
--   org_id      owning org. No FK — Better Auth tables are runtime tables
--               created outside this migration set (same convention as
--               agents.org_id / credentials.user_id); deletion cleanup is
--               app-side.
--   name        display name, renamable.
--   storage_key the vector-store corpus name. UNIQUE across orgs, not
--               per-org: the corpus lives on the shared multi-tenant
--               AgentOS, so the namespace is service-wide. The unique
--               index is also what makes this file's backfill re-run safe.
--   created_by  the member who owns the KB — the creator on app-side
--               creates; attribution survives membership changes (same
--               semantics as agents.author_user_id). Nullable: the
--               backfill copies agents.author_user_id, which is nullable
--               on legacy builder rows.
--
-- Deliberately NO shareable_on_publish column — that ships with the later
-- publish batch. An inert toggle today would only invite "what does this
-- do?".
--
-- Backfill: one row per DISTINCT legacy corpus referenced by a
-- knowledge-attached builder agent. The local requirements snapshot
-- carries the knowledge CONTRACT ({provider, model}) but never the corpus
-- name — the name is derived by construction on both sides as
-- `kb-<remote_agent_id>` — so the backfill derives the same value from
-- remote_agent_id wherever the snapshot proves a corpus is referenced.
-- The ->>'provider' check (not a bare ->'knowledge' existence test) keeps
-- malformed values (JSON null, a scalar string) from minting rows.
-- Default name "<Agent name> — Knowledge" (renamable); created_by copies
-- the agent's author. Two agents of one org cannot share a corpus under
-- the by-construction naming, so GROUP BY (org_id, storage_key) is a
-- correctness backstop, not a dedupe of expected duplicates — and
-- min(name)/min(author_user_id) pick deterministic label/owner values if
-- data ever violates that invariant. Across orgs the storage_key index is
-- global on purpose: the corpus namespace is service-wide on the shared
-- AgentOS deployment, so ON CONFLICT DO NOTHING would keep one arbitrary
-- org's row if the same name ever surfaced in two orgs — unreachable
-- under by-construction naming, and two orgs sharing a name would already
-- be sharing one physical corpus.
--
-- Unreferenced legacy corpora (the documented phase-2 upload/delete race
-- window) get NO row: dormant service-side storage with exactly the same
-- reachability as before this migration.
--
-- The id seeds md5 with the row's own (org, storage_key) plus a random
-- salt — 12 lowercase hex chars, the same shape generateAgentId produces.
-- Seeding the data into the hash keeps ids distinct even on engines that
-- evaluate random() once per statement (pg-mem does; real Postgres
-- evaluates it per row).

CREATE TABLE IF NOT EXISTS knowledge_bases (
  id          TEXT        NOT NULL,
  org_id      TEXT        NOT NULL,
  name        TEXT        NOT NULL,
  storage_key TEXT        NOT NULL,
  created_by  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, org_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS knowledge_bases_storage_key_uniq
  ON knowledge_bases (storage_key);

CREATE INDEX IF NOT EXISTS idx_knowledge_bases_org_id
  ON knowledge_bases (org_id);

INSERT INTO knowledge_bases (id, org_id, name, storage_key, created_by)
SELECT
  substring(md5(org_id || ':' || storage_key || ':' || random()::text) from 1 for 12),
  org_id,
  min(name) || ' — Knowledge',
  storage_key,
  min(author_user_id)
FROM (
  SELECT
    a.org_id                   AS org_id,
    a.name                     AS name,
    'kb-' || a.remote_agent_id AS storage_key,
    a.author_user_id           AS author_user_id
  FROM agents a
  WHERE a.origin = 'builder'
    AND a.remote_agent_id IS NOT NULL
    AND a.requirements->'knowledge'->>'provider' IS NOT NULL
) legacy
GROUP BY org_id, storage_key
ON CONFLICT DO NOTHING;
