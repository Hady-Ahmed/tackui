/**
 * POST /api/catalog/[id]/report — file a moderation report against a
 * builder-origin catalog listing (#415).
 *
 * Any authenticated member may report a listing from its in-app catalog
 * card: the row stores (listing id, reporter, reason preset, optional
 * ≤500-char note, created_at, status 'open'). No automod, no emails, no
 * queues — the platform-admin open-reports list IS the queue.
 *
 * No-oracle convention: a missing id, a PLATFORM-origin id, and an
 * INACTIVE listing answer IDENTICALLY 404 — a report can only originate
 * on the card grid, which shows active builder listings only, so a
 * report target is by construction an active builder listing (the same
 * member-visible surface the detail route's builder branch draws). A
 * caller probing ids learns nothing about which kind of miss they hit.
 *
 * Rate limiting: the dedicated `catalogReport` bucket (5/min per user,
 * env-overridable) — cheap write, human-read queue, so tighter than the
 * mutation buckets.
 *
 * No SSRF guard: nothing here accepts a backend URL (the body is a
 * reason preset + optional note; the listing id is a path param).
 */
import { NextResponse } from "next/server";
import { getTemplate } from "@/lib/catalog/template-store";
import {
  catalogReportBodySchema,
  createCatalogReport,
  toPublicCatalogReport,
} from "@/lib/catalog/report-store";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { logError } from "@/lib/log/error";
import { validationFailedResponse } from "@/lib/api/validation";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const limited = checkUserLimit(user.id, "catalogReport");
  if (limited) return limited;

  const { id } = await params;
  let template;
  try {
    template = await getTemplate(id);
  } catch (err) {
    logError("[catalog] report target read failed", err, { templateId: id });
    return NextResponse.json(
      { error: "Couldn't file the report — please try again." },
      { status: 500 },
    );
  }
  if (!template || template.origin !== "builder" || !template.isActive) {
    return NextResponse.json({ error: "Listing not found" }, { status: 404 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = catalogReportBodySchema.safeParse(body);
  if (!parsed.success) {
    return validationFailedResponse(parsed.error);
  }

  try {
    const report = await createCatalogReport({
      templateId: id,
      reporterUserId: user.id,
      input: parsed.data,
    });
    return NextResponse.json({ report: toPublicCatalogReport(report) }, {
      status: 201,
    });
  } catch (err) {
    logError("[catalog] report failed", err, { templateId: id });
    return NextResponse.json(
      { error: "Couldn't file the report — please try again." },
      { status: 500 },
    );
  }
}
