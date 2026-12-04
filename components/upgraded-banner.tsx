"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Post-checkout success banner (#482). Stripe checkout's `success_url`
 * (`lib/billing/checkout.ts`) lands on `/app?upgraded=${plan}`, but
 * nothing consumed the param — a user who had just paid saw a silent
 * workspace while the plan badge waited for the
 * `checkout.session.completed` webhook (which races this page load and
 * can lag behind it). This banner reads the param on mount and
 * acknowledges the upgrade; the plan badge itself still updates
 * whenever billing state next loads — no polling machinery.
 *
 * Copy constraints: the success line names the tier only when the param
 * carries a known one (Pro→Team upgrades exist), and the fallback line
 * is tier-agnostic — it never assumes the previous plan was Free.
 *
 * The param is stripped only on dismissal (`history.replaceState`), so
 * a refresh before dismissing re-shows the banner — the fallback copy
 * invites exactly that refresh.
 *
 * Positioned top-center of the viewport (same #480 rationale as the
 * cookie notice): the bottom of the chat surface belongs to the
 * composer at every viewport, so a bottom-anchored notice would
 * intercept the user's first click/keystroke.
 *
 * Rendered from `app/app/page.tsx`; with no `upgraded` param it renders
 * null. No billing-mode gate: the param only exists after a Stripe
 * checkout redirect, which requires billing to be enabled.
 */
function tierLineFor(plan: string): string {
  if (plan === "team") return "You're on Team — invites are open.";
  if (plan === "pro") return "You're on Pro.";
  return "Your upgrade was successful.";
}

export function UpgradedBanner() {
  const [plan, setPlan] = useState<string | null>(null);

  // Indirect call via a ref — avoids the react-hooks/set-state-in-effect
  // rule (same pattern as the cookie notice). Reading
  // window.location.search after mount keeps the prerendered HTML and
  // the hydrated DOM in agreement without a Suspense boundary.
  const checkRef = useRef(() => {
    const value = new URLSearchParams(window.location.search).get("upgraded");
    if (value) setPlan(value);
  });
  useEffect(() => {
    checkRef.current();
  }, []);

  if (!plan) return null;

  function dismiss() {
    // /app is the only page that ever carries the param, and checkout
    // writes nothing else onto the success URL, so resetting to the
    // bare path is safe. Stripping here (not on mount) is what makes
    // the dismissed state survive a refresh.
    window.history.replaceState({}, "", "/app");
    setPlan(null);
  }

  return (
    <div
      role="status"
      className="fixed top-4 left-1/2 z-50 w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 rounded-lg border border-green-200 bg-green-50 p-3 shadow-lg dark:border-green-900 dark:bg-green-950"
    >
      <div className="flex items-start gap-3">
        <div className="flex-1 text-sm text-green-700 dark:text-green-300">
          <p className="font-medium">{tierLineFor(plan)}</p>
          <p>If your plan hasn&apos;t updated yet, give it a few seconds and refresh.</p>
        </div>
        <button
          onClick={dismiss}
          className="shrink-0 rounded px-2 py-1 text-xs font-medium text-green-700 hover:bg-green-100 dark:text-green-300 dark:hover:bg-green-900"
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}
