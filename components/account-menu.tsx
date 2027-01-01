"use client";

import { useState, useRef, useEffect, useCallback } from "react";
import type {
  FocusEvent as ReactFocusEvent,
  KeyboardEvent as ReactKeyboardEvent,
} from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { authClient } from "@/lib/auth/auth-client";
import { useAuthConfig } from "@/lib/auth/use-auth-config";
import { useInvitations } from "@/lib/billing/use-invitations";

const menuItem = "block w-full px-3 py-2 text-left text-sm text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800";

export function AccountMenu({ collapsed = false }: { collapsed?: boolean } = {}) {
  const { data: session, isPending } = authClient.useSession();
  const { config } = useAuthConfig();
  const { count: pendingInvites } = useInvitations(session?.user.emailVerified === true);
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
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
            <Link href="/app/apps" onClick={closeMenu} className={menuItem}>
              Apps
            </Link>
            <button
              onClick={() => {
                router.push("/admin");
                setOpen(false);
              }}
              className="block w-full px-3 py-2 text-left text-sm text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              Admin settings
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
  const SIGNOUT_ERROR = "Couldn't sign out — please try again.";

  const signOut = async () => {
    if (signingOut) return;
    setActionError(null);
    setSigningOut(true);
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
      setSigningOut(false);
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

      {open && (
        <div className={popupClassName} style={popupStyle}>
          <Link href="/app/apps" onClick={closeMenu} className={menuItem}>
            Apps
          </Link>
          <Link href="/app/account" onClick={closeMenu} className={menuItem}>
            Account settings
          </Link>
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
          {session.user.role === "admin" && (
            <button onClick={() => {
              router.push("/admin");
              closeMenu();
            }} className={menuItem}>
              Admin settings
            </button>
          )}
          {config?.saasMode && (
            <div className="my-1 border-y border-zinc-200 py-1 dark:border-zinc-800">
              <Link href="/demo" prefetch={false} onClick={closeMenu} className={menuItem}>
                Try the demo
              </Link>
              <Link href="/" prefetch={false} onClick={closeMenu} className={menuItem}>
                TackUI home
              </Link>
            </div>
          )}
          <button
            onClick={() => void signOut()}
            aria-disabled={signingOut || undefined}
            className={`${menuItem} aria-disabled:opacity-50`}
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
