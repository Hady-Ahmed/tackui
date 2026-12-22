import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ getStripe: vi.fn(), retrieve: vi.fn() }));
vi.mock("./stripe", () => ({ getStripe: mocks.getStripe }));
vi.mock("@/lib/log/error", () => ({ logError: vi.fn() }));

const monthly = { interval: "month", interval_count: 1, usage_type: "licensed" };

function price(amount: number, overrides: Record<string, unknown> = {}) {
  return {
    active: true,
    billing_scheme: "per_unit",
    currency: "usd",
    recurring: monthly,
    transform_quantity: null,
    unit_amount: amount,
    ...overrides,
  };
}

describe("getPlanPriceLabels", () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.retrieve.mockReset().mockImplementation(async (id) =>
      price(id === "price_team" ? 1200 : 1000),
    );
    mocks.getStripe.mockReset().mockReturnValue({ prices: { retrieve: mocks.retrieve } });
    vi.stubEnv("STRIPE_PRICE_PRO", "price_pro");
    vi.stubEnv("STRIPE_PRICE_TEAM", "price_team");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("uses the current Checkout IDs to show Pro and per-seat Team prices", async () => {
    vi.stubEnv("STRIPE_LEGACY_PRICE_PRO_IDS", "price_old_pro");
    const { getPlanPriceLabels } = await import("./prices");

    expect(await getPlanPriceLabels()).toEqual({ pro: "$10/mo", team: "$12/seat/mo" });
    expect(mocks.retrieve.mock.calls.map(([id]) => id)).toEqual(["price_pro", "price_team"]);
  });

  it("shares concurrent reads, expires the cache, and refreshes after a configured Price changes", async () => {
    vi.useFakeTimers();
    const { getPlanPriceLabels } = await import("./prices");

    await Promise.all([getPlanPriceLabels(), getPlanPriceLabels()]);
    expect(mocks.retrieve).toHaveBeenCalledTimes(2);

    vi.stubEnv("STRIPE_PRICE_PRO", "price_new_pro");
    mocks.retrieve.mockResolvedValueOnce(price(1400));
    expect(await getPlanPriceLabels()).toEqual({ pro: "$14/mo", team: "$12/seat/mo" });
    expect(mocks.retrieve.mock.calls.at(-1)?.[0]).toBe("price_new_pro");
    expect(mocks.retrieve).toHaveBeenCalledTimes(3);

    vi.setSystemTime(Date.now() + 60_001);
    mocks.retrieve.mockRejectedValueOnce(new Error("Stripe unavailable"));
    expect(await getPlanPriceLabels()).toEqual({ pro: null, team: "$12/seat/mo" });
    expect(mocks.retrieve).toHaveBeenCalledTimes(5);
  });

  it("returns no display price when the ID is missing or Stripe returns an unsuitable price", async () => {
    vi.stubEnv("STRIPE_PRICE_PRO", undefined);
    mocks.retrieve.mockResolvedValueOnce(price(1200, { active: false }));
    const { getPlanPriceLabels } = await import("./prices");

    expect(await getPlanPriceLabels()).toEqual({ pro: null, team: null });
    expect(mocks.retrieve.mock.calls.map(([id]) => id)).toEqual(["price_team"]);
  });

  it("formats the configured currency and recurring period", async () => {
    mocks.retrieve
      .mockResolvedValueOnce(price(1500, { currency: "jpy" }))
      .mockResolvedValueOnce(price(120500, {
        currency: "cad",
        recurring: { ...monthly, interval: "year", interval_count: 2 },
      }));
    const { getPlanPriceLabels } = await import("./prices");

    expect(await getPlanPriceLabels()).toEqual({ pro: "¥1,500/mo", team: "CA$1,205/seat/2 years" });
  });

  it("does not query Stripe with billing disabled", async () => {
    mocks.getStripe.mockReturnValue(null);
    const { getPlanPriceLabels } = await import("./prices");

    expect(await getPlanPriceLabels()).toEqual({ pro: null, team: null });
    expect(mocks.retrieve).not.toHaveBeenCalled();
  });
});
