"use client";

import { useEffect, useState } from "react";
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

let cached: OrgsState | null = null;
let inflight: Promise<OrgsState | null> | null = null;

async function fetchOrgs(): Promise<OrgsState | null> {
  try {
    const res = await fetch("/api/org");
    if (!res.ok) return null;
    return (await res.json()) as OrgsState;
  } catch {
    return null;
  }
}

/**
 * Fetches /api/org once per page load and caches the result in module
 * state (same pattern as useBilling / useCanManageAgents). Returns the
 * user's orgs + roles, the active org, whether org creation is allowed
 * (SaaS Team plan / self-host), and the active org's seat info — used by
 * the org switcher and the invite dialog.
 *
 * Call `refreshOrgs()` after an org switch / create / invite to reload
 * seat counts.
 */
export function useOrgs(): OrgsState & { loading: boolean; refresh: () => void } {
  const [state, setState] = useState<OrgsState>(
    cached ?? { orgs: [], activeOrgId: "", canCreateOrg: false, seats: null, memberCount: 0 },
  );
  const [loading, setLoading] = useState(cached === null);

  useEffect(() => {
    let cancelled = false;
    const request = cached ? Promise.resolve(cached) : (inflight ??= fetchOrgs());
    request
      .then((o) => {
        if (cancelled) return;
        if (o) {
          cached = o;
          setState(o);
        }
        setLoading(false);
      })
      .finally(() => {
        if (inflight === request) inflight = null;
      });
    return () => {
      cancelled = true;
    };
  }, []);

  function refresh() {
    setLoading(true);
    const request = fetchOrgs();
    inflight = request;
    void request.then((o) => {
      if (inflight === request) inflight = null;
      if (o) {
        cached = o;
        setState(o);
      }
      setLoading(false);
    });
  }

  return { ...state, loading, refresh };
}

/** Reset the cache — used after sign-out / org switch to force a refetch. */
export function resetOrgsCache() {
  cached = null;
  inflight = null;
}
