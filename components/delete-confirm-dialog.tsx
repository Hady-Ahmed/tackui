"use client";

import { useEffect, useRef } from "react";
import { buildAgentDeleteConfirmMessage } from "@/lib/catalog/delete-confirm";
import { useDialogFocus } from "@/components/use-dialog-focus";

/** What the dialog renders the ask from: the agent's display name and
 *  whether the ask-time publish-state read answered a live catalog
 *  listing — the blast-radius line fires only on that answer (unknown
 *  states never claim one, #432). Parents keep anything else their
 *  delete needs (e.g. the id the DELETE call addresses) in their own
 *  captured target type; this is the shared, minimal slice. */
export type DeleteConfirmTarget = {
  name: string;
  liveCatalogListing: boolean;
};

/**
 * The agent delete-confirm dialog — the styled replacement for the
 * native `confirm()` on BOTH delete surfaces: the /agents row action
 * (#484) and the builder form's edit-panel "Delete agent" button
 * (#501), mirroring the publish dialog's unpublish confirm (same
 * overlay, panel and destructive-button treatment). The paragraph IS
 * the single-sourced message (`buildAgentDeleteConfirmMessage`)
 * rendered verbatim — the copy is never forked into this component, so
 * both delete surfaces stay word-for-word aligned. Escape and a
 * backdrop click both dismiss = cancel; while the DELETE round-trip is
 * in flight the buttons and dismissals lock (the publish dialog's busy
 * posture), so a double-click can't fire the delete twice. Focus is
 * managed by the shared useDialogFocus (#503): opens on Cancel — the
 * safe action on a destructive ask, so Enter can't delete by accident —
 * traps Tab while open, and returns focus to the control that opened it
 * on close.
 */
export function DeleteConfirmDialog({
  target,
  deleting,
  onConfirm,
  onCancel,
}: {
  target: DeleteConfirmTarget;
  deleting: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  useDialogFocus(panelRef, { initialFocus: () => cancelButtonRef.current });
  useEffect(() => {
    if (deleting) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [deleting, onCancel]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={deleting ? undefined : onCancel}
    >
      <div
        ref={panelRef}
        className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl border border-zinc-200 bg-white p-6 shadow-xl dark:border-zinc-800 dark:bg-zinc-950"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={`Delete agent "${target.name}"`}
      >
        <p className="text-sm text-zinc-600 dark:text-zinc-300">
          {buildAgentDeleteConfirmMessage(target.name, {
            liveCatalogListing: target.liveCatalogListing,
          })}
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            ref={cancelButtonRef}
            onClick={onCancel}
            disabled={deleting}
            className="rounded-lg border border-zinc-200 px-4 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={deleting}
            className="rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-red-700 disabled:opacity-50"
          >
            {deleting ? "Deleting…" : "Delete"}
          </button>
        </div>
      </div>
    </div>
  );
}
