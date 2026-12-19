"use client";

import { useState, useRef, useEffect, useCallback } from "react";
import type {
  FocusEvent as ReactFocusEvent,
  KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { authClient } from "@/lib/auth/auth-client";
import { useAuthConfig } from "@/lib/auth/use-auth-config";
import { useCanManageAgents } from "@/lib/auth/use-can-manage-agents";
import { useBilling } from "@/lib/billing/use-billing";
import { useInvitations } from "@/lib/billing/use-invitations";
import { OrgSwitcher } from "@/components/org-switcher";
import { InviteDialog } from "@/components/invite-dialog";
import { UpgradeDialog } from "@/components/upgrade-dialog";
import { NewWorkspaceDialog } from "@/components/new-workspace-dialog";

export function AccountMenu({ collapsed = false }: { collapsed?: boolean } = {}) {
  const { data: session, isPending } = authClient.useSession();
  const { config } = useAuthConfig();
  const { billing } = useBilling();
  const { canManage } = useCanManageAgents();
  const { count: pendingInvites } = useInvitations();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [upgradeOpen, setUpgradeOpen] = useState(false);
  const [newWorkspaceOpen, setNewWorkspaceOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<null | "portal" | "signout">(null);
  const [popupPos, setPopupPos] = useState<{ left: number; bottom: number } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const pointerToggled = useRef(false);
  const pointerDownInside = useRef(false);

  const closeMenu = useCallback(() => {
    setOpen(false);
    // A failure belongs to the open session that produced it (#583).
    setActionError(null);
  }, []);

  useEffect(() => {
    function onMouseDown(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        closeMenu();
      }
    }
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [closeMenu]);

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
      closeMenu();
      btnRef.current?.focus();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, closeMenu]);

  // The login-redirect gate keys on VALUE primitives, not the
  // session/config objects (#473): whether it re-runs must not depend
  // on the referential stability of authClient.useSession() or
  // useAuthConfig(). The booleans map 1:1 to the truthiness checks the
  // objects previously fed the guard (authDisabled hoists the
  // optional-chained value, making the deps uniform primitives).
  const sessionReady = Boolean(session);
  const authDisabled = config?.authDisabled ?? false;

  // Only redirect to /login when auth is actually enabled. In solo mode
  // (AUTH_DISABLED=true) there's no real session — render the synthetic
  // admin identity from /api/auth/config instead of bouncing to /login.
  useEffect(() => {
    if (!isPending && !sessionReady && !authDisabled) {
      router.push("/login");
    }
  }, [sessionReady, isPending, router, authDisabled]);

  if (isPending || (!session && !config?.authDisabled)) {
    return <div className="h-8" />;
  }

  // Shared popup plumbing — hoisted above the solo-mode branch so the
  // synthetic admin identity gets the same dropdown mechanics.
  const handleToggle = () => {
    // The pointer press already closed the menu; its click must not toggle
    // it back open.
    if (pointerToggled.current) {
      pointerToggled.current = false;
      return;
    }
    // Closing (or reopening) retires the previous session's failure copy.
    setActionError(null);
    if (!open && collapsed && btnRef.current) {
      const rect = btnRef.current.getBoundingClientRect();
      setPopupPos({ left: rect.right + 8, bottom: window.innerHeight - rect.top + 4 });
    }
    setOpen((v) => !v);
  };

  const handleTriggerMouseDown = () => {
    // A press that never produced a click must not leave the gate armed.
    pointerToggled.current = false;
    if (!open) return;
    // Close before the browser moves focus off the item, so the focus-out
    // handler sees a closed menu; the follow-up click is swallowed above.
    pointerToggled.current = true;
    closeMenu();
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
      closeMenu();
    }
  };

  const popupClassName = collapsed
    ? "fixed z-50 w-64 rounded-lg border border-zinc-200 bg-white py-1 shadow-lg dark:border-zinc-800 dark:bg-zinc-950"
    : "absolute bottom-full left-0 right-0 mb-1 rounded-lg border border-zinc-200 bg-white py-1 shadow-lg dark:border-zinc-800 dark:bg-zinc-950";
  const popupStyle = collapsed && popupPos ? { left: popupPos.left, bottom: popupPos.bottom } : undefined;

  // Solo mode: render the synthetic admin identity. No sign-out button
  // since there's no real session to sign out of; the avatar opens a
  // minimal menu (entry point to /admin — catalog templates + users).
  if (!session && config?.authDisabled) {
    const synth = config.user;
    const initials = (synth?.name || "?").charAt(0).toUpperCase();
    return (
      <div
        ref={ref}
        className="relative"
        onKeyDown={handleMenuKeyDown}
        onBlur={handleMenuBlur}
      >
        <button
          ref={btnRef}
          onClick={handleToggle}
          onMouseDown={handleTriggerMouseDown}
          aria-expanded={open}
          className={`${collapsed ? "flex h-9 w-9 items-center justify-center" : "flex w-full items-center gap-2 px-2 py-1.5"} rounded-lg text-left transition-colors hover:bg-zinc-100 dark:hover:bg-zinc-800`}
          title={collapsed ? synth?.name ?? "Local user" : undefined}
          aria-label={synth?.name ?? "Local user"}
        >
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-blue-600 text-sm font-medium text-white">
            {initials}
          </div>
          {!collapsed && (
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-zinc-900 dark:text-zinc-50">
                {synth?.name ?? "Local user"}
              </p>
              <span className="text-xs font-medium uppercase tracking-wide text-blue-600 dark:text-blue-400">
                Admin
              </span>
            </div>
          )}
        </button>
        {open && (
          <div className={popupClassName} style={popupStyle}>
            <button
              onClick={() => {
                router.push("/admin");
                setOpen(false);
              }}
              className="block w-full px-3 py-2 text-left text-sm text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              Admin settings
            </button>
            {/* The other platform-admin surfaces (#634/#635) — direct
                entries to each tab instead of the sentence link that used
                to hide them. */}
            <button
              onClick={() => {
                router.push("/admin?tab=models");
                setOpen(false);
              }}
              className="block w-full px-3 py-2 text-left text-sm text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              Models
            </button>
            <button
              onClick={() => {
                router.push("/admin?tab=tools");
                setOpen(false);
              }}
              className="block w-full px-3 py-2 text-left text-sm text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              Tools
            </button>
          </div>
        )}
      </div>
    );
  }

  if (!session) {
    return (
      <button
        onClick={() => router.push("/login")}
        className="w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
      >
        Sign in
      </button>
    );
  }

  const initials = (session.user.name || session.user.email || "?")
    .charAt(0)
    .toUpperCase();

  // Menu action failures are inline (not the page notice stack) and keep
  // the menu open so the same item can be retried (#583). A rejection is
  // a transport failure (the auth client's fetch wrapper does not catch
  // them — better-auth leaves `catchAllError` unset); a returned client
  // `{ error }` already carries the server's response.
  const TRANSPORT_ERROR = "Couldn't reach the server — please try again.";
  const PORTAL_ERROR = "Couldn't open the billing portal — please try again.";
  const SIGNOUT_ERROR = "Couldn't sign out — please try again.";

  // The action items stay focusable while one is in flight (#593): a native
  // `disabled` attribute moves keyboard focus to the document body, so a
  // failed action could not be retried without tabbing back. aria-disabled
  // carries the affordance; the handlers' `if (actionBusy) return` is the
  // double-fire guard.
  const actionClassName = `block w-full px-3 py-2 text-left text-sm text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800${actionBusy !== null ? " opacity-50" : ""}`;

  const openBillingPortal = async () => {
    if (actionBusy) return;
    setActionError(null);
    setActionBusy("portal");
    try {
      const res = await fetch("/api/billing/portal", { method: "POST" });
      if (!res.ok) {
        setActionError(PORTAL_ERROR);
        return;
      }
      // A malformed 2xx body is not a transport failure; fall through to
      // the friendly copy instead of the catch's "couldn't reach" text.
      const { url } = (await res.json().catch(() => ({}))) as { url?: string };
      // Success without a URL is still a dead end — offer the retry copy
      // rather than silently doing nothing.
      if (url) window.location.assign(url);
      else setActionError(PORTAL_ERROR);
    } catch {
      setActionError(TRANSPORT_ERROR);
    } finally {
      setActionBusy(null);
    }
  };

  const signOut = async () => {
    if (actionBusy) return;
    setActionError(null);
    setActionBusy("signout");
    try {
      const { error } = await authClient.signOut();
      if (error) {
        setActionError(SIGNOUT_ERROR);
        return;
      }
      router.push("/login");
      router.refresh();
    } catch {
      setActionError(TRANSPORT_ERROR);
    } finally {
      setActionBusy(null);
    }
  };

  return (
    <div
      ref={ref}
      className="relative"
      onKeyDown={handleMenuKeyDown}
      onBlur={handleMenuBlur}
    >
      <button
        ref={btnRef}
        onClick={handleToggle}
        onMouseDown={handleTriggerMouseDown}
        aria-expanded={open}
        className={`${collapsed ? "flex h-9 w-9 items-center justify-center" : "flex w-full items-center gap-2 px-2 py-1.5"} rounded-lg text-left transition-colors hover:bg-zinc-100 dark:hover:bg-zinc-800`}
        title={collapsed ? session.user.name : undefined}
        aria-label={collapsed ? session.user.name : undefined}
      >
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-blue-600 text-sm font-medium text-white">
          {initials}
        </div>
        {!collapsed && (
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-zinc-900 dark:text-zinc-50">
              {session.user.name}
            </p>
            <p className="truncate text-xs text-zinc-400">
              {session.user.email}
            </p>
          </div>
        )}
      </button>

      {createPortal(
        <>
          <InviteDialog open={inviteOpen} onClose={() => setInviteOpen(false)} />
          <UpgradeDialog open={upgradeOpen} onClose={() => setUpgradeOpen(false)} />
          <NewWorkspaceDialog open={newWorkspaceOpen} onClose={() => setNewWorkspaceOpen(false)} />
        </>,
        document.body,
      )}

      {open && (
        <div className={popupClassName} style={popupStyle}>
          <div className="px-1 py-1">
            <OrgSwitcher />
          </div>
          {pendingInvites > 0 && (
            <button
              onClick={() => {
                router.push("/app/invitations");
                setOpen(false);
              }}
              className="flex w-full items-center justify-between px-3 py-2 text-left text-sm text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              <span>Pending invitations</span>
              <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-blue-600 px-1.5 text-xs font-medium text-white">
                {pendingInvites}
              </span>
            </button>
          )}
          {canManage && (billing === null || billing.limits?.maxMembers === null) && (
            <button
              onClick={() => {
                setInviteOpen(true);
                setOpen(false);
              }}
              className="block w-full px-3 py-2 text-left text-sm text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              Invite member
            </button>
          )}
          {/* Manage members — roster + remove + role change + cancel
              invites. Gated identically to "Invite member" (self-host
              or team plan, where multi-member workspaces exist). Free/pro
              personal orgs have maxMembers === 1, so there's no one to
              manage but yourself — hidden there, same as the invite
              button. */}
          {canManage && (billing === null || billing.limits?.maxMembers === null) && (
            <button
              onClick={() => {
                router.push("/app/members");
                setOpen(false);
              }}
              className="block w-full px-3 py-2 text-left text-sm text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              Manage members
            </button>
          )}
          {/* API keys — the runner's BYOK credentials (per-user, available
              on every plan; the builder's inline connect forms link here). */}
          <button
            onClick={() => {
              router.push("/app/credentials");
              setOpen(false);
            }}
            className="block w-full px-3 py-2 text-left text-sm text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
          >
            API keys
          </button>
          {/* New workspace — always available on SaaS. Lives here (not in
              the org switcher) so it's reachable even when the user has
              only one org and the switcher is hidden. Free workspaces
              start with 3 agents, 1 member, no invites. */}
          {billing && (
            <button
              onClick={() => {
                setNewWorkspaceOpen(true);
                setOpen(false);
              }}
              className="block w-full px-3 py-2 text-left text-sm text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              New workspace
            </button>
          )}
          {session.user.role === "admin" && (
            <>
              <span className="block px-3 py-1 text-xs font-medium uppercase tracking-wide text-blue-600 dark:text-blue-400">
                Admin
              </span>
              {/* The platform-admin surfaces (#634/#635) — listed as peers
                  so the catalogs aren't buried inside Admin settings. */}
              <button
                onClick={() => {
                  router.push("/admin");
                  setOpen(false);
                }}
                className="block w-full px-3 py-2 text-left text-sm text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
              >
                Admin settings
              </button>
              <button
                onClick={() => {
                  router.push("/admin?tab=models");
                  setOpen(false);
                }}
                className="block w-full px-3 py-2 text-left text-sm text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
              >
                Models
              </button>
              <button
                onClick={() => {
                  router.push("/admin?tab=tools");
                  setOpen(false);
                }}
                className="block w-full px-3 py-2 text-left text-sm text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
              >
                Tools
              </button>
            </>
          )}
          {billing && (
            <>
              <div className="flex items-center justify-between px-3 py-1.5">
                <span className="text-xs font-medium uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
                  Plan
                </span>
                <span className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                  {billing.limits?.label ?? billing.plan}
                </span>
              </div>
              {/* Upgrade CTA — shown for free + pro (team users manage via
                  the portal instead). One-way upgrades only; the portal
                  toggle "change plans" stays off to block unsafe
                  downgrades (Team→Pro leaves orphaned members). */}
              {(billing.plan === "free" || billing.plan === "pro") && canManage && (
                <button
                  onClick={() => {
                    setUpgradeOpen(true);
                    setOpen(false);
                  }}
                  className="block w-full px-3 py-2 text-left text-sm font-medium text-blue-600 transition-colors hover:bg-blue-50 dark:text-blue-400 dark:hover:bg-blue-950"
                >
                  Upgrade plan
                </button>
              )}
              {billing.plan !== "free" && canManage && (
                <button
                  onClick={() => void openBillingPortal()}
                  aria-disabled={actionBusy !== null || undefined}
                  className={actionClassName}
                >
                  Manage subscription
                </button>
              )}
            </>
          )}
          <button
            onClick={() => void signOut()}
            aria-disabled={actionBusy !== null || undefined}
            className={actionClassName}
          >
            Sign out
          </button>
          {actionError && (
            <p
              role="alert"
              className="px-3 py-2 text-xs text-red-600 dark:text-red-400"
            >
              {actionError}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
