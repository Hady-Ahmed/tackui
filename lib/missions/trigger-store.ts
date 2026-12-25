import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { Webhook } from "standardwebhooks";
import { encryptSecret, decryptSecret } from "@/lib/crypto/encrypt";
import { query, withTransaction, type PgQueryable } from "@/lib/db/pg";
import { getConnection } from "@/lib/integrations/connections";
import { sanitizeState } from "./dossier";
import { getMission, hasBudgetHeadroom, transitionMissionTx, appendMissionEventTx } from "./store";
import { TERMINAL_MISSION_STATUSES, type Mission } from "./types";
import {
  eventWake, MAX_PENDING_TRIGGER_EVENTS,
  type MissionTriggerSource, type MissionTriggerUpdate, type PublicMissionTrigger,
} from "./trigger-events";

interface TriggerRow {
  id: string;
  mission_id: string;
  source: MissionTriggerSource;
  label: string;
  secret: string | null;
  etsy_shop_id: string | null;
  last_received_at: Date | string | null;
  user_id?: string;
}

const COLUMNS = "id, mission_id, source, label, secret, etsy_shop_id, last_received_at";
const digest = (token: string) => createHash("sha256").update(token).digest();

export class TriggerError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function publicTrigger(row: TriggerRow): PublicMissionTrigger {
  return {
    id: row.id, source: row.source, label: row.label, configured: !!row.secret,
    etsyShopId: row.etsy_shop_id,
    lastReceivedAt: row.last_received_at ? new Date(row.last_received_at).toISOString() : null,
  };
}

export async function listMissionTriggers(missionId: string) {
  const result = await query<TriggerRow>(
    `SELECT ${COLUMNS} FROM mission_triggers WHERE mission_id = $1 ORDER BY created_at, id`,
    [missionId],
  );
  return result.rows.map(publicTrigger);
}

type OwnerScope = { userId: string; orgId: string };

async function lockOwnedMission(client: PgQueryable, missionId: string, actor: OwnerScope) {
  const mission = await getMission(missionId, actor, client);
  if (!mission) throw new TriggerError(404, "Mission not found.");
  return mission;
}

async function connectedEtsyShop(mission: Mission, client: PgQueryable) {
  const connection = await getConnection(mission.userId, "etsy", client);
  return connection?.status === "connected" && connection.accountId ? connection.accountId : null;
}

export async function createMissionTrigger(
  missionId: string, actor: OwnerScope, source: MissionTriggerSource, label: string,
) {
  return withTransaction(async (client) => {
    const mission = await lockOwnedMission(client, missionId, actor);
    const count = await client.query("SELECT id FROM mission_triggers WHERE mission_id = $1 LIMIT 10", [mission.id]);
    if (count.rows.length >= 10) throw new TriggerError(409, "This mission already has 10 triggers.");
    const shop = source === "etsy_order_paid" ? await connectedEtsyShop(mission, client) : null;
    if (source === "etsy_order_paid" && !shop) throw new TriggerError(409, "Connect your Etsy shop before adding an Etsy trigger.");
    const token = source === "webhook" ? randomBytes(32).toString("base64url") : null;
    const inserted = await client.query<TriggerRow>(
      `INSERT INTO mission_triggers (id, mission_id, source, label, secret, etsy_shop_id)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${COLUMNS}`,
      [randomUUID(), mission.id, source, label, token ? digest(token).toString("hex") : null, shop],
    );
    return { trigger: publicTrigger(inserted.rows[0]), ...(token ? { token } : {}) };
  });
}

export async function updateMissionTrigger(
  missionId: string, triggerId: string, actor: OwnerScope,
  input: MissionTriggerUpdate,
) {
  return withTransaction(async (client) => {
    const mission = await lockOwnedMission(client, missionId, actor);
    const trigger = await loadTrigger(triggerId, client);
    if (!trigger || trigger.mission_id !== mission.id) throw new TriggerError(404, "Trigger not found.");
    if (input.action === "rename") {
      const updated = await client.query<TriggerRow>(
        `UPDATE mission_triggers SET label = $2 WHERE id = $1 RETURNING ${COLUMNS}`,
        [triggerId, input.label],
      );
      return { trigger: publicTrigger(updated.rows[0]) };
    }
    let secret: string;
    let shop = trigger.etsy_shop_id;
    let token: string | undefined;
    if (input.action === "rotate" && trigger.source === "webhook") {
      token = randomBytes(32).toString("base64url");
      secret = digest(token).toString("hex");
    } else if (input.action === "set_etsy_secret" && trigger.source === "etsy_order_paid") {
      shop = await connectedEtsyShop(mission, client);
      if (!shop) throw new TriggerError(409, "Connect your Etsy shop before saving the signing secret.");
      secret = encryptSecret(input.secret);
    } else {
      throw new TriggerError(400, "That change does not apply to this trigger.");
    }
    const updated = await client.query<TriggerRow>(
      `UPDATE mission_triggers SET secret = $2, etsy_shop_id = $3 WHERE id = $1 RETURNING ${COLUMNS}`,
      [triggerId, secret, shop],
    );
    return { trigger: publicTrigger(updated.rows[0]), ...(token ? { token } : {}) };
  });
}

export async function deleteMissionTrigger(missionId: string, triggerId: string, actor: OwnerScope) {
  return withTransaction(async (client) => {
    await lockOwnedMission(client, missionId, actor);
    const result = await client.query("DELETE FROM mission_triggers WHERE id = $1 AND mission_id = $2 RETURNING id",
      [triggerId, missionId]);
    if (!result.rows.length) throw new TriggerError(404, "Trigger not found.");
  });
}

async function loadTrigger(triggerId: string, client?: PgQueryable) {
  const sql = `SELECT ${COLUMNS} FROM mission_triggers WHERE id = $1`;
  return (client ? await client.query<TriggerRow>(sql, [triggerId])
    : await query<TriggerRow>(sql, [triggerId])).rows[0] ?? null;
}

export async function findIncomingTrigger(triggerId: string): Promise<TriggerRow | null> {
  const result = await query<TriggerRow>(
    `SELECT t.*, m.user_id FROM mission_triggers t JOIN missions m ON m.id = t.mission_id
     WHERE t.id = $1`, [triggerId],
  );
  return result.rows[0] ?? null;
}

export function verifyTriggerDelivery(trigger: TriggerRow, headers: Headers, bytes: Buffer) {
  if (!trigger.secret) return false;
  if (trigger.source === "webhook") {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(headers.get("authorization") ?? "")?.[1];
    if (!token || !/^[a-f0-9]{64}$/.test(trigger.secret)) return false;
    return timingSafeEqual(digest(token), Buffer.from(trigger.secret, "hex"));
  }

  try {
    new Webhook(decryptSecret(trigger.secret)).verify(bytes, {
      "webhook-id": headers.get("webhook-id") ?? "",
      "webhook-timestamp": headers.get("webhook-timestamp") ?? "",
      "webhook-signature": headers.get("webhook-signature") ?? "",
    }, { jsonParse: false });
    return true;
  } catch {
    return false;
  }
}

export function normalizeEtsyPaidOrder(input: unknown) {
  if (!input || typeof input !== "object" || !("event_type" in input) || input.event_type !== "order.paid" ||
      !("shop_id" in input) || !("resource_url" in input) || typeof input.resource_url !== "string") return null;
  if (typeof input.shop_id !== "string" && typeof input.shop_id !== "number") return null;
  if (typeof input.shop_id === "number" && !Number.isSafeInteger(input.shop_id)) return null;
  const shop = String(input.shop_id);
  // Extract identifiers only. A delivery cannot choose an outbound URL.
  const path = /^https:\/\/(?:api|openapi)\.etsy\.com\/v3\/application\/shops\/([1-9]\d{0,19})\/receipts\/([1-9]\d{0,19})$/
    .exec(input.resource_url);
  if (!path || path[1] !== shop) return null;
  return { type: "order.paid", data: { shopId: shop, receiptId: path[2] } };
}

/** Accept once and move only the work dispatch time. The owning mission
 * lock serializes receipt with claims, settlement and credential rotation. */
export async function enqueueTriggerEvent(
  authenticated: TriggerRow, deliveryKey: string, type: string, data: Record<string, unknown>, now = new Date(),
) {
  return withTransaction(async (client) => {
    const mission = await getMission(authenticated.mission_id, {}, client);
    if (!mission) throw new TriggerError(404, "Trigger not found.");
    const trigger = await loadTrigger(authenticated.id, client);
    if (!trigger || trigger.secret !== authenticated.secret || !trigger.secret) {
      throw new TriggerError(401, "Webhook authentication failed.");
    }
    if (trigger.source === "etsy_order_paid" &&
        (trigger.etsy_shop_id !== data.shopId || await connectedEtsyShop(mission, client) !== trigger.etsy_shop_id)) {
      throw new TriggerError(403, "This trigger is scoped to the connected Etsy shop.");
    }
    await client.query(
      `DELETE FROM mission_trigger_deliveries WHERE mission_id = $1 AND processed_at < $2`,
      [mission.id, new Date(now.getTime() - 14 * 86_400_000)],
    );
    const prior = await client.query(
      "SELECT id FROM mission_trigger_deliveries WHERE trigger_id = $1 AND delivery_key = $2",
      [trigger.id, deliveryKey],
    );
    if (prior.rows.length) return { accepted: false, duplicate: true };
    if (TERMINAL_MISSION_STATUSES.includes(mission.status)) throw new TriggerError(410, "Mission is no longer active.");
    const pending = await client.query(
      "SELECT count(*) AS count FROM mission_trigger_deliveries WHERE mission_id = $1 AND processed_at IS NULL",
      [mission.id],
    );
    if (Number(pending.rows[0]?.count) >= MAX_PENDING_TRIGGER_EVENTS) {
      throw new TriggerError(429, "Mission event queue is full. Retry later.");
    }
    await client.query(
      `INSERT INTO mission_trigger_deliveries
         (trigger_id, mission_id, delivery_key, source, label, event_type, data, received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`,
      [trigger.id, mission.id, deliveryKey, trigger.source, trigger.label, type,
        JSON.stringify(sanitizeState(data)), now],
    );
    await client.query("UPDATE mission_triggers SET last_received_at = $2 WHERE id = $1", [trigger.id, now]);
    await appendMissionEventTx(client, mission.id, null, "trigger_received", { source: trigger.source, eventType: type });
    if ((mission.status === "waiting" || mission.status === "queued") &&
        hasBudgetHeadroom(mission) && mission.consecutiveFailures === 0) {
      const wake = eventWake(mission, now);
      if (wake < mission.nextWakeAt) {
        await transitionMissionTx(client, {
          id: mission.id, expected: mission.status, to: wake <= now ? "queued" : "waiting",
          patch: { nextWakeAt: wake, wakeReason: "event", currentActivity: "New event received" },
        });
      }
    }
    return { accepted: true, duplicate: false };
  });
}
