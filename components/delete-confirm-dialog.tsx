"use client";

import { buildAgentDeleteConfirmMessage } from "@/lib/catalog/delete-confirm";
import { ConfirmDialog } from "@/components/confirm-dialog";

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
 * (#501). Since #518 it is a thin adapter over the shared ConfirmDialog
 * shell (same overlay, panel and destructive-button treatment every
 * confirm now renders): its job is the copy single-sourcing — the
 * paragraph IS the single-sourced message (`buildAgentDeleteConfirmMessage`)
 * rendered verbatim and the accessible name is composed from the same
 * victim — so both delete surfaces stay word-for-word aligned and no
 * consumer ever forks the copy. Escape and a backdrop click both
 * dismiss = cancel; while the DELETE round-trip is in flight the
 * buttons and dismissals lock (the publish dialog's busy posture), so a
 * double-click can't fire the delete twice. Focus is managed by the
 * shared useDialogFocus (#503) through the shell: opens on Cancel — the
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
  return (
    <ConfirmDialog
      label={`Delete agent "${target.name}"`}
      message={buildAgentDeleteConfirmMessage(target.name, {
        liveCatalogListing: target.liveCatalogListing,
      })}
      confirmLabel="Delete"
      confirmingLabel="Deleting…"
      busy={deleting}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}
