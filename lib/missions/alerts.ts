import { z } from "zod";
import { withTransaction } from "@/lib/db/pg";
import { addMissionMessageTx, appendMissionEventTx, getMission } from "./store";
import { missionToolDecision } from "./tool-policy";
import type { MissionCallbackClaims } from "./token";

export const missionAlertSchema = z.object({
  key: z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/),
  title: z.string().trim().min(1).max(120).refine((title) => !/[\u0000-\u001f]/.test(title)),
  detail: z.string().trim().min(1).max(1000).refine((detail) => !detail.includes("\0")),
}).strict();

export class MissionAlertError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** A live cycle can create a durable Chat message without settling the run.
 * The mission row lock serializes unread state, lease recovery and limits. */
export async function recordMissionAlert(claims: MissionCallbackClaims, input: z.infer<typeof missionAlertSchema>) {
  return withTransaction(async (client) => {
    const mission = await getMission(claims.missionId, {}, client);
    if (!mission) throw new MissionAlertError(404, "Mission not found.");
    if (mission.orgId !== claims.orgId || mission.userId !== claims.userId) {
      throw new MissionAlertError(403, "Token does not match the mission owner.");
    }
    const cycles = await client.query<{ run_id: string; status: string; lease_live: boolean }>(
      `SELECT c.run_id, c.status,
              m.lease_owner IS NOT NULL AND m.lease_expires_at > clock_timestamp() AS lease_live
       FROM mission_cycles c JOIN missions m ON m.id = c.mission_id
       WHERE c.id = $1 AND m.id = $2 FOR UPDATE OF c`,
      [claims.cycleId, mission.id],
    );
    const cycle = cycles.rows[0];
    if (!cycle || !claims.runId || claims.runId !== cycle.run_id) {
      throw new MissionAlertError(403, "Token does not match the mission run.");
    }
    if (mission.status !== "running" || cycle.status !== "running" || !cycle.lease_live) {
      throw new MissionAlertError(409, "This mission run is no longer active.");
    }
    if (mission.toolPolicy && missionToolDecision(mission.toolPolicy, "notify_mission_owner") === "deny") {
      throw new MissionAlertError(403, "This mission cannot post alerts under its tool permissions.");
    }
    const prior = await client.query<{ id: string }>(
      `SELECT id FROM mission_messages
       WHERE mission_id = $1 AND kind = 'alert' AND metadata->>'alertKey' = $2`,
      [mission.id, input.key],
    );
    if (prior.rows[0]) return { id: prior.rows[0].id, duplicate: true };

    const recent = await client.query(
      `SELECT id FROM mission_messages WHERE mission_id = $1
       AND kind = 'alert' AND created_at > now() - interval '1 hour'
       ORDER BY created_at DESC LIMIT 3`,
      [mission.id],
    );
    if (recent.rows.length >= 3) {
      throw new MissionAlertError(429, "This mission already posted three alerts in the past hour.");
    }
    const message = await addMissionMessageTx(client, {
      missionId: mission.id,
      cycleId: claims.cycleId,
      role: "assistant",
      kind: "alert",
      content: `${input.title}\n\n${input.detail}`,
      metadata: { alertKey: input.key },
    });
    await client.query("UPDATE missions SET has_unread_alert = TRUE, updated_at = clock_timestamp() WHERE id = $1", [mission.id]);
    await appendMissionEventTx(client, mission.id, claims.cycleId, "alert_posted", { messageId: message.id });
    return { id: message.id, duplicate: false };
  });
}
