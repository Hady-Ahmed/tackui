"use client";

import type { ReactNode, RefObject } from "react";

/**
 * ModalShell — the one chrome every dialog in the app renders (#552): a
 * centered panel over a dimmed backdrop, the panel's base styling, the
 * backdrop click-through/stop-propagation pair, and the dialog role +
 * accessible name. The eight hand-written copies (ConfirmDialog plus the
 * seven standalone dialogs) had already drifted-prone chrome; this owns
 * only what was genuinely common and deliberately does NOT own:
 *
 * - **Panel width, height and scrolling** — `panelClassName` carries each
 *   pane's own `max-w-*` / `max-h-[90vh] overflow-y-auto`, so no pane's
 *   layout is normalized.
 * - **Focus** — the caller keeps `useDialogFocus(panelRef, …)` wired to
 *   the panel node the shell mounts through `panelRef`; the ref stays on
 *   the panel, not a wrapper, so initial placement and the Tab trap see
 *   the same DOM node they always have.
 * - **Escape** — each dialog owns its own listener (#527/#563); the shell
 *   never adds, removes or centralizes one.
 *
 * A backdrop click is the caller's dismissal: pass `undefined` while the
 * pane is busy to lock it exactly as the dialog did before the shell. A
 * click on the panel is always stopped, so it never reads as a backdrop
 * click.
 */
export function ModalShell({
  label,
  panelRef,
  panelClassName,
  onDismiss,
  children,
}: {
  /** The dialog's accessible name — the `aria-label` its role="dialog"
   *  is located by. */
  label: string;
  /** The caller's focus container; `useDialogFocus` keeps its panel ref
   *  on this node. */
  panelRef: RefObject<HTMLDivElement | null>;
  /** The pane's own LAYOUT classes only (width, max-height, scrolling),
   *  appended to the shared panel chrome. Never pass chrome here
   *  (`bg-*`, `rounded-*`, `border-*`, `p-*`, `shadow-*`, dark variants):
   *  per-site chrome would reintroduce the drift this shell removes —
   *  a base-chrome fix would land here but not on the overriding site. */
  panelClassName: string;
  /** The backdrop click's dismissal, or `undefined` to lock it. */
  onDismiss: (() => void) | undefined;
  children: ReactNode;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={onDismiss}
    >
      <div
        ref={panelRef}
        className={`rounded-xl border border-zinc-200 bg-white p-6 shadow-xl dark:border-zinc-800 dark:bg-zinc-950 ${panelClassName}`}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={label}
      >
        {children}
      </div>
    </div>
  );
}
