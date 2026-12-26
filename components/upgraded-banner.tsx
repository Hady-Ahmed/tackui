"use client";

import { useEffect, useRef, useState } from "react";
import { refreshBilling } from "@/lib/billing/use-billing";
import { refreshOrgs, type OrgMembership } from "@/lib/billing/use-orgs";
import { NoticeSlot } from "@/components/notice-stack";

type Checkout = { plan: "pro" | "team"; workspaceId: string | null };
const CHECK_INTERVAL_MS = 2_000;
const CHECK_TIMEOUT_MS = 30_000;

export function UpgradedBanner() {
  const [checkout, setCheckout] = useState<Checkout | null>(null);
  const [confirmed, setConfirmed] = useState<{ org: OrgMembership; isActive: boolean } | null>(null);
  const [checking, setChecking] = useState(true);
  const [attempt, setAttempt] = useState(0);

  // Read the return parameters after hydration.
  const readCheckout = useRef(() => {
    const params = new URLSearchParams(window.location.search);
    const plan = params.get("upgraded");
    if (plan === "pro" || plan === "team") {
      setCheckout({ plan, workspaceId: params.get("workspace") });
    }
  });
  useEffect(() => { readCheckout.current(); }, []);

  useEffect(() => {
    if (!checkout) return;
    const { plan } = checkout;
    // Checkout sessions created before workspace tracking return just the plan.
    let workspaceId = checkout.workspaceId;
    let done = false;
    let nextCheck: ReturnType<typeof setTimeout> | undefined;
    const timeout = setTimeout(() => {
      done = true;
      clearTimeout(nextCheck);
      setChecking(false);
    }, CHECK_TIMEOUT_MS);

    async function check() {
      const workspaces = await refreshOrgs();
      if (done) return;
      workspaceId ??= workspaces?.activeOrgId || null;
      const org = workspaces?.orgs.find((workspace) => workspace.id === workspaceId);
      if (org?.plan === plan) {
        clearTimeout(timeout);
        const isActive = org.id === workspaces?.activeOrgId;
        if (isActive) void refreshBilling();
        setConfirmed({ org, isActive });
        return;
      }
      nextCheck = setTimeout(check, CHECK_INTERVAL_MS);
    }

    void check();
    return () => {
      done = true;
      clearTimeout(nextCheck);
      clearTimeout(timeout);
    };
  }, [attempt, checkout]);

  if (!checkout) return null;

  const planName = checkout.plan === "team" ? "Team" : "Pro";
  const pending = checking ? `Activating ${planName}…` : `Still waiting for ${planName} to activate`;
  let title = pending;
  if (confirmed) {
    title = confirmed.isActive
      ? checkout.plan === "team" ? "You're on Team — invites are open." : "You're on Pro."
      : `${planName} is active for ${confirmed.org.name}.`;
  }

  function dismiss() {
    const url = new URL(window.location.href);
    url.searchParams.delete("upgraded");
    url.searchParams.delete("workspace");
    window.history.replaceState({}, "", url);
    setCheckout(null);
  }

  return (
    <NoticeSlot>
      <div
        className={`pointer-events-auto rounded-lg border p-3 shadow-lg ${confirmed
          ? "border-green-200 bg-green-50 text-green-700 dark:border-green-900 dark:bg-green-950 dark:text-green-300"
          : "border-zinc-200 bg-white text-zinc-800 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-200"}`}
      >
        <div className="flex items-start gap-3">
          <div role="status" className="flex-1 text-sm">
            <p className="font-medium">{title}</p>
            {!confirmed && !checking && <p>You can keep working while billing updates.</p>}
          </div>
          {!confirmed && !checking && (
            <button
              type="button"
              onClick={() => {
                setChecking(true);
                setAttempt((value) => value + 1);
              }}
              className="shrink-0 rounded px-2 py-1 text-xs font-medium hover:bg-zinc-500/10"
            >
              Check again
            </button>
          )}
          <button
            type="button"
            onClick={dismiss}
            className="shrink-0 rounded px-2 py-1 text-xs font-medium hover:bg-zinc-500/10"
          >
            Dismiss
          </button>
        </div>
      </div>
    </NoticeSlot>
  );
}
