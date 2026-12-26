import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createCheckoutSession, createPortalSession } from "./checkout";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import { getCheckoutAttempt } from "./checkout-attempt-store";
import type { Stripe } from "./stripe";

const mocks = vi.hoisted(() => ({
  checkout: vi.fn(),
  sessionRetrieve: vi.fn(),
  expire: vi.fn(),
  portal: vi.fn(),
  retrieve: vi.fn(),
  getSubscription: vi.fn(),
}));

vi.mock("./stripe", () => ({
  getStripe: () => ({
    checkout: { sessions: { create: mocks.checkout, retrieve: mocks.sessionRetrieve, expire: mocks.expire } },
    billingPortal: { sessions: { create: mocks.portal } },
    subscriptions: { retrieve: mocks.retrieve },
  }),
}));
vi.mock("./subscription-store", () => ({ getSubscription: mocks.getSubscription }));

const customer = "cus_existing";
const email = "test@example.com";
const checkoutUrl = "https://checkout.stripe.com/cs_1";
const stored = { stripeCustomerId: customer, stripeSubscriptionId: "sub_existing" };
const pro = {
  id: stored.stripeSubscriptionId,
  status: "active",
  customer,
  metadata: { orgId: "workspace" },
  items: { data: [{ id: "si_existing", price: { id: "price_pro" } }] },
};

const sessions = new Map<string, Partial<Stripe.Checkout.Session>>();

beforeAll(runMigrations);

beforeEach(async () => {
  await query("DELETE FROM checkout_attempts");
  sessions.clear();
  vi.resetAllMocks();
  vi.stubEnv("BETTER_AUTH_URL", "https://tackui.example");
  vi.stubEnv("STRIPE_PRICE_PRO", "price_pro");
  vi.stubEnv("STRIPE_PRICE_TEAM", "price_team");
  vi.stubEnv("STRIPE_PORTAL_UPGRADE_CONFIGURATION_ID", "bpc_dedicated");
  mocks.checkout.mockImplementation(async (params: Stripe.Checkout.SessionCreateParams) => {
    const id = `cs_${sessions.size + 1}`;
    const session = {
      id,
      url: `https://checkout.stripe.com/${id}`,
      client_reference_id: params.client_reference_id,
      metadata: { orgId: String(params.metadata?.orgId) },
      status: "open" as const,
    };
    sessions.set(id, session);
    return session;
  });
  mocks.sessionRetrieve.mockImplementation(async (id: string) => sessions.get(id));
  mocks.expire.mockImplementation(async (id: string) => {
    const session = { ...sessions.get(id), status: "expired" as const, url: null };
    sessions.set(id, session);
    return session;
  });
  mocks.portal.mockResolvedValue({ url: "https://billing.stripe.com/test" });
  mocks.getSubscription.mockResolvedValue(stored);
  mocks.retrieve.mockResolvedValue(pro);
});

afterEach(() => vi.unstubAllEnvs());

describe("createCheckoutSession", () => {
  it("opens Checkout for a workspace without a subscription", async () => {
    mocks.getSubscription.mockResolvedValue(null);
    await expect(createCheckoutSession("workspace", "team", { customerEmail: "test@example.com", seats: 3 }))
      .resolves.toEqual({ url: checkoutUrl });
    expect(mocks.checkout).toHaveBeenCalledWith(expect.objectContaining({
      customer_email: "test@example.com",
      success_url: "https://tackui.example/app?upgraded=team&workspace=workspace",
      line_items: [{ price: "price_team", quantity: 3 }],
      subscription_data: { metadata: { orgId: "workspace", checkoutAttemptId: expect.any(String) } },
    }), expect.objectContaining({ idempotencyKey: expect.stringMatching(/^tackui-checkout-/) }));
    expect(mocks.portal).not.toHaveBeenCalled();
  });

  it("opens a confirmation session for the existing subscription and item", async () => {
    await expect(createCheckoutSession("workspace", "team", { customerEmail: "test@example.com", seats: 3 }))
      .resolves.toEqual({ url: "https://billing.stripe.com/test" });
    expect(mocks.retrieve).toHaveBeenCalledWith("sub_existing", {}, expect.objectContaining({ timeout: 8_000 }));
    expect(mocks.portal).toHaveBeenCalledWith({
      customer,
      configuration: "bpc_dedicated",
      return_url: "https://tackui.example/app",
      flow_data: {
        type: "subscription_update_confirm",
        subscription_update_confirm: {
          subscription: "sub_existing",
          items: [{ id: "si_existing", price: "price_team", quantity: 3 }],
        },
        after_completion: {
          type: "redirect",
          redirect: { return_url: "https://tackui.example/app?upgraded=team&workspace=workspace" },
        },
      },
    });
    expect(mocks.checkout).not.toHaveBeenCalled();
  });

  it("upgrades a grandfathered Pro subscription in place to the current Team price", async () => {
    vi.stubEnv("STRIPE_PRICE_PRO", "price_new_pro");
    vi.stubEnv("STRIPE_LEGACY_PRICE_PRO_IDS", "price_pro");
    vi.stubEnv("STRIPE_LEGACY_PRICE_TEAM_IDS", "price_old_team");

    await expect(createCheckoutSession("workspace", "team", { customerEmail: email, seats: 3 }))
      .resolves.toEqual({ url: "https://billing.stripe.com/test" });
    expect(mocks.portal).toHaveBeenCalledWith(expect.objectContaining({
      customer,
      flow_data: expect.objectContaining({
        subscription_update_confirm: {
          subscription: "sub_existing",
          items: [{ id: "si_existing", price: "price_team", quantity: 3 }],
        },
      }),
    }));
    expect(mocks.checkout).not.toHaveBeenCalled();
  });

  it("uses only the current Pro price for new Checkout sessions", async () => {
    vi.stubEnv("STRIPE_PRICE_PRO", "price_new_pro");
    vi.stubEnv("STRIPE_LEGACY_PRICE_PRO_IDS", "price_pro");
    mocks.getSubscription.mockResolvedValue(null);

    await expect(createCheckoutSession("workspace", "pro", { customerEmail: email }))
      .resolves.toEqual({ url: checkoutUrl });
    expect(mocks.checkout).toHaveBeenCalledWith(expect.objectContaining({
      line_items: [{ price: "price_new_pro", quantity: 1 }],
    }), expect.anything());
  });

  it.each([
    { ...pro, customer: "cus_other" },
    { ...pro, metadata: { orgId: "another-workspace" } },
    { ...pro, status: "past_due" },
    { ...pro, items: { data: [{ id: "si_existing", price: { id: "price_team" } }] } },
    { ...pro, items: { data: [...pro.items.data, { id: "si_extra", price: { id: "price_other" } }] } },
  ])("refuses a Team purchase while an ineligible existing subscription is present", async (subscription) => {
    mocks.retrieve.mockResolvedValue(subscription);
    await expect(createCheckoutSession("workspace", "team", { customerEmail: "test@example.com", seats: 3 }))
      .resolves.toMatchObject({ status: 409 });
    expect(mocks.checkout).not.toHaveBeenCalled();
    expect(mocks.portal).not.toHaveBeenCalled();
  });

  it("refuses another Pro checkout for a workspace already subscribed", async () => {
    await expect(createCheckoutSession("workspace", "pro", { customerEmail: "test@example.com" }))
      .resolves.toMatchObject({ status: 409 });
    expect(mocks.checkout).not.toHaveBeenCalled();
  });

  it("never falls back to creating another subscription when upgrade config is missing", async () => {
    vi.stubEnv("STRIPE_PORTAL_UPGRADE_CONFIGURATION_ID", "");
    await expect(createCheckoutSession("workspace", "team", { customerEmail: "test@example.com", seats: 3 }))
      .resolves.toMatchObject({ status: 503 });
    expect(mocks.checkout).not.toHaveBeenCalled();
    expect(mocks.portal).not.toHaveBeenCalled();
  });

  it("allows a new checkout for a canceled subscription using the same customer", async () => {
    mocks.retrieve.mockResolvedValue({ ...pro, status: "canceled" });
    await expect(createCheckoutSession("workspace", "pro", { customerEmail: "test@example.com" }))
      .resolves.toEqual({ url: checkoutUrl });
    expect(mocks.checkout).toHaveBeenCalledWith(expect.objectContaining({ customer }), expect.anything());
    expect(mocks.checkout.mock.calls[0][0]).not.toHaveProperty("customer_email");
    expect(mocks.portal).not.toHaveBeenCalled();
  });

  it("reuses one Checkout across concurrent clicks and different workspace managers", async () => {
    mocks.getSubscription.mockResolvedValue(null);
    const results = await Promise.all([
      createCheckoutSession("workspace", "pro", { customerEmail: email }),
      createCheckoutSession("workspace", "pro", { customerEmail: "other@example.com" }),
    ]);
    expect(results).toEqual([{ url: checkoutUrl }, { url: checkoutUrl }]);
    expect(mocks.checkout).toHaveBeenCalledOnce();
    await expect(createCheckoutSession("another-workspace", "pro", { customerEmail: email }))
      .resolves.toEqual({ url: "https://checkout.stripe.com/cs_2" });
  });

  it("replays the same key and parameters after Stripe's creation response is lost", async () => {
    mocks.getSubscription.mockResolvedValue(null);
    mocks.checkout.mockRejectedValueOnce(new Error("connection closed"));
    await expect(createCheckoutSession("workspace", "pro", { customerEmail: email })).rejects.toThrow("connection closed");
    expect((await getCheckoutAttempt("workspace"))?.stripe_session_id).toBeNull();
    await expect(createCheckoutSession("workspace", "pro", { customerEmail: "other@example.com" })).resolves.toEqual({ url: checkoutUrl });
    expect(mocks.checkout.mock.calls[1]).toEqual(mocks.checkout.mock.calls[0]);
  });

  it("fails closed when the previous unresolved creation may have aged out of Stripe idempotency", async () => {
    mocks.getSubscription.mockResolvedValue(null);
    mocks.checkout.mockRejectedValueOnce(new Error("connection closed"));
    await expect(createCheckoutSession("workspace", "pro", { customerEmail: email })).rejects.toThrow("connection closed");
    await query("UPDATE checkout_attempts SET created_at = $1 WHERE org_id = $2", [new Date(Date.now() - 25 * 60 * 60 * 1000), "workspace"]);
    await expect(createCheckoutSession("workspace", "pro", { customerEmail: email })).resolves.toMatchObject({ status: 503 });
    expect(mocks.checkout).toHaveBeenCalledOnce();
  });

  it("expires the previous link before changing the seat count and replaces an expired link", async () => {
    mocks.getSubscription.mockResolvedValue(null);
    await createCheckoutSession("workspace", "team", { customerEmail: email, seats: 2 });
    await expect(createCheckoutSession("workspace", "team", { customerEmail: email, seats: 3 }))
      .resolves.toEqual({ url: "https://checkout.stripe.com/cs_2" });
    expect(sessions.get("cs_1")?.status).toBe("expired");
    expect(mocks.expire.mock.invocationCallOrder[0]).toBeLessThan(mocks.checkout.mock.invocationCallOrder[1]);
    await mocks.expire("cs_2");
    await expect(createCheckoutSession("workspace", "team", { customerEmail: email, seats: 3 }))
      .resolves.toEqual({ url: "https://checkout.stripe.com/cs_3" });
  });

  it("does not replace a link completed in Stripe while the webhook is pending", async () => {
    mocks.getSubscription.mockResolvedValue(null);
    await createCheckoutSession("workspace", "pro", { customerEmail: email });
    mocks.expire.mockImplementationOnce(async (id: string) => {
      sessions.set(id, { ...sessions.get(id), status: "complete", subscription: "sub_existing" });
      throw new Error("session is no longer open");
    });
    await expect(createCheckoutSession("workspace", "team", { customerEmail: email, seats: 3 }))
      .resolves.toMatchObject({ status: 409 });
    expect(mocks.checkout).toHaveBeenCalledOnce();
    await expect(createCheckoutSession("workspace", "pro", { customerEmail: email }))
      .resolves.toMatchObject({ status: 409 });
    expect(mocks.checkout).toHaveBeenCalledOnce();
  });

  it("can resume the original checkout while the billing record is incomplete", async () => {
    mocks.getSubscription.mockResolvedValue(null);
    await createCheckoutSession("workspace", "pro", { customerEmail: email });
    mocks.getSubscription.mockResolvedValue(stored);
    mocks.retrieve.mockResolvedValue({ ...pro, status: "incomplete", metadata: {
      ...pro.metadata, checkoutAttemptId: (await getCheckoutAttempt("workspace"))?.attempt_id,
    } });
    await expect(createCheckoutSession("workspace", "pro", { customerEmail: email })).resolves.toEqual({ url: checkoutUrl });
    await expect(createCheckoutSession("workspace", "team", { customerEmail: email, seats: 3 })).resolves.toMatchObject({ status: 409 });
    expect(mocks.expire).not.toHaveBeenCalled();
    expect(mocks.checkout).toHaveBeenCalledOnce();
  });

  it("does not resume a link when a different incomplete subscription could be paid", async () => {
    mocks.getSubscription.mockResolvedValue(null);
    await createCheckoutSession("workspace", "pro", { customerEmail: email });
    mocks.getSubscription.mockResolvedValue(stored);
    mocks.retrieve.mockResolvedValue({ ...pro, status: "incomplete" });
    await expect(createCheckoutSession("workspace", "pro", { customerEmail: email })).resolves.toMatchObject({ status: 409 });
    expect(mocks.expire).not.toHaveBeenCalled();
    expect(mocks.checkout).toHaveBeenCalledOnce();
  });

  it("blocks a Checkout session owned by another workspace", async () => {
    mocks.getSubscription.mockResolvedValue(null);
    await createCheckoutSession("workspace", "pro", { customerEmail: email });
    sessions.set("cs_1", { ...sessions.get("cs_1"), metadata: { orgId: "another-workspace" } });
    await expect(createCheckoutSession("workspace", "pro", { customerEmail: email })).resolves.toMatchObject({ status: 409 });
    expect(mocks.checkout).toHaveBeenCalledOnce();
  });
});

describe("createPortalSession", () => {
  it("uses the default portal for billing management", async () => {
    await expect(createPortalSession("workspace")).resolves.toEqual({ url: "https://billing.stripe.com/test" });
    expect(mocks.portal).toHaveBeenCalledWith({ customer, return_url: "https://tackui.example/app" });
  });

  it("requires an existing subscription", async () => {
    mocks.getSubscription.mockResolvedValue(null);
    await expect(createPortalSession("workspace")).resolves.toHaveProperty("error");
    expect(mocks.portal).not.toHaveBeenCalled();
  });
});
