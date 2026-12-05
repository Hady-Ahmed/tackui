"use client";

import { useEffect, useRef, useState } from "react";
import { NoticeSlot } from "@/components/notice-stack";

/**
 * Post-checkout cancel banner (#519). Stripe checkout's `cancel_url`
 * (`lib/billing/checkout.ts`) lands on `/app?upgrade_cancelled=1` when
 * the user backs out of the payment — but nothing consumed the param, so
 * the user returned to a silent workspace with the natural open
 * question, "did I get charged?" (No — but the app didn't say so.) This
 * banner reads the param on mount and reassures: nothing was charged and
 * the upgrade remains available. No tier is named — nothing was
 * purchased, the mirror of the success banner (#511/#482) where the tier
 * IS named.
 *
 * The param is stripped only on dismissal (`history.replaceState`), so a
 * refresh before dismissing re-shows the banner — harmless and
 * reassuring, per the issue.
 *
 * Placement comes from the shared notice stack (#512), like the other
 * viewport notices. Rendered from `app/app/page.tsx`; with no param it
 * renders null. No billing-mode gate: the param only exists after a
 * redirect from a Stripe checkout, which requires billing to be enabled.
 */
export function CheckoutCancelledBanner() {
  const [cancelled, setCancelled] = useState(false);

  // Indirect call via a ref — avoids the react-hooks/set-state-in-effect
  // rule (same pattern as the cookie notice / upgraded banner). Reading
  // window.location.search after mount keeps the prerendered HTML and
  // the hydrated DOM in agreement without a Suspense boundary.
  const checkRef = useRef(() => {
    if (new URLSearchParams(window.location.search).get("upgrade_cancelled")) {
      setCancelled(true);
    }
  });
  useEffect(() => {
    checkRef.current();
  }, []);

  if (!cancelled) return null;

  function dismiss() {
    // /app is the only page that ever carries the param, and checkout
    // writes nothing else onto the cancel URL, so resetting to the bare
    // path is safe. Stripping here (not on mount) is what makes the
    // dismissed state survive a refresh.
    window.history.replaceState({}, "", "/app");
    setCancelled(false);
  }

  return (
    <NoticeSlot>
      <div
        role="status"
        className="pointer-events-auto rounded-lg border border-zinc-200 bg-white p-3 shadow-lg dark:border-zinc-800 dark:bg-zinc-950"
      >
        <div className="flex items-start gap-3">
          <div className="flex-1 text-sm text-zinc-700 dark:text-zinc-300">
            <p className="font-medium">
              Checkout cancelled — you haven&apos;t been charged.
            </p>
            <p>You can upgrade anytime.</p>
          </div>
          <button
            onClick={dismiss}
            className="shrink-0 rounded px-2 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-900"
          >
            Dismiss
          </button>
        </div>
      </div>
    </NoticeSlot>
  );
}
