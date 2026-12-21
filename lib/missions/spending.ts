import { withTransaction } from "@/lib/db/pg";
import { appendMissionEventTx, getMission } from "./store";
import { operationAmount, type SpendingReservation } from "./spending-policy";
import type { MissionCallbackClaims } from "./token";

type ReservationResult =
  | { status: "authorized"; amount: number }
  | { status: "limit" | "unpriced" | "inactive" | "not_found" | "mismatch" | "disabled" };

/** Reserve the owner-configured charge before the dispatcher can invoke
 * the provider or tool. Parallel calls share the mission's row lock. An
 * authorized attempt stays counted if the downstream call fails. */
export async function reserveMissionSpending(
  claims: MissionCallbackClaims,
  request: SpendingReservation,
): Promise<ReservationResult> {
  return withTransaction(async (client) => {
    const mission = await getMission(claims.missionId, {}, client);
    if (!mission) return { status: "not_found" };
    if (mission.userId !== claims.userId || mission.orgId !== claims.orgId) {
      return { status: "mismatch" };
    }
    const { spendingPolicy } = mission;
    if (!spendingPolicy) return { status: "disabled" };
    const active = await client.query(
      `SELECT c.id FROM mission_cycles c
       JOIN missions m ON m.id = c.mission_id
       WHERE c.id = $1 AND c.mission_id = $2 AND c.run_id = $3
         AND c.status = 'running' AND m.status = 'running' AND m.lease_expires_at > now()
       FOR UPDATE OF c`,
      [claims.cycleId, mission.id, request.runId],
    );
    if (!active.rows.length) return { status: "inactive" };

    const prior = await client.query<{
      cycle_id: string; run_id: string; kind: string; name: string; amount: string;
    }>(
      "SELECT cycle_id, run_id, kind, name, amount FROM mission_spending WHERE mission_id = $1 AND id = $2",
      [mission.id, request.operationId],
    );
    const existing = prior.rows[0];
    if (existing) {
      if (existing.cycle_id !== claims.cycleId || existing.run_id !== request.runId ||
          existing.name !== request.name || existing.kind !== request.kind) {
        return { status: "mismatch" };
      }
      return { status: "authorized", amount: Number(existing.amount) };
    }

    const amount = operationAmount(spendingPolicy, request);
    if (amount === undefined) return { status: "unpriced" };
    if (mission.spendingRequest) return { status: "limit" };

    const used = mission.spendingUsed ?? 0;
    if (used + amount > spendingPolicy.limit) {
      const requestDetails = { kind: request.kind, name: request.name, amount };
      await client.query("UPDATE missions SET spending_request = $2::jsonb WHERE id = $1", [
        mission.id, JSON.stringify(requestDetails),
      ]);
      await appendMissionEventTx(client, mission.id, claims.cycleId, "spending_limit_reached", requestDetails);
      return { status: "limit" };
    }
    if (amount > 0) {
      await client.query(
        `INSERT INTO mission_spending (mission_id, cycle_id, id, run_id, kind, name, amount)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [mission.id, claims.cycleId, request.operationId, request.runId, request.kind, request.name, amount],
      );
      await client.query("UPDATE missions SET spending_used = $2 WHERE id = $1", [mission.id, used + amount]);
    }
    return { status: "authorized", amount };
  });
}
