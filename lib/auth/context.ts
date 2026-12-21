import { headers } from "next/headers";
import { ensureAuthTables } from "./migrate";
import {
  runWithUserAsync,
  type RequestUser,
} from "./request-context";
import { getSoloOrgId } from "./solo-org";
import { SYNTHETIC_ID } from "./synthetic-id";
import { query } from "@/lib/db/pg";

const SYNTHETIC_NAME = "Local user";

/**
 * Resolve the synthetic admin user for solo mode (AUTH_DISABLED=true).
 * The orgId is resolved lazily from the solo org row created on boot
 * (see lib/auth/solo-org.ts). This is async because the org id may
 * need a DB query on first call.
 */
export async function getSyntheticAdmin(): Promise<RequestUser> {
  const orgId = await getSoloOrgId();
  return {
    id: SYNTHETIC_ID,
    role: "admin",
    name: SYNTHETIC_NAME,
    email: null,
    orgId,
  };
}

async function sessionToUser(session: {
  user: { id: string; name: string; email?: string | null; role?: string };
  session: { id: string; activeOrganizationId?: string | null };
}): Promise<RequestUser | null> {
  const activeOrgId = session.session.activeOrganizationId ?? null;
  const membership = await query<{ organizationId: string }>(
    `SELECT "organizationId"
     FROM member
     WHERE "userId" = $1
     ORDER BY CASE WHEN "organizationId" = $2 THEN 0 WHEN role = 'owner' THEN 1 ELSE 2 END,
              "createdAt", id
     LIMIT 1`,
    [session.user.id, activeOrgId],
  );
  const orgId = membership.rows[0]?.organizationId ?? null;
  if (orgId !== activeOrgId) {
    // Changing the workspace is safe for the next request. The current
    // request might be a write submitted against the former workspace.
    await query(
      `UPDATE "session" SET "activeOrganizationId" = $1
       WHERE id = $2 AND "userId" = $3
         AND COALESCE("activeOrganizationId", '') = COALESCE($4::text, '')`,
      [orgId, session.session.id, session.user.id, activeOrgId],
    );
    return null;
  }
  if (!orgId) return null;

  return {
    id: session.user.id,
    role: session.user.role ?? "user",
    name: session.user.name,
    email: session.user.email ?? null,
    orgId,
  };
}

export async function getRequestUser(
  request: Request,
): Promise<RequestUser | null> {
  // Lazy import: this module is reachable from process-side code (the
  // mission worker loads the agent registry) that must not construct Better
  // Auth at import time — auth.ts throws without BETTER_AUTH_SECRET in auth
  // mode. A real request path still initializes it on first use.
  const { auth, isAuthDisabled } = await import("./auth");
  if (isAuthDisabled()) return getSyntheticAdmin();
  await ensureAuthTables();
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return null;
  return sessionToUser(session);
}

export async function getCurrentUser(): Promise<RequestUser | null> {
  const { auth, isAuthDisabled } = await import("./auth");
  if (isAuthDisabled()) return getSyntheticAdmin();
  await ensureAuthTables();
  const h = await headers();
  const session = await auth.api.getSession({ headers: h });
  if (!session) return null;
  return sessionToUser(session);
}

export async function wrapHandlerWithUser<T>(
  request: Request,
  handler: () => Promise<T>,
): Promise<{ user: RequestUser | null; result: T } | { user: null; result: null }> {
  const user = await getRequestUser(request);
  if (!user) return { user: null, result: null };
  const result = await runWithUserAsync(user, handler);
  return { user, result };
}

export { SYNTHETIC_ID };
export type { RequestUser };

/**
 * Check whether a user can manage agents (create/edit/delete) in their
 * active org. Platform admins (role === "admin") can manage agents in
 * any org they're switched to. Org owners/admins (from the organization
 * plugin's member table) can manage agents in their own org. Org members
 * and non-members cannot.
 */
export async function canManageAgents(user: RequestUser): Promise<boolean> {
  if (user.role === "admin") return true;
  const member = await query<{ role: string }>(
    `SELECT role FROM member WHERE "userId" = $1 AND "organizationId" = $2`,
    [user.id, user.orgId],
  );
  const orgRole = member.rows[0]?.role;
  return orgRole === "owner" || orgRole === "admin";
}
