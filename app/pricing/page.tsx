import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { BILLING_ENABLED } from "@/lib/config/saas";
import { getPlanLimits } from "@/lib/billing/plans";
import { getPlanPriceLabels, type PlanPriceLabels } from "@/lib/billing/prices";
import { MarketingLayout } from "@/components/marketing-layout";
import { getCurrentUser } from "@/lib/auth/context";
import { DemoIcon } from "@/components/demo/demo-icon";
import styles from "@/components/marketing.module.css";

/**
 * Pricing page — SaaS mode only. Self-host deployments redirect to `/app`.
 *
 * Lists the Free / Pro / Team tiers with their feature gates. Copy leads
 * with outcomes (not limits): the tier names what you get, the catalog
 * usage limits surface where they're actually encountered — the run 402
 * and the rolling-window footnote below (see the usage-limit copy policy
 * in docs/catalog.md).
 *
 * Paid amounts are read from the configured Checkout Prices. The account
 * menu handles purchases and billing management after sign-in.
 */
const TIERS: { id: "free" | keyof PlanPriceLabels; tagline: string; features: string[] }[] = [
  {
    id: "free",
    tagline: "Try it out. See what agents can actually do.",
    features: [
      "Run any agent from the catalog",
      "Daily usage limits on catalog agents (enough to get a feel)",
      "Connect up to 3 agents, including your own and agents from the catalog",
      "1 agent running at a time",
      "Standard rate limits",
    ],
  },
  {
    id: "pro",
    tagline: "For when one agent isn't enough.",
    features: [
      "Much higher usage on every catalog agent",
      "Unlimited agents",
      "3 agents running at a time",
      "Higher rate limits",
      "Priority support",
    ],
  },
  {
    id: "team",
    tagline: "For teams running agents together.",
    features: [
      "Everything in Pro, for every seat",
      "Shared workspace with invites",
      "5 agents running at a time",
      "Per-seat billing",
    ],
  },
];

// Force request-time rendering — BILLING_ENABLED is a runtime env var.
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Pricing | TackUI",
  description:
    "Run real AI agents in your browser. Start free with no setup required.",
};

export default async function PricingPage() {
  if (!BILLING_ENABLED) redirect("/app");

  const [user, prices] = await Promise.all([getCurrentUser(), getPlanPriceLabels()]);

  return (
    <MarketingLayout path="/pricing" signedIn={Boolean(user)}>
      <header className={styles.pageIntro}>
        <h1 className={styles.pageTitle}>Run real AI agents in your browser.</h1>
        <p>Start free with no setup required.</p>
      </header>

      <div className={`${styles.cardGrid} ${styles.planGrid}`}>
        {TIERS.map((tier) => {
          const limits = getPlanLimits(tier.id);
          const isFree = tier.id === "free";
          const featured = tier.id === "pro";
          // Plan management lives in the account menu after sign-in.
          const label = user ? "Go to app" : isFree ? "Sign up free" : "Sign in to upgrade";
          const href = user ? "/app" : isFree ? "/signup" : "/login?redirect=/app";
          return (
            <section
              key={tier.id}
              aria-labelledby={`plan-${tier.id}`}
              className={`${styles.card} ${featured ? styles.planFeatured : ""}`}
            >
              <h2 id={`plan-${tier.id}`} className={styles.cardTitle}>{limits.label}</h2>
              <p className={styles.planPrice}>
                {tier.id === "free" ? "$0" : prices[tier.id] ?? "See price at checkout"}
              </p>
              <p className={`mt-2 text-sm ${styles.muted}`}>{tier.tagline}</p>
              <ul className={`space-y-2 text-sm ${styles.planFeatures}`}>
                {tier.features.map((feature) => (
                  <li key={feature} className="flex items-start gap-2">
                    <DemoIcon name="check" className={`mt-0.5 size-4 shrink-0 ${styles.planCheck}`} />
                    <span>{feature}</span>
                  </li>
                ))}
              </ul>
              <div className={styles.cardAction}>
                <Link href={href} className={`w-full text-center ${featured ? styles.primaryAction : styles.secondaryAction}`}>
                  {label}
                </Link>
              </div>
            </section>
          );
        })}
      </div>

      <div className={`mt-8 max-w-[68ch] space-y-3 text-sm ${styles.muted}`}>
        <p>
          Catalog usage allowances reset on a rolling 24-hour window for each
          agent. These limits apply only to agents from the catalog.
        </p>
        <p>
          Prefer to host it yourself?{" "}
          <a
            href="https://github.com/Hady-Ahmed/tackui"
            target="_blank"
            rel="noreferrer"
            className={styles.textLink}
          >
            TackUI is source available (Elastic License 2.0)
          </a>.
          Self-hosted deployments have no plan limits.
        </p>
      </div>
    </MarketingLayout>
  );
}
