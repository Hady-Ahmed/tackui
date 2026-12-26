"use client";

import { useEffect, useSyncExternalStore } from "react";
import type { PlanId } from "./plans";

export interface OrgMembership {
  id: string;
  name: string;
  slug: string;
  role: string;
  /** The org's plan: "free" | "pro" | "team" (or "self-host" under self-host). */
  plan: PlanId;
  /** Seat cap for Team orgs. null = unlimited (self-host) or free/pro. */
  seats: number | null;
  /** Current member count in this org. */
  memberCount: number;
}

export interface OrgsState {
  orgs: OrgMembership[];
  activeOrgId: string;
  canCreateOrg: boolean;
  /** Seat cap for the active org. null = unlimited (self-host). */
  seats: number | null;
  memberCount: number;
}

const initialState: OrgsState & { loading: boolean } = {
  orgs: [], activeOrgId: "", canCreateOrg: false, seats: null, memberCount: 0, loading: true,
};
let state = initialState;
let inflight: Promise<OrgsState | null> | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function publish(next: typeof state) {
  state = next;
  for (const listener of listeners) listener();
}

async function fetchOrgs(): Promise<OrgsState | null> {
  try {
    const res = await fetch("/api/org");
    return res.ok ? (await res.json()) as OrgsState : null;
  } catch {
    return null;
  }
}

/** Reload the workspace list for every consumer, including its effective plans. */
export function refreshOrgs(): Promise<OrgsState | null> {
  if (!state.loading) publish({ ...state, loading: true });
  const request = fetchOrgs().then((data) => {
    if (inflight === request) {
      inflight = null;
      publish({ ...(data ?? state), loading: false });
    }
    return data;
  });
  inflight = request;
  return request;
}

export function useOrgs(): OrgsState & { loading: boolean; refresh: () => void } {
  const snapshot = useSyncExternalStore(subscribe, () => state, () => initialState);
  useEffect(() => {
    if (!state.activeOrgId && !inflight) void refreshOrgs();
  }, []);
  return { ...snapshot, refresh: refreshOrgs };
}

/** Reset the cache — used after sign-out / org switch to force a refetch. */
export function resetOrgsCache() {
  inflight = null;
  publish(initialState);
}
