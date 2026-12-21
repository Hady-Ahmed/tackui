import { createHash } from "node:crypto";
import { Webhook } from "standardwebhooks";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { encryptSecret } from "@/lib/crypto/encrypt";
import { enqueueTriggerEvent, findIncomingTrigger } from "@/lib/missions/trigger-store";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { POST } from "./route";

vi.mock("@/lib/missions/trigger-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/missions/trigger-store")>(),
  enqueueTriggerEvent: vi.fn(),
  findIncomingTrigger: vi.fn(),
}));
vi.mock("@/lib/ratelimit/middleware", () => ({ checkUserLimit: vi.fn() }));

const triggerId = "ebbd4664-cd2f-4f8b-95c9-b5dcef78df59";
const token = "a".repeat(43);
const generic = {
  id: triggerId,
  mission_id: "mission-1",
  source: "webhook" as const,
  label: "Orders",
  secret: createHash("sha256").update(token).digest("hex"),
  etsy_shop_id: null,
  last_received_at: null,
  user_id: "owner",
};

function request(body: string, headers: HeadersInit) {
  return POST(new Request("https://tackui.example/events", { method: "POST", body, headers }),
    { params: Promise.resolve({ triggerId }) });
}

const headers = { Authorization: `Bearer ${token}`, "Idempotency-Key": "delivery-1" };
const event = JSON.stringify({ type: "order.received", data: { id: "1" } });

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(findIncomingTrigger).mockResolvedValue(generic);
  vi.mocked(enqueueTriggerEvent).mockResolvedValue({ accepted: true, duplicate: false });
});

describe("POST mission trigger", () => {
  it("accepts a validated delivery with the owner's rate limit", async () => {
    const response = await request(event, headers);
    expect(response.status).toBe(202);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ accepted: true, duplicate: false });
    expect(checkUserLimit).toHaveBeenCalledWith("owner", "missionTrigger");
    expect(enqueueTriggerEvent).toHaveBeenCalledWith(generic, "delivery-1", "order.received", { id: "1" });
  });

  it("returns 404 for unknown endpoints and 401 for missing or incorrect credentials", async () => {
    vi.mocked(findIncomingTrigger).mockResolvedValueOnce(null);
    expect((await request(event, headers)).status).toBe(404);
    expect((await request(event, {})).status).toBe(401);
    expect((await request(event, { Authorization: `Bearer ${"z".repeat(43)}` })).status).toBe(401);
    expect(enqueueTriggerEvent).not.toHaveBeenCalled();
  });

  it("rejects missing keys, invalid JSON and oversized bodies", async () => {
    expect((await request(event, { Authorization: headers.Authorization })).status).toBe(400);
    expect((await request("invalid", headers)).status).toBe(400);
    expect((await request('{"type":"order.received","data":42}', headers)).status).toBe(400);
    expect((await request("x".repeat(8193), headers)).status).toBe(413);
    expect(enqueueTriggerEvent).not.toHaveBeenCalled();
  });

  it("acknowledges a sender retry", async () => {
    vi.mocked(enqueueTriggerEvent).mockResolvedValue({ accepted: false, duplicate: true });
    const response = await request(event, headers);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ duplicate: true });
  });

  it("verifies Etsy's signature before extracting order identifiers", async () => {
    const secret = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
    const trigger = { ...generic, source: "etsy_order_paid" as const, secret: encryptSecret(secret), etsy_shop_id: "12" };
    vi.mocked(findIncomingTrigger).mockResolvedValue(trigger);
    const body = JSON.stringify({
      event_type: "order.paid", shop_id: 12,
      resource_url: "https://api.etsy.com/v3/application/shops/12/receipts/123",
      extra: "discarded",
    });
    const signer = new Webhook(secret);
    function signed(payload: string, time = new Date()) {
      return {
        "webhook-id": "etsy-1",
        "webhook-timestamp": String(Math.floor(time.getTime() / 1000)),
        "webhook-signature": signer.sign("etsy-1", time, payload),
      };
    }
    const foreignUrl = body.replace("api.etsy.com", "api.etsy.com.example");
    expect((await request(foreignUrl, signed(body))).status).toBe(401);
    expect((await request(foreignUrl, signed(foreignUrl))).status).toBe(400);
    expect((await request(body, signed(body, new Date(Date.now() - 360_000)))).status).toBe(401);
    expect(enqueueTriggerEvent).not.toHaveBeenCalled();
    expect((await request(body, signed(body))).status).toBe(202);
    expect(enqueueTriggerEvent).toHaveBeenCalledWith(trigger, "etsy-1", "order.paid", { shopId: "12", receiptId: "123" });
  });
});
