"use client";

import { useState, useRef, useEffect } from "react";
import type {
  FocusEvent as ReactFocusEvent,
  KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useRouter } from "next/navigation";
import { authClient } from "@/lib/auth/auth-client";
import { useOrgs } from "@/lib/billing/use-orgs";

/**
 * Org switcher dropdown — lets a user switch between workspaces.
 *
 * Self-renders only when the user belongs to >1 org (so users with a
 * single personal workspace never see it). This happens when they've
 * created additional workspaces (via the account menu's "New workspace"
 * button) or been invited to someone else's team.
 *
 * Creating workspaces lives OUTSIDE this component (in the account menu's
 * "New workspace" button + dialog) so it's reachable even when the user
 * has only one org and the switcher is hidden.
 *
 * Switching calls better-auth's setActiveOrganization then hard-navigates
 * to /app so server components + the runner re-scope to the new org.
 */
export function OrgSwitcher() {
  const TRANSPORT_ERROR = "Couldn't reach the server — please try again.";
  const { data: orgs, isPending: orgsLoading } = authClient.useListOrganizations();
  const { data: activeOrg } = authClient.useActiveOrganization();
  const { orgs: orgsWithRoles } = useOrgs();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const pointerToggled = useRef(false);
  const pointerDownInside = useRef(false);

  useEffect(() => {
    function onMouseDown(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, []);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(e: PointerEvent) {
      // Arm on pointerdown: it precedes the focus move that an inert press
      // causes, and it fires even when mousedown is swallowed.
      pointerDownInside.current =
        ref.current?.contains(e.target as Node) ?? false;
    }
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      pointerDownInside.current = false;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      // Capture phase: this switcher is nested inside the account menu's
      // popup, so the innermost open popup consumes Escape first.
      e.stopPropagation();
      setOpen(false);
      btnRef.current?.focus();
    }
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open]);

  const handleTriggerMouseDown = () => {
    // A press that never produced a click must not leave the gate armed.
    pointerToggled.current = false;
    if (!open) return;
    // Close before the browser moves focus off the item, so the focus-out
    // handler sees a closed menu; the follow-up click is swallowed below.
    pointerToggled.current = true;
    setOpen(false);
  };

  const handleMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Enter" || e.key === " ") {
      pointerToggled.current = false;
    }
  };

  const handleMenuBlur = (e: ReactFocusEvent<HTMLDivElement>) => {
    if (!open) return;
    const next = e.relatedTarget as Node | null;
    // A null target after a pointer press inside the popup is the browser
    // moving focus to body (inert content), not a departure.
    const leftWrapper = next !== null && !e.currentTarget.contains(next);
    if (
      next === btnRef.current ||
      leftWrapper ||
      (next === null && !pointerDownInside.current)
    ) {
      setOpen(false);
    }
  };

  const list = orgs ?? orgsWithRoles ?? [];
  // Wait for both data sources before rendering. better-auth's
  // useListOrganizations and our useOrgs load at different speeds —
  // rendering during that gap causes a brief flash. After both resolve,
  // self-hide when there's only one org (single-personal-workspace users).
  const ready = !orgsLoading && orgsWithRoles.length > 0;
  if (!ready) return null;
  if (list.length <= 1) return null;

  async function switchTo(orgId: string) {
    // aria-disabled does not block a second activation; this guard does.
    if (switching) return;
    setSwitching(true);
    setError(null);
    let result: Awaited<ReturnType<typeof authClient.organization.setActive>>;
    try {
      result = await authClient.organization.setActive({
        organizationId: orgId,
      });
    } catch {
      // Keep the menu open: its inline error is the only surface the user
      // can see, and a closed menu would make the failure a silent no-op.
      setError(TRANSPORT_ERROR);
      return;
    } finally {
      setSwitching(false);
    }
    if (result.error) {
      setError(result.error.message ?? "Failed to switch workspace");
      return;
    }
    setOpen(false);
    // The refresh is kept in case the navigation below is ever blocked; the
    // full reload is what resets client state the refresh cannot — the
    // CopilotKit provider's thread/agent selection and the use-orgs module
    // cache (loaded once per page load). The `new URL(..., origin)` form
    // stays non-static so the relative-destination lint rule does not flag it.
    router.refresh();
    window.location.assign(new URL("/app", window.location.origin).href);
  }

  const activeName = activeOrg?.name ?? orgsWithRoles.find((o) => o.id === (activeOrg?.id ?? ""))?.name ?? "Workspace";
  const activeOrgInfo = orgsWithRoles.find((o) => o.id === (activeOrg?.id ?? ""));

  return (
    <div
      ref={ref}
      className="relative"
      onKeyDown={handleMenuKeyDown}
      onBlur={handleMenuBlur}
    >
      <button
        ref={btnRef}
        onClick={() => {
          // The pointer press already closed the menu; its click must not
          // toggle it back open.
          if (pointerToggled.current) {
            pointerToggled.current = false;
            return;
          }
          setOpen((v) => !v);
        }}
        onMouseDown={handleTriggerMouseDown}
        aria-expanded={open}
        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-zinc-100 dark:hover:bg-zinc-800"
      >
        <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded bg-zinc-200 text-xs font-medium text-zinc-700 dark:bg-zinc-700 dark:text-zinc-200">
          {(activeName || "?").charAt(0).toUpperCase()}
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-zinc-900 dark:text-zinc-50">
            {activeName}
          </p>
          <p className="truncate text-xs text-zinc-400">
            {activeOrgInfo?.plan === "team"
              ? `Team · ${activeOrgInfo.memberCount}/${activeOrgInfo.seats ?? "?"} seats`
              : activeOrgInfo?.plan === "pro"
                ? "Pro"
                : "Free"}
          </p>
        </div>
        <svg className="h-4 w-4 shrink-0 text-zinc-400" viewBox="0 0 20 20" fill="currentColor">
          <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.17l3.71-3.94a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clipRule="evenodd" />
        </svg>
      </button>

      {open && (
        <div className="absolute bottom-full left-0 right-0 mb-1 rounded-lg border border-zinc-200 bg-white py-1 shadow-lg dark:border-zinc-800 dark:bg-zinc-950">
          <div className="max-h-60 overflow-y-auto">
            {/* Rows stay focusable while switching (aria-disabled, not
                disabled): a native disable blurs the focused row, closing
                the popup before a failed switch can show its error (#606). */}
            {list.map((org) => {
              const info = orgsWithRoles.find((o) => o.id === org.id);
              const plan = info?.plan ?? "free";
              return (
                <button
                  key={org.id}
                  onClick={() => switchTo(org.id)}
                  aria-disabled={switching || undefined}
                  className={`flex w-full items-center justify-between px-3 py-2 text-left text-sm text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800${switching ? " opacity-50" : ""}`}
                >
                  <div className="min-w-0 flex-1">
                    <span className="truncate">{org.name}</span>
                    <span className="ml-2 text-xs text-zinc-400">
                      {plan === "team"
                        ? `Team · ${info?.memberCount ?? 0}/${info?.seats ?? "?"} seats`
                        : plan === "pro"
                          ? "Pro"
                          : "Free"}
                    </span>
                  </div>
                  {org.id === (activeOrg?.id ?? "") && (
                    <span className="ml-2 shrink-0 text-xs text-blue-600 dark:text-blue-400">active</span>
                  )}
                </button>
              );
            })}
          </div>

          {error && (
            <div className="border-t border-zinc-200 px-3 py-2 text-xs text-red-600 dark:border-zinc-800 dark:text-red-400">
              {error}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
