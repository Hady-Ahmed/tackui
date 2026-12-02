import { describe, it, expect, beforeEach, beforeAll, vi } from "vitest";

// AGENTOS env must be set before lib/config/agentos (imported by
// template-store, whose publishBuilderTemplate seeds the listings these
// reports are about) is evaluated.
vi.hoisted(() => {
  process.env.AGENTOS_BASE_URL = "http://agentos.test";
  process.env.AGENTOS_JWT_SECRET = "b".repeat(64);
});

import {
  CATALOG_REPORT_REASONS,
  REPORT_NOTE_MAX,
  catalogReportBodySchema,
  dismissReportBodySchema,
  createCatalogReport,
  getCatalogReport,
  listOpenCatalogReports,
  resolveCatalogReport,
  resolveOpenReportsForListingIn,
} from "./report-store";
import { publishBuilderTemplate } from "./template-store";
import { runMigrations } from "@/lib/db/migrate";
import { query, withTransaction } from "@/lib/db/pg";

const LISTING_ORG = "listing-org";

async function cleanup() {
  await query(`DELETE FROM catalog_reports`);
  await query(`DELETE FROM agent_templates WHERE origin = 'builder'`);
  await query(`DELETE FROM "user" WHERE id LIKE 'report-test-%'`);
}

beforeAll(async () => {
  // The reporter display names resolve against the Better Auth "user"
  // runtime table (outside the migration set — same ensure-pattern as
  // the catalog route tests; pg-mem's AST audit rejects CREATE TABLE IF
  // NOT EXISTS). "user" is a reserved word — double-quoted.
  const userExists = await query<{ exists: number }>(
    `SELECT count(*)::int AS exists FROM information_schema.tables WHERE table_name = 'user'`,
  );
  if ((userExists.rows[0]?.exists ?? 0) === 0) {
    await query(`CREATE TABLE "user" (id TEXT PRIMARY KEY, name TEXT)`);
  }
});

beforeEach(async () => {
  await runMigrations();
  await cleanup();
});

/** Seed one builder-origin listing (the real publish path) and return
 *  its id. */
async function seedListing(sourceAgentId: string): Promise<string> {
  const { listing } = await publishBuilderTemplate({
    sourceAgentId,
    authorUserId: "report-test-author",
    authorOrgId: LISTING_ORG,
    card: { name: "Weather Pro", tagline: "Live forecasts", description: "Forecasts by city" },
  });
  return listing.id;
}

function fileReport(templateId: string, reporterUserId: string, note?: string) {
  return createCatalogReport({
    templateId,
    reporterUserId,
    input: { reason: "spam", ...(note ? { note } : {}) },
  });
}

describe("catalogReportBodySchema", () => {
  it("accepts a valid body (reason preset, optional note)", () => {
    expect(catalogReportBodySchema.parse({ reason: "spam" })).toEqual({ reason: "spam" });
    expect(catalogReportBodySchema.parse({ reason: "other", note: "test listing" })).toEqual({
      reason: "other",
      note: "test listing",
    });
  });

  it("rejects a reason outside the preset enum", () => {
    const bad = catalogReportBodySchema.safeParse({ reason: "vibes" });
    expect(bad.success).toBe(false);
    expect(CATALOG_REPORT_REASONS).toEqual([
      "spam",
      "inappropriate",
      "misleading",
      "other",
    ]);
  });

  it("rejects a note over the cap and trims whitespace on the way in", () => {
    expect(
      catalogReportBodySchema.safeParse({ reason: "spam", note: "x".repeat(REPORT_NOTE_MAX + 1) })
        .success,
    ).toBe(false);
    expect(catalogReportBodySchema.parse({ reason: "spam", note: "  hi  " })).toEqual({
      reason: "spam",
      note: "hi",
    });
    // A note that trims to "" parses as "" — the STORE converts that to
    // NULL at the write boundary (pinned in the create test below).
    expect(catalogReportBodySchema.parse({ reason: "spam", note: "   " })).toEqual({
      reason: "spam",
      note: "",
    });
  });

  it("the dismiss body schema accepts ONLY 'dismissed' — 'taken_down' is not client-settable", () => {
    expect(dismissReportBodySchema.parse({ status: "dismissed" })).toEqual({
      status: "dismissed",
    });
    expect(dismissReportBodySchema.safeParse({ status: "taken_down" }).success).toBe(false);
    expect(dismissReportBodySchema.safeParse({ status: "open" }).success).toBe(false);
  });
});

describe("createCatalogReport / getCatalogReport", () => {
  it("stores a row with the pinned shape: listing, reporter, reason, note, status open", async () => {
    const listingId = await seedListing("report-agent-1");
    const report = await fileReport(listingId, "report-test-reporter", "looks off");
    expect(report.id).toMatch(/^[0-9a-f]{12}$/);
    expect(report.templateId).toBe(listingId);
    expect(report.reporterUserId).toBe("report-test-reporter");
    expect(report.reason).toBe("spam");
    expect(report.note).toBe("looks off");
    expect(report.status).toBe("open");
    expect(report.resolvedAt).toBeNull();
    expect(report.resolvedBy).toBeNull();
    expect(report.createdAt).toBeTruthy();
    expect(await getCatalogReport(report.id)).toEqual(report);
  });

  it("an absent note stores NULL (never an empty string) — and so does one that trims to \"\"", async () => {
    const listingId = await seedListing("report-agent-2");
    const report = await fileReport(listingId, "report-test-reporter");
    expect(report.note).toBeNull();
    // The trimmed-to-empty case: the schema parses it as "", the store
    // writes NULL.
    const empty = await createCatalogReport({
      templateId: listingId,
      reporterUserId: "report-test-reporter",
      input: { reason: "spam", note: "   " },
    });
    expect(empty.note).toBeNull();
  });

  it("every POST is a row — no dedupe (the rate limit bounds pumping)", async () => {
    const listingId = await seedListing("report-agent-3");
    await fileReport(listingId, "report-test-reporter");
    await fileReport(listingId, "report-test-reporter");
    const rows = await query<{ count: number }>(
      `SELECT count(*)::int AS count FROM catalog_reports`,
    );
    expect(rows.rows[0].count).toBe(2);
  });
});

describe("listOpenCatalogReports — the admin queue", () => {
  it("returns OPEN reports oldest-first with reporter display name + listing identity", async () => {
    await query(
      `INSERT INTO "user" (id, name) VALUES ('report-test-r1', 'Ada Lovelace'), ('report-test-r2', 'Grace Hopper')`,
    );
    const listingId = await seedListing("report-agent-4");
    const first = await fileReport(listingId, "report-test-r1", "note one");
    const second = await fileReport(listingId, "report-test-r2");
    // A dismissed report never appears in the queue.
    await resolveCatalogReport((await fileReport(listingId, "report-test-r1")).id, "mod-1");

    const rows = await listOpenCatalogReports();
    expect(rows.map((r) => r.id)).toEqual([first.id, second.id]);
    expect(rows[0].reporterName).toBe("Ada Lovelace");
    expect(rows[0].note).toBe("note one");
    expect(rows[1].reporterName).toBe("Grace Hopper");
    expect(rows[1].note).toBeNull();
    for (const row of rows) {
      expect(row.listingId).toBe(listingId);
      expect(row.listingName).toBe("Weather Pro");
      expect(row.listingSlug).toBe("weather-pro");
      expect(row.sourceAgentId).toBe("report-agent-4");
    }
    // The raw reporter id never leaves the server.
    expect("reporterUserId" in rows[0]).toBe(false);
  });

  it("a report whose listing row is gone renders null listing fields (LEFT JOIN, never a crash)", async () => {
    const report = await createCatalogReport({
      templateId: "no-such-listing",
      reporterUserId: "report-test-r1",
      input: { reason: "spam" },
    });
    const rows = await listOpenCatalogReports();
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(report.id);
    expect(rows[0].listingName).toBeNull();
    expect(rows[0].listingSlug).toBeNull();
    expect(rows[0].sourceAgentId).toBeNull();
  });
});

describe("resolveCatalogReport — the explicit dismiss", () => {
  it("dismisses an open report, stamping resolved_at + the acting admin", async () => {
    const listingId = await seedListing("report-agent-5");
    const report = await fileReport(listingId, "report-test-r1");
    const resolved = await resolveCatalogReport(report.id, "mod-admin-1");
    expect(resolved?.status).toBe("dismissed");
    expect(resolved?.resolvedBy).toBe("mod-admin-1");
    expect(resolved?.resolvedAt).toBeTruthy();
    // The queue drops it.
    expect(await listOpenCatalogReports()).toHaveLength(0);
  });

  it("returns null for a missing report and for an already-resolved one (single-shot)", async () => {
    const listingId = await seedListing("report-agent-6");
    const report = await fileReport(listingId, "report-test-r1");
    expect(await resolveCatalogReport("missing-id", "mod-1")).toBeNull();
    await resolveCatalogReport(report.id, "mod-1");
    expect(await resolveCatalogReport(report.id, "mod-2")).toBeNull();
  });
});

describe("resolveOpenReportsForListingIn — the takedown auto-resolution", () => {
  it("resolves only THAT listing's open reports as taken_down, inside the caller's transaction", async () => {
    const listingA = await seedListing("report-agent-7");
    const listingB = await seedListing("report-agent-8");
    const a1 = await fileReport(listingA, "report-test-r1");
    const a2 = await fileReport(listingA, "report-test-r2");
    const b1 = await fileReport(listingB, "report-test-r1");

    let resolvedCount = 0;
    await withTransaction(async (client) => {
      resolvedCount = await resolveOpenReportsForListingIn(client, listingA, "takedown-actor");
    });
    expect(resolvedCount).toBe(2);

    const a1Row = await getCatalogReport(a1.id);
    const a2Row = await getCatalogReport(a2.id);
    const b1Row = await getCatalogReport(b1.id);
    expect(a1Row?.status).toBe("taken_down");
    expect(a1Row?.resolvedBy).toBe("takedown-actor");
    expect(a1Row?.resolvedAt).toBeTruthy();
    expect(a2Row?.status).toBe("taken_down");
    // Another listing's reports are untouched — still open.
    expect(b1Row?.status).toBe("open");
    expect(b1Row?.resolvedBy).toBeNull();
  });

  it("already-dismissed reports keep their own disposition (only OPEN rows move)", async () => {
    const listingA = await seedListing("report-agent-9");
    const dismissed = await fileReport(listingA, "report-test-r1");
    await resolveCatalogReport(dismissed.id, "mod-1");
    const open = await fileReport(listingA, "report-test-r2");

    await withTransaction(async (client) => {
      await resolveOpenReportsForListingIn(client, listingA, null);
    });
    const dismissedRow = await getCatalogReport(dismissed.id);
    const openRow = await getCatalogReport(open.id);
    expect(dismissedRow?.status).toBe("dismissed");
    expect(dismissedRow?.resolvedBy).toBe("mod-1");
    expect(openRow?.status).toBe("taken_down");
    // An actor-less path (e.g. the agent-delete auto-unpublish) stamps
    // no resolved_by.
    expect(openRow?.resolvedBy).toBeNull();
  });
});
