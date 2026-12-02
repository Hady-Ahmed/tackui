import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";

// AGENTOS env must be set before lib/config/agentos is imported (the
// template-store chain).
vi.hoisted(() => {
  process.env.AGENTOS_BASE_URL = "http://agentos.test";
  process.env.AGENTOS_JWT_SECRET = "b".repeat(64);
});

// Partial auth mock: getCurrentUser controllable (the 401 test).
const mockGetCurrentUser = vi.fn();
vi.mock("@/lib/auth/context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/context")>();
  return { ...actual, getCurrentUser: (...a: unknown[]) => mockGetCurrentUser(...a) };
});

// Rate limiter always allows (individual tests force the 429).
vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));

// Partial report-store mock: everything real except createCatalogReport,
// which routes through the controllable mock (delegating to the real
// write by default — only the 500 test forces the rejection once).
const reportStore = vi.hoisted(() => ({
  realCreate: null as unknown as (params: unknown) => Promise<unknown>,
  create: vi.fn(),
}));
vi.mock("@/lib/catalog/report-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/catalog/report-store")>();
  reportStore.realCreate = actual.createCatalogReport as (params: unknown) => Promise<unknown>;
  return {
    ...actual,
    createCatalogReport: (params: unknown) => reportStore.create(params),
  };
});

import { POST } from "./route";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { getCatalogReport, listOpenCatalogReports } from "@/lib/catalog/report-store";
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

let synthetic: Awaited<ReturnType<typeof getSyntheticAdmin>>;

function post(id: string, body: unknown) {
  return POST(
    new Request(`http://localhost/api/catalog/${id}/report`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  reportStore.create.mockImplementation((params: unknown) =>
    reportStore.realCreate(params),
  );
  await runMigrations();
  synthetic = await getSyntheticAdmin();
  mockGetCurrentUser.mockImplementation(async () => synthetic);
  await query(`DELETE FROM catalog_reports`);
  await query(`DELETE FROM agent_templates`);
});

afterEach(async () => {
  await query(`DELETE FROM catalog_reports`);
  await query(`DELETE FROM agent_templates`);
});

describe("POST /api/catalog/[id]/report", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetCurrentUser.mockResolvedValue(null);
    const res = await post("some-listing", { reason: "spam" });
    expect(res.status).toBe(401);
    expect(await listOpenCatalogReports()).toHaveLength(0);
  });

  it("returns 429 when the catalogReport rate limit refuses", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      new Response("Rate limited", { status: 429 }) as never,
    );
    const res = await post("some-listing", { reason: "spam" });
    expect(res.status).toBe(429);
    expect(await listOpenCatalogReports()).toHaveLength(0);
  });

  it("returns 404 for a missing listing (no existence oracle)", async () => {
    const res = await post("never-was-a-listing", { reason: "spam" });
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("Listing not found");
  });

  it("answers a PLATFORM-origin id IDENTICALLY to a missing id (no existence oracle)", async () => {
    const tpl = await createTemplate(validInput);
    const missing = await post("never-was-a-listing", { reason: "spam" });
    const platform = await post(tpl.id, { reason: "spam" });
    expect(missing.status).toBe(404);
    expect(platform.status).toBe(404);
    expect((await platform.json()).error).toBe((await missing.json()).error);
    expect(await listOpenCatalogReports()).toHaveLength(0);
  });

  it("answers an INACTIVE builder listing identically too (a report can only originate on the card grid)", async () => {
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: "report-agent-1",
      authorUserId: synthetic.id,
      authorOrgId: synthetic.orgId,
      card: { name: "Weather Pro", tagline: "Live forecasts", description: "Forecasts by city" },
    });
    await query(`UPDATE agent_templates SET is_active = FALSE WHERE id = $1`, [listing.id]);
    const res = await post(listing.id, { reason: "spam" });
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("Listing not found");
    expect(await listOpenCatalogReports()).toHaveLength(0);
  });

  it("returns 400 for invalid JSON", async () => {
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: "report-agent-2",
      authorUserId: synthetic.id,
      authorOrgId: synthetic.orgId,
      card: { name: "Weather Pro", tagline: "Live forecasts", description: "Forecasts by city" },
    });
    const res = await post(listing.id, "not json");
    expect(res.status).toBe(400);
  });

  it("returns 400 for a reason outside the presets (zod shapes)", async () => {
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: "report-agent-3",
      authorUserId: synthetic.id,
      authorOrgId: synthetic.orgId,
      card: { name: "Weather Pro", tagline: "Live forecasts", description: "Forecasts by city" },
    });
    const res = await post(listing.id, { reason: "vibes" });
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain("Validation");
    expect(data.details.fieldErrors).toHaveProperty("reason");
  });

  it("returns 400 for a note over the 500-char cap", async () => {
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: "report-agent-4",
      authorUserId: synthetic.id,
      authorOrgId: synthetic.orgId,
      card: { name: "Weather Pro", tagline: "Live forecasts", description: "Forecasts by city" },
    });
    const res = await post(listing.id, { reason: "spam", note: "x".repeat(501) });
    expect(res.status).toBe(400);
    expect((await res.json()).details.fieldErrors).toHaveProperty("note");
  });

  it("files the report: 201, reporter stamped from the session, note stored, status open", async () => {
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: "report-agent-5",
      authorUserId: "someone-else",
      authorOrgId: synthetic.orgId,
      card: { name: "Weather Pro", tagline: "Live forecasts", description: "Forecasts by city" },
    });
    const res = await post(listing.id, { reason: "misleading", note: "  does not do that  " });
    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.report.listingId).toBe(listing.id);
    expect(data.report.reason).toBe("misleading");
    expect(data.report.note).toBe("does not do that");
    expect(data.report.status).toBe("open");
    // The reporter is the SESSION user — never a client-supplied field.
    expect(data.report).not.toHaveProperty("reporterUserId");
    const stored = await getCatalogReport(data.report.id);
    expect(stored?.reporterUserId).toBe(synthetic.id);
    expect(stored?.templateId).toBe(listing.id);
  });

  it("an absent note stores NULL", async () => {
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: "report-agent-6",
      authorUserId: "someone-else",
      authorOrgId: synthetic.orgId,
      card: { name: "Weather Pro", tagline: "Live forecasts", description: "Forecasts by city" },
    });
    const res = await post(listing.id, { reason: "spam" });
    expect(res.status).toBe(201);
    const stored = await getCatalogReport((await res.json()).report.id);
    expect(stored?.note).toBeNull();
  });

  it("maps a store failure to the friendly 500 (never a raw error)", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { listing } = await publishBuilderTemplate({
      sourceAgentId: "report-agent-7",
      authorUserId: "someone-else",
      authorOrgId: synthetic.orgId,
      card: { name: "Weather Pro", tagline: "Live forecasts", description: "Forecasts by city" },
    });
    reportStore.create.mockRejectedValueOnce(new Error("db down"));
    const res = await post(listing.id, { reason: "spam" });
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("Couldn't file the report — please try again.");
    errSpy.mockRestore();
  });
});
