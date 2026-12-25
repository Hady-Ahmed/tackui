"use client";

import { useEffect, useState, useRef } from "react";
import { authClient } from "@/lib/auth/auth-client";
import { useOrgs } from "@/lib/billing/use-orgs";
import { useInvitations } from "@/lib/billing/use-invitations";
import { BackToChat } from "@/components/back-to-chat";

/**
 * Pending org invitations — accept/reject workspaces you've been invited
 * to. Reached from the account-menu badge (shown when pending invites
 * exist).
 *
 * Uses better-auth's organization client directly (listUserInvitations,
 * acceptInvitation, rejectInvitation). The memberships are created
 * server-side and respect the org's `membershipLimit` (the team-plan
 * seat cap wired in lib/auth/auth.ts).
 */
interface Invitation {
  id: string;
  email: string;
  role: string;
  status: string;
  organizationId: string;
  // better-auth returns the org name as a top-level string field, not a
  // nested `organization` object (it's Omit'd from the response shape).
  organizationName?: string;
  inviterId?: string;
}

export default function InvitationsPage() {
  const TRANSPORT_ERROR = "Couldn't reach the server — please try again.";
  const REFRESH_ERROR = "Couldn't refresh the list — the change was saved.";
  const { refresh: refreshOrgs } = useOrgs();
  const { refresh: refreshInvites } = useInvitations(false);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [listLoaded, setListLoaded] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [actioning, setActioning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [verificationRequired, setVerificationRequired] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [joinedWorkspace, setJoinedWorkspace] = useState<{ id: string; name: string } | null>(null);
  const [openingWorkspace, setOpeningWorkspace] = useState(false);
  const openWorkspaceRef = useRef<HTMLButtonElement>(null);
  const busy = actioning !== null || openingWorkspace;

  async function load(mode: "initial" | "refresh", completedId?: string) {
    if (mode === "initial") {
      setInitialLoading(true);
    } else {
      setRefreshing(true);
      setRefreshError(null);
    }
    setError(null);
    try {
      let result: Awaited<
        ReturnType<typeof authClient.organization.listUserInvitations>
      >;
      try {
        result = await authClient.organization.listUserInvitations({});
      } catch {
        if (mode === "initial") setError(TRANSPORT_ERROR);
        else setRefreshError(REFRESH_ERROR);
        return;
      }
      if (result.error) {
        if (mode === "initial") {
          if (result.error.code === "EMAIL_VERIFICATION_REQUIRED_FOR_INVITATION") {
            setVerificationRequired(true);
          } else {
            setError(result.error.message ?? "Failed to load invitations");
          }
        } else {
          // The action succeeded; the pinned copy says which half failed.
          setRefreshError(REFRESH_ERROR);
        }
        return;
      }
      setInvitations((result.data ?? []) as unknown as Invitation[]);
      setListLoaded(true);
      setRefreshError(null);
    } finally {
      if (mode === "initial") setInitialLoading(false);
      else {
        setInvitations((pending) => pending.filter((invitation) => invitation.id !== completedId));
        setRefreshing(false);
      }
    }
  }

  // Indirect call via a ref — avoids the react-hooks/set-state-in-effect
  // lint rule (which flags setState called synchronously in an effect
  // body). The actual setState calls happen after the awaited fetch.
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  });
  useEffect(() => {
    loadRef.current("initial");
  }, []);

  useEffect(() => {
    if (joinedWorkspace && !busy && document.activeElement === document.body) {
      openWorkspaceRef.current?.focus();
    }
  }, [joinedWorkspace, busy]);

  async function accept(invitation: Invitation) {
    if (busy) return;
    const { id, organizationId, organizationName } = invitation;
    setActioning(id);
    setError(null);
    setRefreshError(null);
    try {
      let result: Awaited<
        ReturnType<typeof authClient.organization.acceptInvitation>
      >;
      try {
        result = await authClient.organization.acceptInvitation({
          invitationId: id,
        });
      } catch {
        setError(TRANSPORT_ERROR);
        return;
      }
      if (result.error) {
        setError(result.error.code === "ORGANIZATION_MEMBERSHIP_LIMIT_REACHED"
          ? "This workspace is full. Ask a workspace owner to free a seat, then try again."
          : result.error.message ?? "Failed to accept");
        return;
      }
      setJoinedWorkspace({ id: organizationId, name: organizationName ?? "your new workspace" });
      refreshOrgs();
      refreshInvites();
      // The row stays busy until the follow-up refresh settles.
      await load("refresh", id);
    } finally {
      setActioning(null);
    }
  }

  async function reject(id: string) {
    if (busy) return;
    setActioning(id);
    setError(null);
    setRefreshError(null);
    try {
      let result: Awaited<
        ReturnType<typeof authClient.organization.rejectInvitation>
      >;
      try {
        result = await authClient.organization.rejectInvitation({
          invitationId: id,
        });
      } catch {
        setError(TRANSPORT_ERROR);
        return;
      }
      if (result.error) {
        setError(result.error.message ?? "Failed to reject");
        return;
      }
      refreshInvites();
      // The row stays busy until the follow-up refresh settles.
      await load("refresh", id);
    } finally {
      setActioning(null);
    }
  }

  async function openWorkspace() {
    if (busy || !joinedWorkspace) return;
    setOpeningWorkspace(true);
    setError(null);
    try {
      const result = await authClient.organization.setActive({ organizationId: joinedWorkspace.id });
      if (result.error) {
        setError(result.error.message ?? "Couldn't open the workspace. Try again.");
        return;
      }
      // Reload chat so its workspace-scoped caches use the new active workspace.
      window.location.assign(new URL("/app", window.location.origin).href);
    } catch {
      setError(TRANSPORT_ERROR);
    } finally {
      setOpeningWorkspace(false);
    }
  }

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-black">
      <div className="mx-auto max-w-xl px-4 py-6 md:px-6 md:py-10 text-zinc-900 dark:text-zinc-100">
        <header className="mb-8 flex items-center justify-between gap-3">
          <h1 className="text-2xl font-semibold text-zinc-900 dark:text-zinc-50">
            Invitations
          </h1>
          {!joinedWorkspace && <BackToChat />}
        </header>

      {joinedWorkspace && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-green-200 bg-green-50 p-4 dark:border-green-900 dark:bg-green-950/50">
          <p role="status" className="min-w-0 break-words text-sm font-medium text-green-800 dark:text-green-200">
            You joined {joinedWorkspace.name}.
          </p>
          <button
            ref={openWorkspaceRef}
            type="button"
            disabled={busy}
            onClick={() => void openWorkspace()}
            className="rounded-lg bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
          >
            {openingWorkspace ? "Opening…" : "Open workspace"}
          </button>
        </div>
      )}

      {error && (
        <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
          <p>{error}</p>
          {!listLoaded && (
            <button type="button" onClick={() => void load("initial")} className="mt-2 font-medium underline">
              Retry
            </button>
          )}
        </div>
      )}

      {verificationRequired && (
        <p role="status" className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
          Verify your email address to see workspace invitations. If your deployment
          does not send verification emails, ask your administrator how to sign in
          with a verified email address.
        </p>
      )}

      {refreshError && (
        <div
          role="status"
          className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300"
        >
          {refreshError}
        </div>
      )}

      {initialLoading ? (
        <p className="mt-8 text-sm text-zinc-500">Loading…</p>
      ) : (
        <>
          {refreshing && (
            <p className="mt-4 text-sm text-zinc-500">Refreshing…</p>
          )}
          {invitations.length > 0 ? (
            <ul
              className="mt-6 space-y-3"
              aria-busy={refreshing || undefined}
            >
              {invitations.map((inv) => (
                <li
                  key={inv.id}
                  aria-busy={actioning === inv.id || undefined}
                  className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800"
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-medium">
                        {inv.organizationName ?? "A workspace"}
                      </p>
                      <p className="truncate text-sm text-zinc-500">
                        Invited as {inv.role}
                      </p>
                    </div>
                    <div className="flex shrink-0 flex-wrap gap-2">
                      <button
                        onClick={() => accept(inv)}
                        aria-disabled={busy || undefined}
                        className="rounded-lg bg-blue-600 px-3 py-1.5 text-sm font-medium text-white aria-disabled:opacity-50"
                      >
                        Accept
                      </button>
                      <button
                        onClick={() => reject(inv.id)}
                        aria-disabled={busy || undefined}
                        className="rounded-lg border border-zinc-300 px-3 py-1.5 text-sm font-medium text-zinc-700 aria-disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300"
                      >
                        Reject
                      </button>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          ) : listLoaded && !joinedWorkspace ? (
            <p className="mt-8 text-sm text-zinc-500">No pending invitations.</p>
          ) : null}
        </>
      )}
      </div>
    </div>
  );
}
