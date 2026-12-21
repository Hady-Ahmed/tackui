import { getStripe, type Stripe } from "./stripe";
import { priceIdForPlan } from "./plans";
import { getSubscription } from "./subscription-store";

type BillingSession = { url: string } | { error: string; status?: 409 | 503 };

/**
 * Stripe Checkout + Customer Portal session helpers.
 *
 * Both are auth-gated at the route layer — these functions assume the
 * caller has already verified the user owns the org they're checking out
 * for. The org id is threaded into Stripe via `metadata` so the webhook
 * handler can route events back to the right org without a DB lookup on
 * the happy path.
 */

/** Start Checkout for a new subscription, or send a Pro upgrade through the Portal. */
export async function createCheckoutSession(
  orgId: string,
  plan: "pro" | "team",
  opts: { customerEmail: string; seats?: number },
): Promise<BillingSession> {
  const stripe = getStripe();
  if (!stripe) return { error: "Billing is not configured." };
  const priceId = priceIdForPlan(plan);
  if (!priceId) {
    return { error: `No Stripe price configured for the ${plan} plan.` };
  }

  const stored = await getSubscription(orgId);
  const quantity = plan === "team" ? Math.max(2, opts.seats ?? 2) : 1;
  if (stored) {
    const subscription = await stripe.subscriptions.retrieve(stored.stripeSubscriptionId);
    const customerId = typeof subscription.customer === "string"
      ? subscription.customer
      : subscription.customer.id;
    if (customerId !== stored.stripeCustomerId ||
        (subscription.metadata.orgId && subscription.metadata.orgId !== orgId)) {
      return { error: "Could not verify this workspace's subscription. Contact support.", status: 409 };
    }
    if (subscription.status !== "canceled" && subscription.status !== "incomplete_expired") {
      return createUpgradeConfirmation(stripe, subscription, customerId, plan, priceId, quantity);
    }
  }

  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    line_items: [
      {
        price: priceId,
        // Per-seat plans (team) use quantity = seats; flat plans (pro) keep 1.
        quantity,
      },
    ],
    // Carry the org id through the redirect so the webhook can attribute
    // the checkout to the right org without guessing from the customer.
    metadata: { orgId },
    subscription_data: {
      metadata: { orgId },
    },
    ...(stored ? { customer: stored.stripeCustomerId } : { customer_email: opts.customerEmail }),
    success_url: `${process.env.BETTER_AUTH_URL}/app?upgraded=${plan}`,
    cancel_url: `${process.env.BETTER_AUTH_URL}/app?upgrade_cancelled=1`,
  });

  if (!session.url) return { error: "Stripe returned no checkout URL." };
  return { url: session.url };
}

async function createUpgradeConfirmation(
  stripe: Stripe,
  subscription: Stripe.Subscription,
  customerId: string,
  plan: "pro" | "team",
  priceId: string,
  quantity: number,
): Promise<BillingSession> {
  const [item] = subscription.items.data;
  if (plan !== "team" || (subscription.status !== "active" && subscription.status !== "trialing") ||
      subscription.items.data.length !== 1 || item?.price.id !== priceIdForPlan("pro")) {
    return {
      error: "This workspace has an existing subscription. Open Manage subscription to review its billing.",
      status: 409,
    };
  }
  const configuration = process.env.STRIPE_PORTAL_UPGRADE_CONFIGURATION_ID;
  if (!configuration) {
    return { error: "Team upgrades are temporarily unavailable. Try again later or contact support.", status: 503 };
  }
  const appUrl = `${process.env.BETTER_AUTH_URL}/app`;
  const session = await stripe.billingPortal.sessions.create({
    customer: customerId,
    configuration,
    return_url: appUrl,
    flow_data: {
      type: "subscription_update_confirm",
      subscription_update_confirm: {
        subscription: subscription.id,
        items: [{ id: item.id, price: priceId, quantity }],
      },
      after_completion: {
        type: "redirect",
        redirect: { return_url: `${appUrl}?upgraded=team` },
      },
    },
  });
  return { url: session.url };
}

/** Create a Stripe Customer Portal session for managing an existing subscription. */
export async function createPortalSession(
  orgId: string,
): Promise<{ url: string } | { error: string }> {
  const stripe = getStripe();
  if (!stripe) return { error: "Billing is not configured." };

  // Resolve the Stripe customer id from our subscriptions table. We don't
  // trust a client-supplied customer id — always look it up by org.
  const sub = await getSubscription(orgId);
  if (!sub) {
    return { error: "No active subscription to manage." };
  }

  const session = await stripe.billingPortal.sessions.create({
    customer: sub.stripeCustomerId,
    return_url: `${process.env.BETTER_AUTH_URL}/app`,
  });
  return { url: session.url };
}
