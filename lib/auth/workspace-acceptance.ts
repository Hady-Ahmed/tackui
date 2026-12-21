import { Pool } from "pg";
import { z } from "zod";
import { query, withTransaction } from "@/lib/db/pg";
import { withKeyedLock } from "@/lib/db/keyed-lock";
import { logError } from "@/lib/log/error";

const invitationBody = z.object({ invitationId: z.string() });
let lockPool: Pool | undefined;

function getLockPool(): Pool {
  if (!lockPool) {
    lockPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 2,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 5_000,
    });
    lockPool.on("error", (err) => logError("[auth] idle invitation lock client error", err));
  }
  return lockPool;
}

/** Keep Better Auth's seat count and membership write within a workspace mutex. */
export async function serializeInvitationAcceptance(
  request: Request,
  email: string,
  accept: (request: Request) => Promise<Response>,
): Promise<Response> {
  const parsed = invitationBody.safeParse(await request.clone().json().catch(() => null));
  if (!parsed.success) return accept(request);

  const { rows } = await query<{ organizationId: string }>(
    `SELECT "organizationId" FROM invitation
      WHERE id = $1 AND lower(email) = lower($2) AND status = 'pending'`,
    [parsed.data.invitationId, email],
  );
  const orgId = rows[0]?.organizationId;
  if (!orgId) return accept(request);

  // Better Auth uses the app pool for the acceptance itself. Keep its
  // connections available even when the app pool is configured with max=1.
  const key = `organization-invitation:${orgId}`;
  return withKeyedLock(key, () => withTransaction(async (client) => {
    await client.query("SET LOCAL lock_timeout = '4s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
    return accept(request);
  }, getLockPool()), { waitTimeoutMs: 5_000 });
}
