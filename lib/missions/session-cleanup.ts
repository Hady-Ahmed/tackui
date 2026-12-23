import { agentosRequest } from "@/lib/agents/builder";
import { query } from "@/lib/db/pg";
import { logWarn } from "@/lib/log/error";

interface CleanupJob {
  mission_id: string;
  thread_id: string;
}

export async function cleanUpMissionSessions(): Promise<void> {
  // Schedule the retry before making any network calls. A dead worker leaves
  // the job due again, and no DB lock or connection is held across the fetch.
  const { rows } = await query<CleanupJob>(`
    WITH due AS (
      SELECT mission_id
      FROM mission_session_cleanup
      WHERE next_attempt_at <= now()
      ORDER BY next_attempt_at, mission_id
      LIMIT 8
      FOR UPDATE SKIP LOCKED
    )
    UPDATE mission_session_cleanup AS cleanup
    SET attempts = cleanup.attempts + 1,
        next_attempt_at = now() + interval '30 seconds' * power(2, least(cleanup.attempts, 5))
    FROM due
    WHERE cleanup.mission_id = due.mission_id
    RETURNING cleanup.mission_id, cleanup.thread_id
  `);

  await Promise.all(rows.map(async ({ mission_id, thread_id }) => {
    try {
      const path = `/platform/missions/${encodeURIComponent(mission_id)}/sessions/${encodeURIComponent(thread_id)}`;
      const result = await agentosRequest<{ ok: boolean }>("DELETE", path);
      if (result?.ok !== true) throw new Error("AgentOS did not confirm Mission session cleanup");
      await query("DELETE FROM mission_session_cleanup WHERE mission_id = $1", [mission_id]);
    } catch (error) {
      logWarn("[missions] AgentOS session cleanup will retry", error, { missionId: mission_id });
    }
  }));
}
