import { SAAS_MODE } from "@/lib/config/saas";

/**
 * Plan definitions for the hosted SaaS offering.
 *
 * Self-host (`!SAAS_MODE`): `getPlanLimits("self-host")` returns the
 * unlimited sentinel — every check short-circuits to "allowed". Self-hosters
 * (solo or multi-user) get full capability regardless of "plan".
 *
 * SaaS plans (when `SAAS_MODE`):
 *   - free  : 3 agents, 1 concurrent run, 10 runs/min, 1 member (personal)
 *   - pro   : unlimited agents, 3 concurrent runs, 20 runs/min, 1 member
 *   - team  : unlimited agents, 5 concurrent runs, 20 runs/min, per-seat
 *
 * Dollar amounts are NOT stored here — they live in Stripe. The Stripe Price
 * IDs (from env: STRIPE_PRICE_PRO, STRIPE_PRICE_TEAM) are what the checkout
 * route sends to Stripe; Stripe renders the actual price to the customer.
 */

export type PlanId = "self-host" | "free" | "pro" | "team";

export interface PlanLimits {
  /** Max agents an org can configure. `null` = unlimited. */
  maxAgents: number | null;
  /** Max in-flight concurrent agent runs per user. */
  concurrentRuns: number;
  /** Max agent run requests per minute per user. */
  runsPerMinute: number;
  /**
   * Max platform-key agent runs per user per rolling 24h. `null` =
   * unlimited. Applies ONLY to runs where tackui does not deliver the
   * runner's own key — i.e. the platform key (mini-tier model or a
   * tool's platform fallback) serves the run. BYOK runs are exempt (they
   * cost the platform ~nothing). Enforced by the builder run gate
   * (lib/agents/run-gate.ts) via lib/ratelimit's 24h counter.
   */
  platformDailyQuota: number | null;
  /** Max org members (seats). `null` = unlimited (self-host multi-user). */
  maxMembers: number | null;
  /** Can the user create additional orgs (team workspaces)? */
  canCreateOrg: boolean;
  /** Pretty name for UI badges. */
  label: string;
}

/** Sentinel: unlimited everything. Returned for self-host deployments. */
const SELF_HOST_LIMITS: PlanLimits = {
  maxAgents: null,
  concurrentRuns: 3,
  runsPerMinute: 20,
  // The self-hoster pays the platform key bill themselves — no cap.
  platformDailyQuota: null,
  maxMembers: null,
  canCreateOrg: true,
  label: "Self-hosted",
};

const PLAN_LIMITS: Record<Exclude<PlanId, "self-host">, PlanLimits> = {
  free: {
    maxAgents: 3,
    concurrentRuns: 1,
    runsPerMinute: 10,
    platformDailyQuota: 50,
    maxMembers: 1,
    canCreateOrg: false,
    label: "Free",
  },
  pro: {
    maxAgents: null,
    concurrentRuns: 3,
    runsPerMinute: 20,
    platformDailyQuota: 2000,
    maxMembers: 1,
    canCreateOrg: false,
    label: "Pro",
  },
  team: {
    maxAgents: null,
    concurrentRuns: 5,
    runsPerMinute: 20,
    platformDailyQuota: 2000,
    maxMembers: null, // governed by subscription.seats (per-seat billing)
    canCreateOrg: true,
    label: "Team",
  },
};

/**
 * The limits that apply to the given plan id. Self-host always returns the
 * unlimited sentinel — self-hosters are never plan-limited regardless of
 * how this function is called.
 */
export function getPlanLimits(plan: PlanId): PlanLimits {
  if (plan === "self-host") return SELF_HOST_LIMITS;
  return PLAN_LIMITS[plan];
}

/**
 * Default plan for an org with no subscription row (SaaS: free;
 * self-host: self-host). Used by the subscription store + enforcement
 * layer as the fallback when no row exists yet.
 *
 * Keyed on SAAS_MODE, NOT BILLING_ENABLED: the question that decides the
 * posture is "am I the hosted multi-tenant product?", not "is Stripe
 * switched on?". A SaaS deploy where Stripe is not (yet) wired — or whose
 * Stripe env vars are lost — must fall back to the RESTRICTED default
 * (free); returning the self-host sentinel there would hand every org
 * unlimited limits and pro-tier features. BILLING_ENABLED only gates
 * whether paid plans can be CHECKED OUT, never whether limits apply.
 */
export function defaultPlan(): PlanId {
  return SAAS_MODE ? "free" : "self-host";
}

/** Map current and grandfathered Stripe Price IDs to the subscribed plan. */
export function planIdFromPriceId(priceId: string | null | undefined): PlanId {
  // Guard empty price ids first — an unset price must never match an unset
  // env var (`undefined === undefined` would otherwise wrongly return "team").
  if (!priceId) return "free";
  if (priceId === process.env.STRIPE_PRICE_TEAM) return "team";
  if (priceId === process.env.STRIPE_PRICE_PRO) return "pro";

  const legacyPro = isLegacyPrice(priceId, process.env.STRIPE_LEGACY_PRICE_PRO_IDS);
  const legacyTeam = isLegacyPrice(priceId, process.env.STRIPE_LEGACY_PRICE_TEAM_IDS);
  if (legacyPro === legacyTeam) return "free";
  return legacyPro ? "pro" : "team";
}

function isLegacyPrice(priceId: string, ids: string | undefined): boolean {
  return ids?.split(",").some((id) => id.trim() === priceId) ?? false;
}

/**
 * The Stripe Price ID to send to Checkout for the given paid plan.
 * Returns `null` for free / self-host (no checkout session) and when the
 * env var is missing (misconfiguration — the checkout route surfaces a
 * 500 rather than silently sending a null price to Stripe).
 */
export function priceIdForPlan(plan: "pro" | "team"): string | null {
  if (plan === "team") return process.env.STRIPE_PRICE_TEAM ?? null;
  if (plan === "pro") return process.env.STRIPE_PRICE_PRO ?? null;
  return null;
}

/** All SaaS plans, for the pricing page / landing. */
export const SAAS_PLANS: { id: PlanId; priceId: string | null }[] = [
  { id: "free", priceId: null },
  { id: "pro", priceId: process.env.STRIPE_PRICE_PRO ?? null },
  { id: "team", priceId: process.env.STRIPE_PRICE_TEAM ?? null },
];

/**
 * Plan rank for catalog `requiredPlan` comparisons. "self-host" outranks
 * everything (it's the unlimited sentinel). Lives here (not in the
 * enforcement layer) because the client-side catalog UI needs the same
 * comparison and plans.ts is client-safe (no DB imports).
 */
function planRank(plan: PlanId): number {
  switch (plan) {
    case "team":
      return 3;
    case "pro":
      return 2;
    case "free":
      return 1;
    default:
      return 99; // self-host
  }
}

/**
 * Whether an org's plan satisfies a catalog template's requiredPlan
 * gate. Shared by the server enforcement (install + run gates) and the
 * client catalog UI (lock badges) so the two can't drift.
 */
export function planSatisfies(plan: PlanId, required: "pro" | "team"): boolean {
  return planRank(plan) >= planRank(required);
}
