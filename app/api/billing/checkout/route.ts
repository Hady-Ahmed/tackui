import { NextResponse } from "next/server";
import { z } from "zod";
import { getCurrentUser, canManageAgents } from "@/lib/auth/context";
import { BILLING_ENABLED } from "@/lib/config/saas";
import { createCheckoutSession } from "@/lib/billing/checkout";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { validationFailedResponse } from "@/lib/api/validation";
import { logError } from "@/lib/log/error";
import { KeyedLockUnavailableError } from "@/lib/db/keyed-lock";

/**
 * POST /api/billing/checkout — start a Stripe Checkout session for a paid
 * plan upgrade. Only org owners/admins can upgrade (canManageAgents). The
 * org id comes from the session, never the body.
 *
 * Returns 404 when billing isn't configured (self-host, or SaaS without
 * Stripe). The body picks the plan + optional seat count (team only).
 */
const bodySchema = z
  .object({
    plan: z.enum(["pro", "team"]),
    seats: z.number().int().min(1).max(1000).optional(),
  })
  // Team is the collaboration tier — it starts at 2 seats (the owner + 1
  // invitee). Pro is the solo tier; seats is irrelevant for it (ignored
  // by createCheckoutSession, which always sends quantity: 1 for pro).
  .refine((data) => data.plan !== "team" || (data.seats ?? 1) >= 2, {
    error: "Team plan requires at least 2 seats.",
    path: ["seats"],
  });

export async function POST(request: Request) {
  if (!BILLING_ENABLED) {
    return NextResponse.json({ error: "Not available" }, { status: 404 });
  }
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!(await canManageAgents(user))) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const expectedOrgId = request.headers.get("X-Workspace-Id");
  if (expectedOrgId !== null && expectedOrgId !== user.orgId) {
    return NextResponse.json({ error: "Your active workspace changed. Reload the page and try again." }, { status: 409 });
  }
  if (!user.email) {
    return NextResponse.json(
      { error: "An email is required to start a subscription." },
      { status: 400 },
    );
  }

  // Each call can reach Stripe, even when it resumes an existing checkout.
  const limited = checkUserLimit(user.id, "billingMutate");
  if (limited) return limited;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) {
    return validationFailedResponse(parsed.error);
  }

  try {
    const result = await createCheckoutSession(user.orgId, parsed.data.plan, {
      customerEmail: user.email,
      seats: parsed.data.seats,
    });
    if ("error" in result) {
      return NextResponse.json({ error: result.error }, { status: result.status ?? 500 });
    }
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof KeyedLockUnavailableError) {
      return NextResponse.json({ error: "Checkout is busy. Please try again." }, { status: 503 });
    }
    logError("[billing] could not start checkout or upgrade", err);
    return NextResponse.json(
      { error: "Couldn't open Stripe — please try again." },
      { status: 502 },
    );
  }
}
