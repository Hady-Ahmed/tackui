import { query } from "@/lib/db/pg";
import { encryptSecret } from "./encrypt";

/**
 * One-time (idempotent) boot pass: re-encrypts agent and data source
 * secrets written in plaintext before DB_ENCRYPTION_KEY was configured.
 * Encrypted rows (with the `enc:v1:` prefix) are filtered out by the
 * WHERE clause, so repeated boots are no-ops.
 *
 * When no key is configured, `encryptSecret` passes values through
 * unchanged and those rows are counted as skipped — the boot sequence
 * in instrumentation.ts only calls this when a key IS configured, so
 * this guard is a standalone-safety net.
 */
export interface BackfillResult {
  encrypted: number;
  skipped: number;
}

export async function backfillEncryptedSecrets(): Promise<BackfillResult> {
  const result = await query<{
    id: string;
    org_id: string;
    secret: string;
    type: "agent" | "data_source";
  }>(
    `SELECT id, org_id, jwt_secret AS secret, 'agent' AS type
       FROM agents WHERE jwt_secret IS NOT NULL AND jwt_secret NOT LIKE 'enc:v1:%'
     UNION ALL
     SELECT id, org_id, secret, 'data_source' AS type
       FROM data_sources WHERE secret NOT LIKE 'enc:v1:%'`,
  );

  let encrypted = 0;
  let skipped = 0;
  for (const row of result.rows) {
    const encryptedValue = encryptSecret(row.secret);
    if (encryptedValue === row.secret) {
      skipped++;
      continue;
    }
    const changed = await query(
      row.type === "agent"
        ? `UPDATE agents SET jwt_secret = $1 WHERE id = $2 AND org_id = $3 AND jwt_secret = $4`
        : `UPDATE data_sources SET secret = $1 WHERE id = $2 AND org_id = $3 AND secret = $4`,
      [encryptedValue, row.id, row.org_id, row.secret],
    );
    encrypted += changed.rowCount ?? 0;
  }
  return { encrypted, skipped };
}
