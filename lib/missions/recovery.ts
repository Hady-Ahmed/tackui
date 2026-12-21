import { withTransaction } from "@/lib/db/pg";
import { getMission } from "./store";
import type { MissionCallbackClaims } from "./token";
import { MAX_RECOVERY_TOOLS, recoveryToolsSchema } from "./recovery-policy";

/** A preflight receipt. The dispatcher waits for commit before invoking the
 * tool. No arguments, results or credentials enter the recovery record. */
export async function recordMissionToolAttempt(claims: MissionCallbackClaims, tool: string) {
  return withTransaction(async (client) => {
    const mission = await getMission(claims.missionId, {}, client);
    if (!mission) return 404;
    if (mission.orgId !== claims.orgId || mission.userId !== claims.userId || !claims.runId || !claims.allowMissionTools) {
      return 403;
    }
    const runs = await client.query<{ recovery_tools: unknown }>(
      `SELECT c.recovery_tools FROM mission_cycles c
       JOIN missions m ON m.id = c.mission_id
       WHERE c.id = $1 AND c.run_id = $2 AND c.mission_id = $3
         AND c.status = 'running' AND c.report IS NULL AND NOT c.report_discarded
         AND m.lease_owner IS NOT NULL AND m.lease_expires_at > clock_timestamp()
       FOR UPDATE OF c`,
      [claims.cycleId, claims.runId, mission.id],
    );
    const run = runs.rows[0];
    if (!run || mission.status !== "running" || mission.recoveryReview || mission.takeover) return 409;
    const tools = recoveryToolsSchema.parse(run.recovery_tools);
    if (tools.length < MAX_RECOVERY_TOOLS && !tools.includes(tool)) {
      await client.query("UPDATE mission_cycles SET recovery_tools = $2::jsonb WHERE id = $1", [
        claims.cycleId, JSON.stringify([...tools, tool]),
      ]);
    }
    return 200;
  });
}
