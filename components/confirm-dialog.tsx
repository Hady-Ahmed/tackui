"use client";

import { useEffect, useRef } from "react";
import { ModalShell } from "@/components/modal-shell";
import { useDialogFocus } from "@/components/use-dialog-focus";

/**
 * ConfirmDialog — the app's styled confirm shell (#518), extracted from
 * the agent delete dialog (#484/#501) so every destructive ask renders
 * the same chrome (since #552 the shared ModalShell): a centered panel
 * over a dimmed backdrop, one paragraph of surface-specific copy, a
 * Cancel button and one consequential action (danger-toned by default —
 * a caller may ask for a primary-toned action instead when the confirm
 * is consequential but not destructive, e.g. enabling a private corpus's
 * shareable-on-publish, #627). Escape and a backdrop click
 * both dismiss = cancel; while the confirmed action's round-trip is in
 * flight (`busy`) the buttons and dismissals lock (the publish dialog's
 * busy posture), so a double-click can't fire the action twice. Focus is managed by the
 * shared useDialogFocus (#503): opens on Cancel — the safe action on a
 * destructive ask, so Enter can't confirm by accident — traps Tab while
 * open, and returns focus to the control that opened it on close.
 *
 * The copy is NEVER composed here: the caller passes the message and the
 * accessible name (what tests and e2e locate the dialog by through its
 * `role="dialog"` label), both surface-specific. The agent delete's
 * dialog (components/delete-confirm-dialog.tsx) is this shell carrying
 * its single-sourced message; the conversation, API-key, connector,
 * KB-document and catalog deletes plus the takedown asks are direct
 * consumers.
 */
export function ConfirmDialog({
  label,
  message,
  confirmLabel,
  confirmingLabel,
  tone = "danger",
  busy,
  onConfirm,
  onCancel,
}: {
  /** The dialog's accessible name — the `aria-label` its
   *  role="dialog" is located by ("Delete agent "X"", "Take down
   *  "X""). */
  label: string;
  /** The ask — rendered verbatim as the panel's one paragraph. */
  message: string;
  /** The confirmed action's label ("Delete", "Take down"). */
  confirmLabel: string;
  /** Its in-flight label ("Deleting…", "Taking down…"). */
  confirmingLabel: string;
  /** The confirm button's weight: `danger` (default — deletes and
   *  takedowns) or `primary` (consequential but non-destructive, e.g.
   *  sharing a KB on publish, #627). */
  tone?: "danger" | "primary";
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  useDialogFocus(panelRef, { initialFocus: () => cancelButtonRef.current });
  useEffect(() => {
    if (busy) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);

  return (
    <ModalShell
      label={label}
      panelRef={panelRef}
      panelClassName="max-h-[90vh] w-full max-w-lg overflow-y-auto"
      onDismiss={busy ? undefined : onCancel}
    >
      <p className="text-sm text-zinc-600 dark:text-zinc-300">{message}</p>
      <div className="mt-5 flex justify-end gap-2">
        <button
          type="button"
          ref={cancelButtonRef}
          onClick={onCancel}
          disabled={busy}
          className="rounded-lg border border-zinc-200 px-4 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={onConfirm}
          disabled={busy}
          className={`rounded-lg px-4 py-2 text-sm font-medium text-white transition-colors disabled:opacity-50 ${
            tone === "primary"
              ? "bg-blue-600 hover:bg-blue-700"
              : "bg-red-600 hover:bg-red-700"
          }`}
        >
          {busy ? confirmingLabel : confirmLabel}
        </button>
      </div>
    </ModalShell>
  );
}
