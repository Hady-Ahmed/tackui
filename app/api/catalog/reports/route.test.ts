import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";

// AGENTOS env must be set before lib/config/agentos is imported (the
// template-store chain).
vi.hoisted(() => {
  process.env.AGENTOS_BASE_URL = "http://agentos.test";
  process.env.AGENTOS_JWT_SECRET = "b".repeat(64);
});

// Partial auth mock: getCurrentUser controllable (401 / 403 variants).
const mockGetCurrentUser = vi.fn();
vi.mock("@/lib/auth/context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/context")>();
  return { ...actual, getCurrentUser: (...a: unknown[]) => mockGetCurrentUser(...a) };
});

// Rate limiter always allows (individual tests force the rejection).
vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));

// Partial report-store mocks: everything real except the two functions
// the 500 tests force once.
const reportStore = vi.hoisted(() => ({
  realList: null as unknown as () => Promise<unknown>,
  realGet: null as unknown as (id: string) => Promise<unknown>,
  realResolve: null as unknown as (id: string, by: string) => Promise<unknown>,
  list: vi.fn(),
  get: vi.fn(),
  resolve: vi.fn(),
}));
vi.mock("@/lib/catalog/report-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/catalog/report-store")>();
  reportStore.realList = actual.listOpenCatalogReports;
  reportStore.realGet = actual.getCatalogReport;
  reportStore.realResolve = actual.resolveCatalogReport;
  return {
    ...actual,
    listOpenCatalogReports: () => reportStore.list(),
    getCatalogReport: (id: string) => reportStore.get(id),
    resolveCatalogReport: (id: string, by: string) => reportStore.resolve(id, by),
  };
});

import { GET } from "./route";
import { PATCH } from "./[id]/route";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import {
  createCatalogReport,
  dismissReportBodySchema,
} from "@/lib/catalog/report-store";
import {
  createTemplate,
  publishBuilderTemplate,
} from "@/lib/catalog/template-store";
import { getSyntheticAdmin } from "@/lib/auth/context";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";

const validInput = {
  name: "Flight Finder",
  slug: "flight-finder",
  tagline: "Find cheap flights",
  description: "Searches live fares",
  endpoint: "http://localhost:8000/agent",
  authMode: "none" as const,
  sortOrder: 0,
  isActive: true,
};

function memberUser() {
  return { id: "member-1", role: "user", orgId: "org-1", name: "Member", email: null };
}

let synthetic: Awaited<ReturnType<typeof getSyntheticAdmin>>;

async function seedListing(sourceAgentId: string) {
  const { listing } = await publishBuilderTemplate({
    sourceAgentId,
    authorUserId: "reports-author",
    authorOrgId: synthetic.orgId,
    card: { name: "Weather Pro", tagline: "Live forecasts", description: "Forecasts by city" },
  });
  return listing;
}

function fileReport(templateId: string, reporterUserId: string, note?: string) {
  return createCatalogReport({
    templateId,
    reporterUserId,
    input: { reason: "spam", ...(note ? { note } : {}) },
  });
}

async function report(id: string, body: unknown) {
  return PATCH(
    new Request(`http://localhost/api/catalog/reports/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  reportStore.list.mockImplementation(() => reportStore.realList());
  reportStore.get.mockImplementation((id: string) => reportStore.realGet(id));
  reportStore.resolve.mockImplementation((id: string, by: string) =>
    reportStore.realResolve(id, by),
  );
  await runMigrations();
  synthetic = await getSyntheticAdmin();
  mockGetCurrentUser.mockImplementation(async () => synthetic);
  // The reporter display names resolve against the Better Auth "user"
  // runtime table (ensure-pattern — pg-mem's AST audit rejects CREATE
  // TABLE IF NOT EXISTS).
  const userExists = await query<{ exists: number }>(
    `SELECT count(*)::int AS exists FROM information_schema.tables WHERE table_name = 'user'`,
  );
  if ((userExists.rows[0]?.exists ?? 0) === 0) {
    await query(`CREATE TABLE "user" (id TEXT PRIMARY KEY, name TEXT)`);
  }
  await query(`DELETE FROM catalog_reports`);
  await query(`DELETE FROM agent_templates`);
  await query(`DELETE FROM "user" WHERE id LIKE 'reports-test-%'`);
});

afterEach(async () => {
  await query(`DELETE FROM catalog_reports`);
  await query(`DELETE FROM agent_templates`);
  await query(`DELETE FROM "user" WHERE id LIKE 'reports-test-%'`);
});

describe("GET /api/catalog/reports — the open queue", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetCurrentUser.mockResolvedValue(null);
    const res = await GET();
    expect(res.status).toBe(401);
  });

  it("returns 403 for non-platform-admins", async () => {
    mockGetCurrentUser.mockImplementation(async () => memberUser());
    const res = await GET();
    expect(res.status).toBe(403);
  });

  it("returns 429 when the rate limit refuses", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      new Response("Rate limited", { status: 429 }) as never,
    );
    const res = await GET();
    expect(res.status).toBe(429);
  });

  it("returns the open queue for a platform admin: reporter name, reason/note, listing identity + agent id, date", async () => {
    await query(
      `INSERT INTO "user" (id, name) VALUES ('reports-test-r1', 'Ada Lovelace')`,
    );
    const listing = await seedListing("reports-agent-1");
    const open = await fileReport(listing.id, "reports-test-r1", "the tagline lies");
    // A second (dismissed) report never appears.
    const dismissed = await fileReport(listing.id, "reports-test-r1");
    await report(dismissed.id, { status: "dismissed" });

    const res = await GET();
    expect(res.status).toBe(200);
    const rows = await res.json();
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.id).toBe(open.id);
    expect(row.reporterName).toBe("Ada Lovelace");
    expect(row.reason).toBe("spam");
    expect(row.note).toBe("the tagline lies");
    expect(row.listingId).toBe(listing.id);
    expect(row.listingName).toBe("Weather Pro");
    expect(row.listingSlug).toBe("weather-pro");
    // Platform admins are trusted with the source AGENT id — the handle
    // the takedown route is addressed by.
    expect(row.sourceAgentId).toBe("reports-agent-1");
    expect(row.createdAt).toBeTruthy();
    // No raw reporter id, no resolution fields on the queue rows.
    expect("reporterUserId" in row).toBe(false);
    expect("resolvedBy" in row).toBe(false);
  });

  it("maps a store failure to the friendly 500", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    reportStore.list.mockRejectedValueOnce(new Error("db down"));
    const res = await GET();
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("Couldn't load the reports — please try again.");
    errSpy.mockRestore();
  });
});

describe("PATCH /api/catalog/reports/[id] — dismiss", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetCurrentUser.mockResolvedValue(null);
    const listing = await seedListing("reports-agent-2");
    const rpt = await fileReport(listing.id, "reports-test-r1");
    const res = await report(rpt.id, { status: "dismissed" });
    expect(res.status).toBe(401);
  });

  it("returns 403 for non-platform-admins", async () => {
    mockGetCurrentUser.mockImplementation(async () => memberUser());
    const listing = await seedListing("reports-agent-3");
    const rpt = await fileReport(listing.id, "reports-test-r1");
    const res = await report(rpt.id, { status: "dismissed" });
    expect(res.status).toBe(403);
  });

  it("returns 404 for a missing report", async () => {
    const res = await report("missing-report", { status: "dismissed" });
    expect(res.status).toBe(404);
  });

  it("returns 409 for an already-resolved report (the queue only shows open rows; stale client or concurrent admin)", async () => {
    const listing = await seedListing("reports-agent-4");
    const rpt = await fileReport(listing.id, "reports-test-r1");
    const first = await report(rpt.id, { status: "dismissed" });
    expect(first.status).toBe(200);
    const second = await report(rpt.id, { status: "dismissed" });
    expect(second.status).toBe(409);
    expect((await second.json()).error).toBe("This report was already resolved.");
  });

  it("returns 400 for a body that isn't {status: 'dismissed'} — 'taken_down' is not client-settable", async () => {
    const listing = await seedListing("reports-agent-5");
    const rpt = await fileReport(listing.id, "reports-test-r1");
    const forged = await report(rpt.id, { status: "taken_down" });
    expect(forged.status).toBe(400);
    // Sanity: the schema itself is the pin (mirrors the store test).
    expect(dismissReportBodySchema.safeParse({ status: "taken_down" }).success).toBe(false);
  });

  it("returns 400 for invalid JSON", async () => {
    const listing = await seedListing("reports-agent-6");
    const rpt = await fileReport(listing.id, "reports-test-r1");
    const res = await report(rpt.id, "not json");
    expect(res.status).toBe(400);
  });

  it("dismisses: 200, the row closed with the acting admin stamped, off the queue", async () => {
    const listing = await seedListing("reports-agent-7");
    const rpt = await fileReport(listing.id, "reports-test-r1");
    const res = await report(rpt.id, { status: "dismissed" });
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
    const rows = await query<{ status: string; resolved_by: string | null; resolved_at: unknown }>(
      `SELECT status, resolved_by, resolved_at FROM catalog_reports WHERE id = $1`,
      [rpt.id],
    );
    expect(rows.rows[0].status).toBe("dismissed");
    // resolvedBy is the SESSION admin — never a client-supplied field.
    expect(rows.rows[0].resolved_by).toBe(synthetic.id);
    expect(rows.rows[0].resolved_at).toBeTruthy();
  });

  it("maps a store failure to the friendly 500", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const listing = await seedListing("reports-agent-8");
    const rpt = await fileReport(listing.id, "reports-test-r1");
    reportStore.resolve.mockRejectedValueOnce(new Error("db down"));
    const res = await report(rpt.id, { status: "dismissed" });
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("Couldn't dismiss the report — please try again.");
    errSpy.mockRestore();
  });

  it("a PLATFORM template id in the queue path answers 404 the same as a missing report", async () => {
    // Reports only target builder listings; the dismiss route is keyed
    // by REPORT id, so a listing id is simply a miss (no oracle).
    const tpl = await createTemplate(validInput);
    const res = await report(tpl.id, { status: "dismissed" });
    expect(res.status).toBe(404);
  });
});
