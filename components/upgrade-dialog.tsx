"use client";

import { useEffect, useRef, useState } from "react";
import type { PlanPriceLabels } from "@/lib/billing/prices";
import { refreshBilling, useBilling } from "@/lib/billing/use-billing";
import { useOrgs } from "@/lib/billing/use-orgs";
import { ModalShell } from "@/components/modal-shell";
import { useDialogFocus } from "@/components/use-dialog-focus";

/**
 * Upgrade dialog — lets a user start a Stripe Checkout session for a paid
 * plan. Opens from the workspace switcher and in-app upgrade prompts.
 *
 * Shows the Pro + Team options. The user's current plan is marked as
 * "current" (greyed). Pro→ checkout with quantity 1; Team → checkout with
 * a seats input (defaults to 2, min 2 — Team is the collaboration tier,
 * so it starts at the owner + 1 invitee). On success the browser is sent
 * to the Stripe-hosted Checkout URL; the webhook then upserts the
 * subscription row and the workspace's plan label updates on next load.
 *
 * Callers show the upgrade action when billing is configured.
 *
 * The `open` prop gates a mount, not a visibility flag: the wrapper
 * renders the body only while open, so the dialog's lifetime is exactly
 * the open — the lifecycle the shared useDialogFocus contract (#503) is
 * built on (capture the trigger at open, restore it at close, one trap
 * per mounted dialog) — and every open starts from fresh state (#539).
 *
 * Focus (#539): role="dialog" + aria-modal named by the aria-label,
 * opens on Cancel — the safe action. The pane's other buttons are
 * committed actions (a checkout navigates away to Stripe), so
 * Enter-on-open must not be able to fire one, mirroring the confirm
 * convention; the seats field sits mid-pane in the Team card. Tab
 * trapped inside, restore on close. Dismissal (#563): backdrop click,
 * Escape and Cancel all close; Escape and the backdrop lock while a
 * checkout round-trip is in flight (the #527 idiom). A checkout that
 * resolves after the user dismissed the dialog is ignored — the redirect
 * is gated on the body still being mounted, so no late navigation
 * surprises the user (#578).
 */
export function UpgradeDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  if (!open) return null;
  return <UpgradeDialogBody onClose={onClose} />;
}

function UpgradeDialogBody({ onClose }: { onClose: () => void }) {
  const { billing, error: billingError } = useBilling();
  const { orgs, activeOrgId } = useOrgs();
  const activeOrgName = orgs.find((o) => o.id === activeOrgId)?.name ?? "this workspace";
  const [seats, setSeats] = useState(2);
  const [submitting, setSubmitting] = useState<null | "pro" | "team">(null);
  const [error, setError] = useState<string | null>(null);
  const [prices, setPrices] = useState<PlanPriceLabels | null>(null);

  useEffect(() => {
    const request = new AbortController();
    fetch("/api/billing/prices", { signal: request.signal })
      .then(async (response): Promise<PlanPriceLabels | null> => response.ok ? response.json() : null)
      .catch(() => null)
      .then((labels) => {
        if (!request.signal.aborted) setPrices(labels ?? { pro: null, team: null });
      });
    return () => request.abort();
  }, []);

  const panelRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useDialogFocus(panelRef, { initialFocus: () => cancelRef.current });

  // The checkout round-trip survives a dismissal (Cancel always closes),
  // but its completion must not navigate once the body is gone (#578).
  // The body is open-gated, so unmount is the dismissal signal.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Escape = the backdrop's dismissal (#563, the #527 idiom): `onClose`
  // gated on the same busy flag the overlay's onClick reads — the
  // listener detaches while the checkout round-trip is in flight,
  // mirroring the backdrop's `busy ? undefined : onClose`. The focus
  // hook owns only Tab (it ignores every other key), so this window
  // listener composes with the trap rather than fighting it.
  const busy = submitting !== null;
  useEffect(() => {
    if (busy) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const currentPlan = billing?.plan ?? "free";

  async function checkout(plan: "pro" | "team") {
    if (!activeOrgId || submitting || billingError) return;
    setSubmitting(plan);
    setError(null);
    try {
      const res = await fetch("/api/billing/checkout", {
        method: "POST",
        signal: AbortSignal.timeout(20_000),
        headers: { "Content-Type": "application/json", "X-Workspace-Id": activeOrgId },
        body: JSON.stringify(
          plan === "team" ? { plan, seats: Math.max(2, seats) } : { plan },
        ),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Failed to start checkout");
        return;
      }
      // Hard redirect to Stripe-hosted Checkout — only if the dialog is
      // still open; a dismissed checkout leaves the page where it was
      // (#578).
      if (typeof data.url !== "string" || !data.url) {
        setError("Checkout didn’t open. Try again to continue to payment.");
        return;
      }
      if (mounted.current) window.location.assign(data.url);
    } catch {
      setError("Couldn’t open checkout. Try again to continue to payment.");
    } finally {
      if (mounted.current) setSubmitting(null);
    }
  }

  const tiers: { id: "pro" | "team"; name: string; features: string[] }[] = [
    {
      id: "pro",
      name: "Pro",
      features: [
        "Much higher usage on every catalog agent",
        "Unlimited agents",
        "3 agents running at a time",
        "Priority support",
      ],
    },
    {
      id: "team",
      name: "Team",
      features: [
        "Everything in Pro, for every seat",
        "5 agents running at a time",
        "Team workspaces + invites",
        "Per-seat billing",
      ],
    },
  ];

  return (
    <ModalShell
      label="Upgrade plan"
      panelRef={panelRef}
      panelClassName="w-full max-w-md"
      onDismiss={busy ? undefined : onClose}
    >
      <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">
        Upgrade plan
      </h2>
      <p className="mt-1 text-sm text-zinc-500">
        {"You're upgrading "}<span className="font-medium text-zinc-700 dark:text-zinc-300">{activeOrgName}</span> (currently on the {billing?.limits?.label ?? currentPlan} plan).
      </p>
      {currentPlan === "pro" && (
        <p className="mt-2 text-sm text-zinc-500">
          Stripe will show the price and any prorated charge before you confirm the change to your subscription.
        </p>
      )}

      {billingError && (
        <p role="alert" className="mt-4 text-sm text-red-700 dark:text-red-300">
          Couldn’t check your workspace’s subscription.{" "}
          <button type="button" className="font-medium underline" onClick={() => void refreshBilling()}>Try again</button>
        </p>
      )}

      {error && (
        <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
          {error}
        </div>
      )}

      <div className="mt-4 space-y-3">
        {tiers.map((tier) => {
          const isCurrent = currentPlan === tier.id;
          return (
            <div
              key={tier.id}
              className={`rounded-lg border p-4 ${
                isCurrent
                  ? "border-zinc-200 opacity-60 dark:border-zinc-800"
                  : "border-zinc-200 dark:border-zinc-800"
              }`}
            >
              <div className="flex items-center justify-between">
                <div>
                  <p className="font-medium text-zinc-900 dark:text-zinc-50">{tier.name}</p>
                  {!isCurrent && (
                    <p className="text-xs text-zinc-500">
                      {prices === null ? "Loading price…" : prices[tier.id] ?? "See price at checkout"}
                    </p>
                  )}
                </div>
                {isCurrent ? (
                  <span className="text-xs font-medium text-zinc-500">Current</span>
                ) : (
                  <button
                    onClick={() => checkout(tier.id)}
                    disabled={!activeOrgId || submitting !== null || billingError}
                    className="rounded-lg bg-blue-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
                  >
                    {submitting === tier.id ? "Redirecting…" : `Upgrade to ${tier.name}`}
                  </button>
                )}
              </div>
              {tier.id === "team" && !isCurrent && (
                <div>
                  <div className="mt-3 flex items-center gap-2 text-sm">
                    <label className="text-zinc-600 dark:text-zinc-400" htmlFor="seats">
                      Seats
                    </label>
                    <input
                      id="seats"
                      type="number"
                      min={2}
                      max={1000}
                      value={seats}
                      onChange={(e) => setSeats(Math.max(2, Number(e.target.value) || 2))}
                      className="w-20 rounded border border-zinc-300 px-2 py-1 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                    />
                    <span className="text-xs text-zinc-500">
                      Starts at 2 (you + 1 collaborator). Add more later in the customer portal.
                    </span>
                  </div>
                  <p className="mt-2 rounded bg-blue-50 px-2 py-1.5 text-xs text-blue-700 dark:bg-blue-950 dark:text-blue-300">
                    Tip: Team workspaces are for collaboration. If this is your personal workspace, consider creating a new team workspace first (via the workspace switcher) so your personal and team spaces stay separate.
                  </p>
                </div>
              )}
              <ul className="mt-3 space-y-1 text-xs text-zinc-600 dark:text-zinc-400">
                {tier.features.map((f) => (
                  <li key={f} className="flex items-start gap-1.5">
                    <span className="text-blue-600 dark:text-blue-400">✓</span>
                    <span>{f}</span>
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>

      <div className="mt-5 flex justify-end">
        <button
          type="button"
          ref={cancelRef}
          onClick={onClose}
          className="rounded-lg border border-zinc-300 px-3 py-2 text-sm font-medium text-zinc-700 dark:border-zinc-700 dark:text-zinc-300"
        >
          Cancel
        </button>
      </div>
    </ModalShell>
  );
}
