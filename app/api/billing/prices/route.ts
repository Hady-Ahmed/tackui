import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { getPlanPriceLabels } from "@/lib/billing/prices";
import { BILLING_ENABLED } from "@/lib/config/saas";
import { checkUserLimit } from "@/lib/ratelimit/middleware";

/** GET /api/billing/prices — current Checkout offers for the upgrade dialog. */
export async function GET() {
  if (!BILLING_ENABLED) return NextResponse.json({ error: "Not available" }, { status: 404 });

  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const limited = checkUserLimit(user.id, "accountRead");
  if (limited) return limited;

  return NextResponse.json(await getPlanPriceLabels(), {
    headers: { "Cache-Control": "no-store" },
  });
}
