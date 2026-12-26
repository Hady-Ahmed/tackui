import { randomUUID } from "node:crypto";
import { withKeyedLock } from "@/lib/db/keyed-lock";
import { getStripe, type Stripe } from "./stripe";
import { planIdFromPriceId, priceIdForPlan } from "./plans";
import { getSubscription } from "./subscription-store";
import { getCheckoutAttempt, recordCheckoutSession, reserveCheckoutAttempt } from "./checkout-attempt-store";

type BillingSession = { url: string } | { error: string; status?: 409 | 503 };
type PaidPlan = "pro" | "team";
const stripeRequest = { timeout: 8_000, maxNetworkRetries: 0 };
// Stripe can prune idempotency keys after 24 hours. An unknown outcome must
// never turn into a new charge because a key aged out or the app was restored.
const safeReplayMs = 23 * 60 * 60 * 1000;
const existingSubscription: BillingSession = {
  error: "This workspace has an existing subscription. Open Manage subscription to review its billing.",
  status: 409,
};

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
  plan: PaidPlan,
  opts: { customerEmail: string; seats?: number },
): Promise<BillingSession> {
  const stripe = getStripe();
  if (!stripe) return { error: "Billing is not configured." };
  const priceId = priceIdForPlan(plan);
  if (!priceId) {
    return { error: `No Stripe price configured for the ${plan} plan.` };
  }

  const quantity = plan === "team" ? Math.max(2, opts.seats ?? 2) : 1;
  return withKeyedLock(`checkout:${orgId}`, () =>
    openCheckout(stripe, orgId, plan, priceId, quantity, opts.customerEmail));
}

async function openCheckout(
  stripe: Stripe,
  orgId: string,
  plan: PaidPlan,
  priceId: string,
  quantity: number,
  customerEmail: string,
): Promise<BillingSession> {
  const stored = await getSubscription(orgId);
  let customer = stored?.stripeCustomerId;
  let incomplete: Stripe.Subscription | undefined;
  if (stored) {
    const subscription = await stripe.subscriptions.retrieve(stored.stripeSubscriptionId, {}, stripeRequest);
    const customerId = typeof subscription.customer === "string"
      ? subscription.customer
      : subscription.customer.id;
    if (customerId !== stored.stripeCustomerId ||
        (subscription.metadata.orgId && subscription.metadata.orgId !== orgId)) {
      return { error: "Could not verify this workspace's subscription. Contact support.", status: 409 };
    }
    if (subscription.status === "incomplete") {
      incomplete = subscription;
    } else if (!ended(subscription)) {
      return createUpgradeConfirmation(stripe, subscription, customerId, orgId, plan, priceId, quantity);
    }
  }

  // The in-process lock reduces simultaneous requests to Stripe. The
  // database reservation and Stripe idempotency key protect across replicas.
  let attempt = await getCheckoutAttempt(orgId);
  for (let retry = 0; retry < 4; retry++) {
    if (incomplete && incomplete.metadata.checkoutAttemptId !== attempt?.attempt_id) {
      return existingSubscription;
    }
    if (attempt) {
      let sessionId = attempt.stripe_session_id;
      if (!sessionId) {
        if (Date.now() - attempt.created_at.getTime() >= safeReplayMs) {
          return { error: "We couldn't verify the previous checkout. Contact support before trying again.", status: 503 };
        }
        const created = await stripe.checkout.sessions.create(attempt.params, {
          ...stripeRequest,
          maxNetworkRetries: 1,
          idempotencyKey: `tackui-checkout-${attempt.attempt_id}`,
        });
        sessionId = created.id;
        await recordCheckoutSession(orgId, attempt.attempt_id, sessionId);
      }
      // An idempotent create can replay the original response after the
      // session has been paid or expired. Always ask Stripe for current state.
      let session: Stripe.Checkout.Session = await stripe.checkout.sessions.retrieve(sessionId, {}, stripeRequest);
      if (session.client_reference_id !== attempt.attempt_id || session.metadata?.orgId !== orgId) {
        return { error: "We couldn't verify this workspace's checkout. Contact support.", status: 409 };
      }
      if (session.status === "open") {
        const [item] = attempt.params.line_items ?? [];
        if (item?.price === priceId && item.quantity === quantity && session.url) {
          return { url: session.url };
        }
        if (incomplete) {
          return { error: "Finish the original checkout or open Manage subscription before changing plans.", status: 409 };
        }
        session = await expireCheckout(stripe, session);
      }
      if (session.status === "complete") {
        const subscription = typeof session.subscription === "string"
          ? await stripe.subscriptions.retrieve(session.subscription, {}, stripeRequest)
          : session.subscription;
        if (!subscription || !ended(subscription)) {
          return {
            error: "Stripe received this checkout. Refresh to check the workspace plan or use Manage subscription.",
            status: 409,
          };
        }
        customer = typeof session.customer === "string" ? session.customer : session.customer?.id ?? customer;
      } else if (session.status !== "expired") {
        return { error: "Stripe hasn't confirmed this checkout's status. Please try again.", status: 503 };
      }
    }
    if (incomplete) return existingSubscription;

    const attemptId = randomUUID();
    const reserved = await reserveCheckoutAttempt(orgId, attemptId, {
      mode: "subscription",
      line_items: [{ price: priceId, quantity }],
      client_reference_id: attemptId,
      integration_identifier: "tackui-workspace-uvpzktrq",
      metadata: { orgId },
      subscription_data: { metadata: { orgId, checkoutAttemptId: attemptId } },
      ...(customer ? { customer } : { customer_email: customerEmail }),
      success_url: checkoutReturnUrl(plan, orgId),
      cancel_url: `${process.env.BETTER_AUTH_URL}/app?upgrade_cancelled=1`,
    }, attempt?.attempt_id ?? null);
    attempt = reserved ?? await getCheckoutAttempt(orgId);
  }
  return { error: "Checkout was updated in another request. Please try again.", status: 503 };
}

function checkoutReturnUrl(plan: PaidPlan, orgId: string): string {
  const params = new URLSearchParams({ upgraded: plan, workspace: orgId });
  return `${process.env.BETTER_AUTH_URL}/app?${params}`;
}

function ended(subscription: Stripe.Subscription): boolean {
  return subscription.status === "canceled" || subscription.status === "incomplete_expired";
}

async function expireCheckout(stripe: Stripe, session: Stripe.Checkout.Session): Promise<Stripe.Checkout.Session> {
  try {
    return await stripe.checkout.sessions.expire(session.id, {}, stripeRequest);
  } catch (error) {
    // The other tab may have paid while this request was expiring its URL.
    const current = await stripe.checkout.sessions.retrieve(session.id, {}, stripeRequest);
    if (current.status === "open") throw error;
    return current;
  }
}

async function createUpgradeConfirmation(
  stripe: Stripe,
  subscription: Stripe.Subscription,
  customerId: string,
  orgId: string,
  plan: PaidPlan,
  priceId: string,
  quantity: number,
): Promise<BillingSession> {
  const [item] = subscription.items.data;
  if (plan !== "team" || (subscription.status !== "active" && subscription.status !== "trialing") ||
      subscription.items.data.length !== 1 || planIdFromPriceId(item?.price.id) !== "pro") {
    return existingSubscription;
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
        redirect: { return_url: checkoutReturnUrl(plan, orgId) },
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
