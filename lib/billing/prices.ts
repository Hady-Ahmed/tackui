import { logError } from "@/lib/log/error";
import { priceIdForPlan } from "./plans";
import { getStripe, type Stripe } from "./stripe";

export type PlanPriceLabels = Record<"pro" | "team", string | null>;
type PaidPlan = keyof PlanPriceLabels;

const PRICE_TTL_MS = 60_000;
const intervalLabels = new Map([
  ["day", "day"], ["week", "wk"], ["month", "mo"], ["year", "yr"],
]);
const prices: Partial<Record<PaidPlan, {
  id: string;
  expiresAt: number;
  label: Promise<string | null>;
}>> = {};

/** The advertised offers for new purchases, shared by the page and dialog. */
export async function getPlanPriceLabels(): Promise<PlanPriceLabels> {
  const stripe = getStripe();
  if (!stripe) return { pro: null, team: null };

  const [pro, team] = await Promise.all([
    getPriceLabel(stripe, "pro"),
    getPriceLabel(stripe, "team"),
  ]);
  return { pro, team };
}

function getPriceLabel(stripe: Stripe, plan: PaidPlan): Promise<string | null> | null {
  const id = priceIdForPlan(plan);
  if (!id) return null;

  const now = Date.now();
  const cached = prices[plan];
  if (cached?.id === id && cached.expiresAt > now) return cached.label;

  const label = stripe.prices.retrieve(id, {}, { timeout: 3_000, maxNetworkRetries: 0 })
    .then((price) => formatPrice(price, plan))
    .catch((error: unknown) => {
      logError("[billing] could not load checkout price", error);
      return null;
    });
  prices[plan] = { id, expiresAt: now + PRICE_TTL_MS, label };
  return label;
}

function formatPrice(price: Stripe.Price, plan: PaidPlan): string | null {
  const { recurring, unit_amount: amount, currency } = price;
  if (!price.active || amount === null || recurring?.usage_type !== "licensed" ||
      price.billing_scheme !== "per_unit" || price.transform_quantity) {
    return null;
  }
  if (price.unit_amount_decimal && Number(price.unit_amount_decimal) !== amount) return null;
  const shortInterval = intervalLabels.get(recurring.interval);
  if (!shortInterval) return null;

  const formatter = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    trailingZeroDisplay: "stripIfInteger",
  });
  const fractionDigits = formatter.resolvedOptions().maximumFractionDigits ?? 2;
  // Stripe represents ISK and UGX charges using two decimal places for compatibility.
  const exponent = currency === "isk" || currency === "ugx" ? 2 : fractionDigits;
  const formattedAmount = formatter.format(amount / 10 ** exponent);
  const interval = recurring.interval_count === 1
    ? shortInterval
    : `${recurring.interval_count} ${recurring.interval}s`;
  const unit = plan === "team" ? "/seat" : "";
  return `${formattedAmount}${unit}/${interval}`;
}
