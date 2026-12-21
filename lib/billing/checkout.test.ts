import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCheckoutSession, createPortalSession } from "./checkout";

const mocks = vi.hoisted(() => ({
  checkout: vi.fn(),
  portal: vi.fn(),
  retrieve: vi.fn(),
  getSubscription: vi.fn(),
}));

vi.mock("./stripe", () => ({
  getStripe: () => ({
    checkout: { sessions: { create: mocks.checkout } },
    billingPortal: { sessions: { create: mocks.portal } },
    subscriptions: { retrieve: mocks.retrieve },
  }),
}));
vi.mock("./subscription-store", () => ({ getSubscription: mocks.getSubscription }));

const customer = "cus_existing";
const stored = { stripeCustomerId: customer, stripeSubscriptionId: "sub_existing" };
const pro = {
  id: stored.stripeSubscriptionId,
  status: "active",
  customer,
  metadata: { orgId: "workspace" },
  items: { data: [{ id: "si_existing", price: { id: "price_pro" } }] },
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("BETTER_AUTH_URL", "https://tackui.example");
  vi.stubEnv("STRIPE_PRICE_PRO", "price_pro");
  vi.stubEnv("STRIPE_PRICE_TEAM", "price_team");
  vi.stubEnv("STRIPE_PORTAL_UPGRADE_CONFIGURATION_ID", "bpc_dedicated");
  mocks.checkout.mockResolvedValue({ url: "https://checkout.stripe.com/test" });
  mocks.portal.mockResolvedValue({ url: "https://billing.stripe.com/test" });
  mocks.getSubscription.mockResolvedValue(stored);
  mocks.retrieve.mockResolvedValue(pro);
});

afterEach(() => vi.unstubAllEnvs());

describe("createCheckoutSession", () => {
  it("opens Checkout for a workspace without a subscription", async () => {
    mocks.getSubscription.mockResolvedValue(null);
    await expect(createCheckoutSession("workspace", "team", { customerEmail: "test@example.com", seats: 3 }))
      .resolves.toEqual({ url: "https://checkout.stripe.com/test" });
    expect(mocks.checkout).toHaveBeenCalledWith(expect.objectContaining({
      customer_email: "test@example.com",
      line_items: [{ price: "price_team", quantity: 3 }],
      subscription_data: { metadata: { orgId: "workspace" } },
    }));
    expect(mocks.portal).not.toHaveBeenCalled();
  });

  it("opens a confirmation session for the existing subscription and item", async () => {
    await expect(createCheckoutSession("workspace", "team", { customerEmail: "test@example.com", seats: 3 }))
      .resolves.toEqual({ url: "https://billing.stripe.com/test" });
    expect(mocks.retrieve).toHaveBeenCalledWith("sub_existing");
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
          redirect: { return_url: "https://tackui.example/app?upgraded=team" },
        },
      },
    });
    expect(mocks.checkout).not.toHaveBeenCalled();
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
      .resolves.toEqual({ url: "https://checkout.stripe.com/test" });
    expect(mocks.checkout).toHaveBeenCalledWith(expect.objectContaining({ customer }));
    expect(mocks.checkout.mock.calls[0][0]).not.toHaveProperty("customer_email");
    expect(mocks.portal).not.toHaveBeenCalled();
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
