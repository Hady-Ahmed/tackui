import { SYNTHETIC_ID } from "@/lib/auth/synthetic-id";
import type { RequestUser } from "@/lib/auth/request-context";
import { query } from "@/lib/db/pg";
import type { Mission } from "./types";

export interface MissionOwner {
  user: RequestUser;
  /** True when the mission's snapshot differs from the member row. */
  changed: boolean;
}

/**
 * Revalidate the launcher without a session (plan §8.3 step 2).
 *
 * Auth mode: a direct member join — the worker has no request context and
 * must never call `getRequestUser`. Solo mode (`AUTH_DISABLED=true`) has no
 * `"user"`/`member` rows at all; the synthetic admin is the only valid
 * launcher and keeps its snapshot.
 */
export async function resolveMissionOwner(
  mission: Pick<
    Mission,
    "userId" | "orgId" | "userName" | "userEmail" | "userRole"
  >,
): Promise<MissionOwner | null> {
  if (process.env.AUTH_DISABLED === "true") {
    if (mission.userId !== SYNTHETIC_ID) return null;
    return {
      user: {
        id: mission.userId,
        role: mission.userRole,
        name: mission.userName,
        email: mission.userEmail,
        orgId: mission.orgId,
      },
      changed: false,
    };
  }

  const result = await query<{ name: string; email: string | null; role: string }>(
    `SELECT u.name, u.email, m.role
     FROM "user" u
     JOIN member m ON m."userId" = u.id
     WHERE u.id = $1 AND m."organizationId" = $2
     LIMIT 1`,
    [mission.userId, mission.orgId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    user: {
      id: mission.userId,
      role: row.role,
      name: row.name,
      email: row.email,
      orgId: mission.orgId,
    },
    changed:
      row.name !== mission.userName ||
      row.email !== mission.userEmail ||
      row.role !== mission.userRole,
  };
}
