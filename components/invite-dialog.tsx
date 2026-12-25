"use client";

import { useEffect, useRef, useState } from "react";
import { authClient } from "@/lib/auth/auth-client";
import type { OrgMembership } from "@/lib/billing/use-orgs";
import { ModalShell } from "@/components/modal-shell";
import { useDialogFocus } from "@/components/use-dialog-focus";

/**
 * Invite-by-email dialog for workspace owners and admins.
 *
 * The seat cap is enforced server-side by better-auth's `membershipLimit`
 * (wired in lib/auth/auth.ts to read the subscription's seats). This
 * dialog additionally shows a live seats-remaining counter from /api/org
 * so the UI can disable the invite + show an upgrade CTA before the
 * request is made. Both gates agree: inviting past the cap returns
 * ORGANIZATION_MEMBERSHIP_LIMIT_REACHED from better-auth.
 *
 * Self-host multi-user: seats is null (unlimited), no cap shown.
 *
 * The `open` prop gates a mount, not a visibility flag: the wrapper
 * renders the body only while open, so the dialog's lifetime is exactly
 * the open — the lifecycle the shared useDialogFocus contract (#503) is
 * built on (capture the trigger at open, restore it at close, one trap
 * per mounted dialog). It also gives every open a fresh form: the body
 * previously stayed mounted behind `return null`, so state — including
 * the success banner — survived close/reopen and a successful invite
 * stranded the form until a page reload (#539).
 *
 * Focus (#539): role="dialog" + aria-modal named by the aria-label,
 * opens on the email field (the form convention's first field) for the
 * form pane, and on Cancel for the at-cap pane — the safe action, since
 * Manage seats navigates away (the confirm/upgrade convention). The
 * success pane (#576) opens on Done, its safe action, and offers Invite
 * another — which returns to a fresh form with the confirmation kept.
 * Tab trapped inside, restore on close. Dismissal (#563): backdrop click,
 * Escape and Cancel all close; Escape and the backdrop lock while an
 * invite or the Manage seats portal call is in flight (the #527 idiom).
 * At the cap, Cancel stays available mid-portal-call (#551); a portal
 * response that lands after the dialog is gone is ignored — the redirect
 * is gated on the body still being mounted, so no late navigation
 * surprises the user (#578).
 */
interface InviteDialogBodyProps {
  workspace: Pick<OrgMembership, "id" | "name" | "seats" | "memberCount">;
  canManageSeats: boolean;
  onClose: () => void;
  onInvited: () => void;
}

export function InviteDialog({ open, ...props }: InviteDialogBodyProps & { open: boolean }) {
  if (!open) return null;
  return <InviteDialogBody {...props} />;
}

function InviteDialogBody({ workspace, canManageSeats, onClose, onInvited }: InviteDialogBodyProps) {
  const TRANSPORT_ERROR = "Couldn't reach the server — please try again.";
  const { id: organizationId, seats, memberCount } = workspace;
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"member" | "admin">("member");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The recipient the banner names — captured at submit time, before the
  // form's input clears. The input's `email` is gone by the time the
  // banner renders (the form swaps out for it, or — after "Invite
  // another" — the banner rides above the fresh form), so naming
  // `{email}` read "Invitation sent to the invitee." (#539).
  const [sentTo, setSentTo] = useState<string | null>(null);
  // The success pane's "Invite another" (#576): flips back to a fresh
  // form while `sentTo` stays set, so the confirmation rides above the
  // form. A successful send clears it to show the success pane again.
  const [invitingAnother, setInvitingAnother] = useState(false);
  const [managingSeats, setManagingSeats] = useState(false);
  const [seatsError, setSeatsError] = useState<string | null>(null);

  const seatsRemaining =
    seats === null ? Infinity : Math.max(0, seats - memberCount);
  const atCap = seats !== null && seatsRemaining <= 0;

  const panelRef = useRef<HTMLDivElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const doneRef = useRef<HTMLButtonElement>(null);

  // The portal round-trip survives a dismissal (Cancel stays enabled at
  // the cap, #551), but its completion must not navigate once the body
  // is gone (#578). The body is open-gated, so unmount is the dismissal
  // signal.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Re-place focus when the pane changes: a seats value that loads after
  // mount switches the form out for the at-cap pane, so the initial focus
  // would otherwise be stranded on the unmounted email input. The success
  // pane's Done is the safe action — the invite just completed, so
  // re-entering should not start another one — and "Invite another"
  // switches back to the form, moving focus to its empty email field.
  const paneKey = atCap
    ? "at-cap"
    : sentTo !== null && !invitingAnother
      ? "sent"
      : "form";
  useDialogFocus(panelRef, {
    initialFocus: () =>
      atCap ? cancelRef.current : sentTo !== null && !invitingAnother
        ? doneRef.current
        : emailRef.current,
    resetKey: paneKey,
  });

  // Escape = the backdrop's dismissal (#563, the #527 idiom): `onClose`
  // from any pane, gated on the same busy flag the overlay's onClick
  // reads — the listener detaches while an invite or the Manage seats
  // portal call is in flight, mirroring the backdrop's `busy ? undefined
  // : onClose`. The focus hook owns only Tab (it ignores every other
  // key), so this window listener composes with the trap rather than
  // fighting it.
  const busy = submitting || managingSeats;
  useEffect(() => {
    if (busy) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  async function manageSeats() {
    if (managingSeats || !canManageSeats) return;
    setManagingSeats(true);
    setSeatsError(null);
    try {
      const res = await fetch("/api/billing/portal", {
        method: "POST",
        headers: { "X-Workspace-Id": organizationId },
      });
      const data = (await res.json().catch(() => null)) as
        | { url?: string }
        | null;
      if (!res.ok) {
        // One friendly, retryable copy for every non-ok outcome — the
        // route's own strings ("Forbidden", "Not available") are
        // developer text, not something to surface to the user.
        setSeatsError(res.status === 409
          ? "Your active workspace changed. Reload the page and try again."
          : "Couldn't open the billing portal — please try again.");
        return;
      }
      if (data?.url) {
        if (mounted.current) window.location.assign(data.url);
        return;
      }
      setSeatsError("Couldn't open the billing portal — please try again.");
    } catch {
      setSeatsError("Couldn't reach the server — please try again.");
    } finally {
      setManagingSeats(false);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim() || atCap) return;
    setSubmitting(true);
    setError(null);
    let result: Awaited<ReturnType<typeof authClient.organization.inviteMember>>;
    try {
      result = await authClient.organization.inviteMember({
        email: email.trim(),
        role,
        organizationId,
      });
    } catch {
      setError(TRANSPORT_ERROR);
      return;
    } finally {
      setSubmitting(false);
    }
    const { error: err } = result;
    if (err) {
      setError(
        err.code === "ORGANIZATION_MEMBERSHIP_LIMIT_REACHED"
          ? "Seat limit reached. Add seats in the customer portal to invite more members."
          : err.message ?? "Failed to send invitation",
      );
      return;
    }
    setSentTo(email.trim());
    setInvitingAnother(false);
    setEmail("");
    onInvited();
  }

  return (
    <ModalShell
      label="Invite member"
      panelRef={panelRef}
      panelClassName="w-full max-w-sm"
      onDismiss={busy ? undefined : onClose}
    >
      <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">
        Invite member
      </h2>
      <p className="mt-1 text-sm text-zinc-500">
        Invite someone to {workspace.name}.
      </p>
      {seats !== null && <p className="mt-1 text-sm text-zinc-500">Team seats: {memberCount}/{seats} used</p>}

      {atCap ? (
        <div className="mt-4 space-y-3">
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-700 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
            All {seats} seat{seats === 1 ? " is" : "s are"} in use. {canManageSeats
              ? "Add seats in the customer portal to send more invitations."
              : "Switch to this workspace in chat, then use the workspace switcher to manage seats."}
          </div>
          {seatsError && (
            <p
              className="text-xs text-red-600 dark:text-red-400"
              role="alert"
            >
              {seatsError}
            </p>
          )}
          <div className="flex gap-2">
            {canManageSeats && (
              <button
                type="button"
                onClick={manageSeats}
                disabled={managingSeats}
                className="flex-1 rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white disabled:opacity-50"
              >
                {managingSeats ? "Opening…" : "Manage seats"}
              </button>
            )}
            <button
              type="button"
              ref={cancelRef}
              onClick={onClose}
              className="rounded-lg border border-zinc-300 px-3 py-2 text-sm font-medium text-zinc-700 dark:border-zinc-700 dark:text-zinc-300"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : sentTo !== null && !invitingAnother ? (
        <div className="mt-4 space-y-3">
          <div className="rounded-lg border border-green-200 bg-green-50 p-3 text-sm text-green-700 dark:border-green-900 dark:bg-green-950 dark:text-green-300">
            Invitation sent to {sentTo}.
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => {
                setError(null);
                // "A fresh form" includes the role: a bulk admin invite
                // stays a deliberate per-invite choice, not a carried-over
                // default from the previous send.
                setRole("member");
                setInvitingAnother(true);
              }}
              className="flex-1 rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white"
            >
              Invite another
            </button>
            <button
              type="button"
              ref={doneRef}
              onClick={onClose}
              className="rounded-lg border border-zinc-300 px-3 py-2 text-sm font-medium text-zinc-700 dark:border-zinc-700 dark:text-zinc-300"
            >
              Done
            </button>
          </div>
        </div>
      ) : (
        <form onSubmit={submit} className="mt-4 space-y-3">
          {sentTo !== null && (
            <div className="rounded-lg border border-green-200 bg-green-50 p-3 text-sm text-green-700 dark:border-green-900 dark:bg-green-950 dark:text-green-300">
              Invitation sent to {sentTo}.
            </div>
          )}
          <input
            ref={emailRef}
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="teammate@example.com"
            className="w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
          />
          <select
            value={role}
            onChange={(e) => setRole(e.target.value as "member" | "admin")}
            className="w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
          >
            <option value="member">Member</option>
            <option value="admin">Admin</option>
          </select>
          {error && (
            <p className="text-xs text-red-600 dark:text-red-400">{error}</p>
          )}
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={submitting || !email.trim()}
              className="flex-1 rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white disabled:opacity-50"
            >
              {submitting ? "Sending…" : "Send invite"}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-zinc-300 px-3 py-2 text-sm font-medium text-zinc-700 dark:border-zinc-700 dark:text-zinc-300"
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </ModalShell>
  );
}
