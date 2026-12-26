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

const initialState: { billing: BillingState | null; loading: boolean } = { billing: null, loading: true };
let state = initialState;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

async function fetchBilling(): Promise<BillingState | null> {
  try {
    const res = await fetch("/api/billing/subscription");
    // 404 = billing not configured (self-host / SaaS-without-Stripe).
    return res.ok ? (await res.json()) as BillingState : null;
  } catch {
    return null;
  }
}

/** Refresh subscription controls and agent gates after the checkout plan changes. */
export function refreshBilling(): Promise<void> {
  const request = fetchBilling().then((billing) => {
    if (inflight !== request) return;
    inflight = null;
    state = { billing: billing ?? state.billing, loading: false };
    for (const listener of listeners) listener();
  });
  inflight = request;
  return request;
}

/** Share the active workspace's subscription and limits across the page. */
export function useBilling(): { billing: BillingState | null; loading: boolean } {
  const snapshot = useSyncExternalStore(subscribe, () => state, () => initialState);
  useEffect(() => {
    if (!state.billing && !inflight) void refreshBilling();
  }, []);
  return snapshot;
}
