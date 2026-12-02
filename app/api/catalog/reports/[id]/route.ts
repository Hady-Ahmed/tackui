/**
 * PATCH /api/catalog/reports/[id] — dismiss a report (#415).
 *
 * Platform-admin gated. The ONLY status settable through this route is
 * 'dismissed' (the explicit no-action close — the pinned bookkeeping):
 * 'taken_down' is reserved for the automatic resolution a successful
 * takedown applies inside unpublishBuilderTemplate's transaction, so a
 * client can never forge the "the listing was taken down" disposition.
 *
 * Shapes: 401 unauthenticated, 403 non-admin, 404 missing report, 409
 * already-resolved (the list only shows open rows, so this answers a
 * stale client or a concurrent admin — resolveCatalogReport's
 * `WHERE status = 'open'` guard makes the close single-shot), 400 for a
 * body that isn't `{ status: "dismissed" }`.
 */
import { NextResponse } from "next/server";
import {
  dismissReportBodySchema,
  getCatalogReport,
  resolveCatalogReport,
} from "@/lib/catalog/report-store";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { logError } from "@/lib/log/error";
import { validationFailedResponse } from "@/lib/api/validation";

function isPlatformAdmin(role: string): boolean {
  return role === "admin";
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!isPlatformAdmin(user.role)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const limited = checkUserLimit(user.id, "adminMutate");
  if (limited) return limited;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = dismissReportBodySchema.safeParse(body);
  if (!parsed.success) {
    return validationFailedResponse(parsed.error);
  }

  const { id } = await params;
  let report;
  try {
    report = await getCatalogReport(id);
  } catch (err) {
    logError("[catalog] report read failed", err, { reportId: id });
    return NextResponse.json(
      { error: "Couldn't dismiss the report — please try again." },
      { status: 500 },
    );
  }
  if (!report) {
    return NextResponse.json({ error: "Report not found" }, { status: 404 });
  }
  if (report.status !== "open") {
    return NextResponse.json(
      { error: "This report was already resolved." },
      { status: 409 },
    );
  }

  try {
    const resolved = await resolveCatalogReport(id, user.id);
    if (!resolved) {
      // Lost the concurrent-admin race: another admin closed it between
      // the read and the write. Same 409 as the pre-checked path.
      return NextResponse.json(
        { error: "This report was already resolved." },
        { status: 409 },
      );
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    logError("[catalog] report dismiss failed", err, { reportId: id });
    return NextResponse.json(
      { error: "Couldn't dismiss the report — please try again." },
      { status: 500 },
    );
  }
}
