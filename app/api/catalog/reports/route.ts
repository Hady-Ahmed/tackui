/**
 * GET /api/catalog/reports — the open moderation queue (#415).
 *
 * Platform-admin gated (`role === "admin"`, the isPlatformAdmin posture
 * of the catalog [id] routes — the catalog is a global, cross-org
 * surface). Returns the OPEN reports oldest-first, each with the
 * reporter's display name (server-resolved — the raw reporter id never
 * leaves the server), the reason preset + optional note, the listing's
 * name/slug for the card link, and the listing's source AGENT id: the
 * takedown route is addressed by the agent id, and platform admins are
 * trusted with it (it is stripped only from the PUBLIC builder listing
 * shapes).
 *
 * There is no automod, no emails, no queue worker: this list IS the
 * queue. Dismissal goes through PATCH /api/catalog/reports/[id]; a
 * successful takedown auto-resolves the listing's open reports
 * (status → 'taken_down') inside the unpublish transaction.
 */
import { NextResponse } from "next/server";
import { listOpenCatalogReports } from "@/lib/catalog/report-store";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { logError } from "@/lib/log/error";

function isPlatformAdmin(role: string): boolean {
  return role === "admin";
}

export async function GET() {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!isPlatformAdmin(user.role)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const limited = checkUserLimit(user.id, "agentRead");
  if (limited) return limited;

  try {
    const reports = await listOpenCatalogReports();
    return NextResponse.json(reports);
  } catch (err) {
    logError("[catalog] reports list failed", err);
    return NextResponse.json(
      { error: "Couldn't load the reports — please try again." },
      { status: 500 },
    );
  }
}
