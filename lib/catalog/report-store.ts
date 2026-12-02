/**
 * Catalog listing reports (#415) — the moderation tail's store.
 *
 * A report is the minimal flag against a builder-origin catalog listing:
 * (listing id, reporter, reason preset, optional note, status). No
 * automod, no emails, no queues — the platform-admin list of open rows
 * IS the queue. Lifecycle:
 *
 * - POST /api/catalog/[id]/report → createCatalogReport (status 'open').
 * - GET /api/catalog/reports → listOpenCatalogReports (the queue; the
 *   reporter's DISPLAY NAME is resolved here, in the shared
 *   display-names module's spirit — ids never leave the server).
 * - PATCH /api/catalog/reports/[id] (platform admin) →
 *   resolveCatalogReport('dismissed') — the explicit no-action close.
 * - A successful TAKEDOWN (unpublishBuilderTemplate in template-store)
 *   auto-resolves every open report of the listing to 'taken_down' in
 *   the same transaction — via resolveOpenReportsForListingIn, which
 *   takes the caller's transaction client (the listing flip and the
 *   report resolution are one atomic step). Reports never reopen when
 *   the listing is re-published — a fresh report is the re-flag.
 *
 * Table conventions mirror template-store: zod on every write,
 * pg.Pool-backed via lib/db/pg, server-generated ids, TEXT status
 * columns (the app is the only writer), IN-lists with individual
 * placeholders for display-name resolution.
 */
import { query } from "@/lib/db/pg";
import type { PgQueryable } from "@/lib/db/pg";
import { generateAgentId } from "@/lib/agents/agent-store";
import { resolveUserDisplayNames } from "@/lib/display-names";
import { z } from "zod";

/** The fixed reason presets — a zod enum on the write path, rendered as
 *  labeled radios in the report dialog. 'other' carries the note. */
export const CATALOG_REPORT_REASONS = [
  "spam",
  "inappropriate",
  "misleading",
  "other",
] as const;
export type CatalogReportReason = (typeof CATALOG_REPORT_REASONS)[number];

/** The optional note's hard cap — matches the dialog's maxLength. */
export const REPORT_NOTE_MAX = 500;

/** Report row status: 'open' until closed by an admin (dismissed) or
 *  automatically by a takedown (taken_down). */
export type CatalogReportStatus = "open" | "dismissed" | "taken_down";

/**
 * Body schema for POST /api/catalog/[id]/report. The reason preset is
 * required; the note is optional, trimmed, and capped. An ABSENT note
 * or one that trims to "" stores NULL, never an empty string — the
 * store owns that conversion at the write boundary
 * (createCatalogReport), so the parsed body stays a plain optional
 * string.
 */
export const catalogReportBodySchema = z.object({
  reason: z.enum(CATALOG_REPORT_REASONS),
  note: z.string().trim().max(REPORT_NOTE_MAX).optional(),
});
export type CatalogReportInput = z.infer<typeof catalogReportBodySchema>;

/**
 * Body schema for PATCH /api/catalog/reports/[id] — the dismiss route.
 * 'dismissed' is the ONLY status settable through the API: 'taken_down'
 * is reserved for the takedown auto-resolution (unpublishBuilderTemplate),
 * so the queue's closed-state semantics can't be forged client-side.
 */
export const dismissReportBodySchema = z.object({
  status: z.literal("dismissed"),
});

interface ReportRow {
  id: string;
  template_id: string;
  reporter_user_id: string;
  reason: string;
  note: string | null;
  status: string;
  created_at: Date | string;
  resolved_at: Date | string | null;
  resolved_by: string | null;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

const REPORT_COLUMNS = `id, template_id, reporter_user_id, reason, note,
  status, created_at, resolved_at, resolved_by`;

export interface CatalogReport {
  id: string;
  /** The agent_templates row (the LISTING) this report is about. */
  templateId: string;
  reporterUserId: string;
  reason: CatalogReportReason;
  note: string | null;
  status: CatalogReportStatus;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
}

function rowToReport(row: ReportRow): CatalogReport {
  return {
    id: row.id,
    templateId: row.template_id,
    reporterUserId: row.reporter_user_id,
    reason: row.reason as CatalogReportReason,
    note: row.note,
    status: row.status as CatalogReportStatus,
    createdAt: iso(row.created_at),
    resolvedAt: row.resolved_at ? iso(row.resolved_at) : null,
    resolvedBy: row.resolved_by,
  };
}

/** The report shape that reaches the wire (the filer's own 201 body /
 *  dismiss confirmation) — internal ids of OTHER parties never ride it. */
export interface PublicCatalogReport {
  id: string;
  listingId: string;
  reason: CatalogReportReason;
  note: string | null;
  status: CatalogReportStatus;
  createdAt: string;
}

export function toPublicCatalogReport(report: CatalogReport): PublicCatalogReport {
  return {
    id: report.id,
    listingId: report.templateId,
    reason: report.reason,
    note: report.note,
    status: report.status,
    createdAt: report.createdAt,
  };
}

export interface CreateCatalogReportInput {
  /** The listing reported — resolved and validated by the route (an
   *  active builder-origin listing) before the store is reached. */
  templateId: string;
  /** Server-stamped from the session — never client-supplied. */
  reporterUserId: string;
  input: CatalogReportInput;
}

/** File a report: one row, status 'open'. No dedupe by design — every
 *  POST is a row (the issue's pinned shape); the per-user rate limit
 *  (catalogReport bucket) bounds pumping. */
export async function createCatalogReport(
  params: CreateCatalogReportInput,
): Promise<CatalogReport> {
  // Absent AND trimmed-to-empty notes store NULL — never "". The store
  // owns the conversion at the write boundary (it trims defensively
  // here too, though the route's zod schema trims first).
  const note = params.input.note?.trim() || null;
  const result = await query<ReportRow>(
    `INSERT INTO catalog_reports (id, template_id, reporter_user_id, reason, note)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING ${REPORT_COLUMNS}`,
    [
      generateAgentId(),
      params.templateId,
      params.reporterUserId,
      params.input.reason,
      note,
    ],
  );
  return rowToReport(result.rows[0]!);
}

export async function getCatalogReport(id: string): Promise<CatalogReport | null> {
  const result = await query<ReportRow>(
    `SELECT ${REPORT_COLUMNS} FROM catalog_reports WHERE id = $1`,
    [id],
  );
  return result.rows[0] ? rowToReport(result.rows[0]) : null;
}

/** One row of the open queue (GET /api/catalog/reports): the report plus
 *  the listing's card identity and — because the takedown route is
 *  addressed by the AGENT id — the listing's source agent id. Platform
 *  admins are trusted with the agent id (it is stripped only from the
 *  PUBLIC builder listing shapes); a report whose listing row is gone
 *  (bounded to failure windows — see the migration) renders nulls, never
 *  crashes. reporterName is the reporter's display name, resolved in
 *  batch here so the raw reporter id never leaves the server. */
export interface OpenCatalogReport {
  id: string;
  listingId: string;
  listingName: string | null;
  listingSlug: string | null;
  sourceAgentId: string | null;
  reporterName: string | null;
  reason: CatalogReportReason;
  note: string | null;
  createdAt: string;
}

/** The open queue, oldest first (FIFO — the admin works it top-down). */
export async function listOpenCatalogReports(): Promise<OpenCatalogReport[]> {
  const result = await query<
    ReportRow & {
      listing_name: string | null;
      listing_slug: string | null;
      source_agent_id: string | null;
    }
  >(
    `SELECT r.id, r.template_id, r.reporter_user_id, r.reason, r.note,
            r.status, r.created_at, r.resolved_at, r.resolved_by,
            t.name AS listing_name, t.slug AS listing_slug,
            t.source_agent_id
     FROM catalog_reports r
     LEFT JOIN agent_templates t ON t.id = r.template_id
     WHERE r.status = 'open'
     ORDER BY r.created_at ASC`,
  );
  const names = await resolveUserDisplayNames(
    result.rows.map((r) => r.reporter_user_id),
  );
  return result.rows.map((row) => ({
    id: row.id,
    listingId: row.template_id,
    listingName: row.listing_name,
    listingSlug: row.listing_slug,
    sourceAgentId: row.source_agent_id,
    reporterName: names.get(row.reporter_user_id) ?? null,
    reason: row.reason as CatalogReportReason,
    note: row.note,
    createdAt: iso(row.created_at),
  }));
}

/** Close ONE report as dismissed (the admin's explicit no-action close).
 *  The `WHERE status = 'open'` guard makes the close idempotent-safe
 *  under a concurrent admin: a row already closed (or missing) returns
 *  null and the route maps that to 409, never a double-stamp. */
export async function resolveCatalogReport(
  id: string,
  resolvedBy: string,
): Promise<CatalogReport | null> {
  const result = await query<ReportRow>(
    `UPDATE catalog_reports
     SET status = 'dismissed', resolved_at = now(), resolved_by = $2
     WHERE id = $1 AND status = 'open'
     RETURNING ${REPORT_COLUMNS}`,
    [id, resolvedBy],
  );
  return result.rows[0] ? rowToReport(result.rows[0]) : null;
}

/**
 * The takedown auto-resolution — called by unpublishBuilderTemplate with
 * ITS transaction client so the listing flip and the report resolution
 * commit or roll back as ONE step: a listing that left the catalog never
 * keeps open reports, and a crashed resolution never leaves a report
 * closed about a listing that's still live. Only OPEN reports move
 * (already-dismissed rows keep their own disposition); the takedown
 * actor is stamped as resolvedBy when the caller passes one — every
 * route path does, including both agent-delete auto-unpublish paths
 * (the null parameter is only the store's defensive default). Returns
 * the number of reports resolved.
 */
export async function resolveOpenReportsForListingIn(
  client: PgQueryable,
  templateId: string,
  resolvedBy: string | null,
): Promise<number> {
  const result = await client.query<{ id: string }>(
    `UPDATE catalog_reports
     SET status = 'taken_down', resolved_at = now(), resolved_by = $2
     WHERE template_id = $1 AND status = 'open'
     RETURNING id`,
    [templateId, resolvedBy],
  );
  return result.rows.length;
}
