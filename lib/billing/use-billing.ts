"use client";

import { useEffect, useSyncExternalStore } from "react";

export interface BillingState {
  plan: string;
  status: string;
  seats: number;
  currentPeriodEnd: number | null;
  limits: {
    maxAgents: number | null;
    concurrentRuns: number;
    runsPerMinute: number;
    maxMembers: number | null;
    canCreateOrg: boolean;
    label: string;
  };
}

type BillingSnapshot = { billing: BillingState | null; loading: boolean; error: boolean };
const initialState: BillingSnapshot = { billing: null, loading: true, error: false };
let state = initialState;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

async function fetchBilling(): Promise<BillingState | null> {
  const res = await fetch("/api/billing/subscription", { signal: AbortSignal.timeout(15_000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("Could not load subscription");
  const data: BillingState = await res.json();
  if (!data || typeof data.plan !== "string") throw new Error("Invalid subscription response");
  return data;
}

/** Refresh subscription controls and agent gates after the checkout plan changes. */
export function refreshBilling(): Promise<void> {
  const update = (next: BillingSnapshot) => {
    if (inflight !== request) return;
    inflight = null;
    state = next;
    for (const listener of listeners) listener();
  };
  const request = fetchBilling().then(
    (billing) => update({ billing, loading: false, error: false }),
    () => update({ billing: state.billing, loading: false, error: true }),
  );
  inflight = request;
  return request;
}

/** Share the active workspace's subscription and limits across the page. */
export function useBilling(): BillingSnapshot {
  const snapshot = useSyncExternalStore(subscribe, () => state, () => initialState);
  useEffect(() => {
    if (!state.billing && !inflight) void refreshBilling();
  }, []);
  return snapshot;
}
