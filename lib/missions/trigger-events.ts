import { z } from "zod";
import { query, type PgQueryable } from "@/lib/db/pg";
import type { Mission } from "./types";
import { computeWake } from "./wake";

const triggerSource = z.enum(["webhook", "etsy_order_paid"]);
const triggerLabel = z.string().trim().min(1).max(80);
export type MissionTriggerSource = z.infer<typeof triggerSource>;

export const missionTriggerCreateSchema = z.object({
  source: triggerSource,
  label: triggerLabel,
}).strict();

export const missionTriggerUpdateSchema = z.union([
  z.object({ action: z.literal("rename"), label: triggerLabel }).strict(),
  z.object({ action: z.literal("rotate") }).strict(),
  z.object({ action: z.literal("set_etsy_secret"), secret: z.string().trim().regex(/^whsec_[A-Za-z0-9+/]+={0,2}$/).min(28).max(256) }).strict(),
]);
export type MissionTriggerUpdate = z.infer<typeof missionTriggerUpdateSchema>;

export const deliveryKeySchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
export const webhookEventSchema = z.object({
  type: z.string().regex(/^[A-Za-z0-9_.:-]{1,96}$/),
  data: z.record(z.string(), z.unknown()).default({}),
}).strict();

export interface PublicMissionTrigger {
  id: string;
  source: MissionTriggerSource;
  label: string;
  configured: boolean;
  etsyShopId: string | null;
  lastReceivedAt: string | null;
}

export interface MissionTriggerEvent {
  id: string;
  deliveryId: string;
  source: MissionTriggerSource;
  label: string;
  type: string;
  data: Record<string, unknown>;
  receivedAt: string;
}

interface EventRow {
  id: number | string;
  delivery_key: string;
  source: MissionTriggerSource;
  label: string;
  event_type: string;
  data: Record<string, unknown>;
  received_at: Date | string;
}

export const MAX_PENDING_TRIGGER_EVENTS = 50;
const EVENTS_PER_CYCLE = 8;

export function eventWake(mission: Pick<Mission, "lastCycleStart" | "minWakeMinutes" | "quietHours">, now: Date) {
  return computeWake({
    now, lastCycleStart: mission.lastCycleStart,
    minWakeMinutes: mission.minWakeMinutes, quietHours: mission.quietHours,
  }).at;
}

/** Called inside the cycle start transaction, while holding the mission lock. */
export async function claimTriggerEventsTx(client: PgQueryable, missionId: string, cycleId: string) {
  const result = await client.query<EventRow>(
    `UPDATE mission_trigger_deliveries SET cycle_id = $2
     WHERE id IN (
       SELECT id FROM mission_trigger_deliveries
       WHERE mission_id = $1 AND cycle_id IS NULL AND processed_at IS NULL
       ORDER BY id LIMIT $3
     )
     RETURNING id, delivery_key, source, label, event_type, data, received_at`,
    [missionId, cycleId, EVENTS_PER_CYCLE],
  );
  return result.rows.sort((a, b) => Number(a.id) - Number(b.id)).map((row): MissionTriggerEvent => ({
    id: String(row.id), deliveryId: row.delivery_key, source: row.source, label: row.label,
    type: row.event_type, data: row.data, receivedAt: new Date(row.received_at).toISOString(),
  }));
}

export async function hasPendingTriggerEvents(client: PgQueryable, missionId: string) {
  const pending = await client.query(
    `SELECT id FROM mission_trigger_deliveries
     WHERE mission_id = $1 AND cycle_id IS NULL AND processed_at IS NULL LIMIT 1`, [missionId],
  );
  return pending.rows.length > 0;
}

export async function releaseTriggerEvents(cycleId: string, client?: PgQueryable) {
  const sql = "UPDATE mission_trigger_deliveries SET cycle_id = NULL WHERE cycle_id = $1 AND processed_at IS NULL";
  if (client) await client.query(sql, [cycleId]);
  else await query(sql, [cycleId]);
}

export async function completeTriggerEvents(client: PgQueryable, cycleId: string) {
  await client.query(
    `UPDATE mission_trigger_deliveries SET processed_at = now(), data = '{}'::jsonb
     WHERE cycle_id = $1 AND processed_at IS NULL`,
    [cycleId],
  );
}
