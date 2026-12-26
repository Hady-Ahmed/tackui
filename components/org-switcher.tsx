"use client";

import { useState, useRef, useEffect } from "react";
import type {
  FocusEvent as ReactFocusEvent,
  KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { authClient } from "@/lib/auth/auth-client";
import { useAuthConfig } from "@/lib/auth/use-auth-config";
import { useCanManageAgents } from "@/lib/auth/use-can-manage-agents";
import type { BillingState } from "@/lib/billing/use-billing";
import { useOrgs, type OrgMembership } from "@/lib/billing/use-orgs";
import { NewWorkspaceDialog } from "@/components/new-workspace-dialog";
import { UpgradeDialog } from "@/components/upgrade-dialog";

const menuItem = "block w-full px-3 py-2 text-left text-sm text-zinc-700 hover:bg-zinc-100 aria-disabled:opacity-50 dark:text-zinc-300 dark:hover:bg-zinc-800";
const PORTAL_ERROR = "Couldn't open the billing portal — please try again.";

function workspacePlan(org: OrgMembership): string | null {
  if (org.plan === "team") return `Team · ${org.memberCount}/${org.seats ?? "?"} seats`;
  if (org.plan === "pro") return "Pro";
  return org.plan === "free" ? "Free" : null;
}

/** Keep the active workspace and its Members link visible, even with one workspace. */
export function OrgSwitcher({ compact = false, billing = null }: { compact?: boolean; billing?: BillingState | null }) {
  const TRANSPORT_ERROR = "Couldn't reach the server — please try again.";
  const { orgs, activeOrgId, canCreateOrg } = useOrgs();
  const { config } = useAuthConfig();
  const { canManage } = useCanManageAgents();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [action, setAction] = useState<"switch" | "portal" | null>(null);
  const [dialog, setDialog] = useState<"new" | "upgrade" | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number }>();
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

  const activeOrg = orgs.find((org) => org.id === activeOrgId);
  if (config?.authDisabled || !activeOrg) return null;
  const paidPlan = billing !== null && billing.plan !== "free";
  const needsAttention = paidPlan && billing.status !== "active" && billing.status !== "trialing";
  const canUpgrade = canManage && (billing?.plan === "free" || (billing?.plan === "pro" && !needsAttention));
  const canManageSubscription = canManage && paidPlan;

  async function switchTo(orgId: string) {
    // aria-disabled does not block a second activation; this guard does.
    if (action) return;
    if (orgId === activeOrgId) {
      setOpen(false);
      btnRef.current?.focus();
      return;
    }
    setAction("switch");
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
      setAction(null);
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

  function openDialog(kind: "new" | "upgrade") {
    if (action) return;
    setOpen(false);
    setError(null);
    btnRef.current?.focus();
    setDialog(kind);
  }

  async function openBillingPortal() {
    if (action) return;
    setAction("portal");
    setError(null);
    try {
      const response = await fetch("/api/billing/portal", {
        method: "POST",
        headers: { "X-Workspace-Id": activeOrgId },
      });
      if (!response.ok) {
        setError(response.status === 409 ? "Your active workspace changed. Reload the page and try again." : PORTAL_ERROR);
        return;
      }
      const data = (await response.json().catch(() => null)) as { url?: string } | null;
      if (typeof data?.url === "string" && data.url) window.location.assign(data.url);
      else setError(PORTAL_ERROR);
    } catch {
      setError(TRANSPORT_ERROR);
    } finally {
      setAction(null);
    }
  }

  return (
    <div ref={ref} className="relative" onKeyDown={handleMenuKeyDown} onBlur={handleMenuBlur}>
      <button
        ref={btnRef}
        type="button"
        onClick={() => {
          if (pointerToggled.current) {
            pointerToggled.current = false;
            return;
          }
          if (compact && !open) {
            const trigger = btnRef.current?.getBoundingClientRect();
            if (trigger) setPosition({ left: trigger.right + 8, top: trigger.top });
          }
          setOpen((v) => !v);
        }}
        onMouseDown={handleTriggerMouseDown}
        aria-expanded={open}
        aria-label={`Workspace: ${activeOrg.name}`}
        title={compact ? activeOrg.name : undefined}
        className={`flex items-center gap-2 rounded-lg border border-zinc-200 text-left hover:bg-zinc-100 dark:border-zinc-800 dark:hover:bg-zinc-800 ${compact ? "size-9 justify-center" : "w-full px-2.5 py-1.5"}`}
      >
        <span aria-hidden="true" className="flex size-6 shrink-0 items-center justify-center rounded bg-zinc-200 text-xs font-medium text-zinc-700 dark:bg-zinc-800 dark:text-zinc-200">
          {activeOrg.name.charAt(0).toUpperCase()}
        </span>
        {!compact && (
          <>
            <span className="min-w-0 flex-1">
              <span className="block text-[11px] text-zinc-500 dark:text-zinc-400">Workspace</span>
              <span className="block truncate text-sm font-medium text-zinc-900 dark:text-zinc-50">{activeOrg.name}</span>
            </span>
            <svg aria-hidden="true" className="size-4 shrink-0 text-zinc-400" viewBox="0 0 20 20" fill="currentColor">
              <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.17l3.71-3.94a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clipRule="evenodd" />
            </svg>
          </>
        )}
      </button>

      {open && (
        <div style={compact ? position : undefined}
          className={`z-30 max-h-[calc(100dvh-7rem)] overflow-y-auto rounded-lg border border-zinc-200 bg-white py-1 shadow-lg dark:border-zinc-800 dark:bg-zinc-950 ${compact ? "fixed w-60" : "absolute inset-x-0 top-full mt-1"}`}>
          <div className="max-h-48 overflow-y-auto">
            {/* Keep rows focusable while switching so failures stay visible. */}
            {orgs.map((org) => {
              const plan = billing ? workspacePlan(org) : null;
              const isActive = org.id === activeOrgId;
              return (
                <button
                  key={org.id}
                  type="button"
                  onClick={() => void switchTo(org.id)}
                  aria-current={isActive || undefined}
                  aria-disabled={action !== null || undefined}
                  className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm text-zinc-700 hover:bg-zinc-100 aria-disabled:opacity-50 dark:text-zinc-300 dark:hover:bg-zinc-800"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{org.name}</span>
                    {plan && <span className="block text-xs text-zinc-500 dark:text-zinc-400">{plan}</span>}
                  </span>
                  {isActive && <span className="shrink-0 text-xs text-blue-600 dark:text-blue-400">Active</span>}
                </button>
              );
            })}
          </div>

          <div className="border-t border-zinc-200 pt-1 dark:border-zinc-800">
            <Link href="/app/members" aria-disabled={action !== null || undefined} onClick={(event) => {
              if (action) event.preventDefault();
              else setOpen(false);
            }} className={menuItem}>
              Members
            </Link>
            {canManage && (
              <Link href="/app/mcp-servers" aria-disabled={action !== null || undefined} onClick={(event) => {
                if (action) event.preventDefault();
                else setOpen(false);
              }} className={menuItem}>
                MCP servers
              </Link>
            )}
            {billing && canCreateOrg && (
              <button type="button" onClick={() => openDialog("new")} aria-disabled={action !== null || undefined} className={menuItem}>
                New workspace
              </button>
            )}
          </div>

          {(canUpgrade || canManageSubscription || needsAttention) && (
            <section className="border-t border-zinc-200 pt-2 dark:border-zinc-800" aria-label={`Billing for ${activeOrg.name}`}>
              <p className="px-3 pb-1 text-xs font-medium text-zinc-500 dark:text-zinc-400">Billing for {activeOrg.name}</p>
              {needsAttention && <p className="px-3 pb-1 text-xs text-amber-700 dark:text-amber-400">Subscription needs attention</p>}
              {canUpgrade && (
                <button type="button" onClick={() => openDialog("upgrade")} aria-disabled={action !== null || undefined} className={menuItem}>
                  Upgrade plan
                </button>
              )}
              {canManageSubscription && (
                <button type="button" onClick={() => void openBillingPortal()} aria-disabled={action !== null || undefined} className={menuItem}>
                  {action === "portal" ? "Opening billing…" : "Manage subscription"}
                </button>
              )}
            </section>
          )}

          {error && (
            <p role="alert" className="border-t border-zinc-200 px-3 py-2 text-xs text-red-600 dark:border-zinc-800 dark:text-red-400">
              {error}
            </p>
          )}
        </div>
      )}
      {dialog && createPortal(
        dialog === "new"
          ? <NewWorkspaceDialog open onClose={() => setDialog(null)} />
          : <UpgradeDialog open onClose={() => setDialog(null)} />,
        document.body,
      )}
    </div>
  );
}
