import { APIError } from "better-auth";
import { getMembershipLimit } from "@/lib/billing/subscription-store";
import { query } from "@/lib/db/pg";

/** Block new invitations that cannot be accepted under the current seat cap. */
export async function requireInvitationSeat(orgId: string): Promise<void> {
  const limit = await getMembershipLimit(orgId);
  if (!Number.isFinite(limit)) return;
  const { rows } = await query<{ count: number }>(
    `SELECT count(*)::int AS count FROM member WHERE "organizationId" = $1`,
    [orgId],
  );
  if (rows[0].count >= limit) {
    throw new APIError("FORBIDDEN", {
      code: "PLAN_SEAT_LIMIT",
      message: limit === 1
        ? "Workspace invitations require an active Team subscription."
        : "All seats are in use. Add seats or remove a member before sending an invitation.",
    });
  }
}
