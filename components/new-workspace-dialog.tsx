"use client";

import { useEffect, useRef, useState } from "react";
import { authClient } from "@/lib/auth/auth-client";
import { ModalShell } from "@/components/modal-shell";
import { useDialogFocus } from "@/components/use-dialog-focus";

/**
 * "New workspace" dialog — creates a new org (team workspace).
 *
 * Creating workspaces is always available and free (Vercel/GitHub model).
 * A Free workspace has 3 agents max, 1 member, no invites — harmless.
 * Upgrade it to Team from the workspace switcher's "Upgrade plan" button after
 * switching to it.
 *
 * On success, better-auth makes the new org active and the dialog
 * hard-navigates to /app so server components + the runner re-scope.
 *
 * Reached from the workspace switcher's "New workspace" button when
 * billing is configured, including users who only have one workspace.
 *
 * The `open` prop gates a mount, not a visibility flag: the wrapper
 * renders the body only while open, so the dialog's lifetime is exactly
 * the open — the lifecycle the shared useDialogFocus contract (#503) is
 * built on (capture the trigger at open, restore it at close, one trap
 * per mounted dialog) — and every open starts from a fresh name field
 * (#539).
 *
 * Focus (#539): role="dialog" + aria-modal named by the aria-label,
 * opens on the name field (the form convention's first field), Tab
 * trapped inside, restore on close. Dismissal (#563): backdrop click,
 * Escape and Cancel all close; Escape and the backdrop lock while the
 * create round-trip is in flight (the #527 idiom). A create that
 * resolves after the user dismissed the dialog is ignored — the success
 * path (close + `/app` navigation) is gated on the body still being
 * mounted (#578). The workspace still appears on the next load.
 */
export function NewWorkspaceDialog({
  open,
  onClose,
  workspaceSwitchHref,
}: {
  open: boolean;
  onClose: () => void;
  workspaceSwitchHref?: () => Promise<string>;
}) {
  if (!open) return null;
  return <NewWorkspaceDialogBody onClose={onClose} workspaceSwitchHref={workspaceSwitchHref} />;
}

function NewWorkspaceDialogBody({ onClose, workspaceSwitchHref }: {
  onClose: () => void;
  workspaceSwitchHref?: () => Promise<string>;
}) {
  const TRANSPORT_ERROR = "Couldn't reach the server — please try again.";
  const [name, setName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const panelRef = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  useDialogFocus(panelRef, { initialFocus: () => nameRef.current });

  // The create round-trip survives a dismissal (Cancel always closes),
  // but its completion must not close/navigate once the body is gone
  // (#578). The body is open-gated, so unmount is the dismissal signal.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Escape = the backdrop's dismissal (#563, the #527 idiom): `onClose`
  // gated on the same busy flag the overlay's onClick reads — the
  // listener detaches while the create round-trip is in flight,
  // mirroring the backdrop's `busy ? undefined : onClose`. The focus
  // hook owns only Tab (it ignores every other key), so this window
  // listener composes with the trap rather than fighting it.
  const busy = submitting;
  useEffect(() => {
    if (busy) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setSubmitting(true);
    setError(null);
    let result: Awaited<ReturnType<typeof authClient.organization.create>>;
    try {
      result = await authClient.organization.create({
        name: name.trim(),
        slug: name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
      });
    } catch {
      setError(TRANSPORT_ERROR);
      return;
    } finally {
      setSubmitting(false);
    }
    const { error: err } = result;
    if (err) {
      setError(err.message ?? "Failed to create workspace");
      return;
    }
    // The user dismissed the dialog while the create was in flight: skip
    // the close and the hard navigate. The new workspace is still there
    // on the next load (#578).
    if (!mounted.current) return;
    const destination = await workspaceSwitchHref?.() ?? "/app";
    if (!mounted.current) return;
    setName("");
    onClose();
    // Hard navigate so the new active org takes effect across the app. The
    // full reload is deliberate: it resets client state a router refresh
    // keeps — the CopilotKit provider's thread/agent selection and the
    // use-orgs module cache (loaded once per page load). The
    // `new URL(..., origin)` form stays non-static so the
    // relative-destination lint rule does not flag it.
    window.location.assign(new URL(destination, window.location.origin).href);
  }

  return (
    <ModalShell
      label="New workspace"
      panelRef={panelRef}
      panelClassName="w-full max-w-sm"
      onDismiss={busy ? undefined : onClose}
    >
      <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">
        New workspace
      </h2>
      <p className="mt-1 text-sm text-zinc-500">
        Workspaces start on the Free plan. Switch to a workspace and upgrade it to Team for collaboration.
      </p>

      <form onSubmit={submit} className="mt-4 space-y-3">
        <input
          ref={nameRef}
          type="text"
          required
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Workspace name"
          className="w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
        />
        {error && (
          <p className="text-xs text-red-600 dark:text-red-400">{error}</p>
        )}
        <div className="flex gap-2">
          <button
            type="submit"
            disabled={submitting || !name.trim()}
            className="flex-1 rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white disabled:opacity-50"
          >
            {submitting ? "Creating…" : "Create workspace"}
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
    </ModalShell>
  );
}
