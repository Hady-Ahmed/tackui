import { NextResponse } from "next/server";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { deliveryKeySchema, webhookEventSchema } from "@/lib/missions/trigger-events";
import {
  enqueueTriggerEvent, findIncomingTrigger, normalizeEtsyPaidOrder, TriggerError, verifyTriggerDelivery,
} from "@/lib/missions/trigger-store";

const MAX_BODY_BYTES = 8 * 1024;

function json(body: unknown, status: number) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      ...(status === 429 ? { "Retry-After": "60" } : {}),
    },
  });
}

async function readBody(request: Request): Promise<Buffer> {
  const reader = request.body?.getReader();
  if (!reader) throw new TriggerError(400, "Missing webhook JSON.");
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks);
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new TriggerError(413, "Webhook body exceeds 8 KB.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ triggerId: string }> }) {
  const { triggerId } = await params;
  if (!/^[a-f0-9-]{36}$/.test(triggerId)) return json({ error: "Trigger not found." }, 404);
  const trigger = await findIncomingTrigger(triggerId);
  if (!trigger?.user_id || !trigger.secret) return json({ error: "Trigger not found." }, 404);
  try {
    const bytes = await readBody(request);
    if (!verifyTriggerDelivery(trigger, request.headers, bytes)) {
      return json({ error: "Webhook authentication failed." }, 401);
    }
    const limited = checkUserLimit(trigger.user_id, "missionTrigger");
    if (limited) {
      limited.headers.set("Cache-Control", "no-store");
      return limited;
    }
    const delivery = deliveryKeySchema.safeParse(request.headers.get(
      trigger.source === "webhook" ? "idempotency-key" : "webhook-id",
    ));
    if (!delivery.success) return json({ error: "A valid delivery ID is required." }, 400);
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      return json({ error: "Invalid webhook JSON." }, 400);
    }
    const event = trigger.source === "etsy_order_paid"
      ? normalizeEtsyPaidOrder(body) : webhookEventSchema.safeParse(body).data;
    if (!event) return json({ error: "Unsupported webhook event." }, 400);
    const result = await enqueueTriggerEvent(trigger, delivery.data, event.type, event.data);
    return json(result, result.accepted ? 202 : 200);
  } catch (err) {
    if (err instanceof TriggerError) return json({ error: err.message }, err.status);
    throw err;
  }
}
