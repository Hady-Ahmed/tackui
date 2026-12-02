-- 0020_catalog_reports.sql — the catalog moderation tail (#415).
--
-- Builder-origin listings are user-published, so the catalog needs the
-- minimal flag-and-kill-switch: a report affordance and takedown with
-- three authorities. This table is the report plumbing — deliberately
-- MINIMAL: no automod, no emails, no queues; the platform-admin list of
-- open rows IS the queue.
--
-- catalog_reports:
--   id               server-generated (same 12-char hex generator the
--                    other catalog ids use).
--   template_id      the agent_templates row (the LISTING) reported —
--                    reports target builder-origin listings only (the
--                    report route refuses platform rows per the
--                    no-oracle convention). No FK, same convention as
--                    agents.source_template_id → agent_templates: the
--                    supported flows never delete a builder listing row
--                    (takedown is the reversible is_active flip; the
--                    platform DELETE route refuses builder rows), so a
--                    dangling reference is bounded to failure windows —
--                    and the reports list LEFT JOINs so a dangling row
--                    would render "unknown listing", never crash.
--   reporter_user_id the authenticated member who filed it (server-
--                    stamped from the session, never client-supplied).
--   reason           fixed preset (spam | inappropriate | misleading |
--                    other) — validated by the store's zod enum on the
--                    write path; stored as TEXT like agent_templates
--                    .origin (the app is the only writer).
--   note             optional free-text detail, ≤500 chars (zod-capped),
--                    nullable — an empty note stores NULL.
--   status           'open' (default) | 'dismissed' | 'taken_down' —
--                    the "+ status bookkeeping for dismissals":
--                    'dismissed' is the admin's explicit no-action
--                    close (PATCH /api/catalog/reports/[id]);
--                    'taken_down' is the AUTO-resolution a successful
--                    takedown applies (unpublishBuilderTemplate moves
--                    every open report of the listing in the same
--                    transaction — the listing left the catalog, so the
--                    report's concern is addressed by whatever authority
--                    acted). resolved_at/resolved_by stamp the closure
--                    either way; resolved_by is the acting user when
--                    known (the dismissing admin / the takedown actor —
--                    the agent-delete auto-unpublish paths stamp the
--                    deleting actor too, so NULL is only a defensive
--                    fallback). Reports never
--                    REOPEN when the listing is re-published — a fresh
--                    report is the re-flag mechanism.
--   created_at       filed-at (the queue is oldest-first).
--
-- Indexes: the open queue scan (status filter + FIFO order) and the
-- per-listing auto-resolve UPDATE. The partial index mirrors 0019's
-- style (pg-mem handles partial indexes — the test suite applies this
-- migration in-memory).

CREATE TABLE IF NOT EXISTS catalog_reports (
  id               TEXT PRIMARY KEY,
  template_id      TEXT NOT NULL,
  reporter_user_id TEXT NOT NULL,
  reason           TEXT NOT NULL,
  note             TEXT,
  status           TEXT NOT NULL DEFAULT 'open',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at      TIMESTAMPTZ,
  resolved_by      TEXT
);

CREATE INDEX IF NOT EXISTS catalog_reports_open_queue_idx
  ON catalog_reports (created_at) WHERE status = 'open';

CREATE INDEX IF NOT EXISTS catalog_reports_template_idx
  ON catalog_reports (template_id);
