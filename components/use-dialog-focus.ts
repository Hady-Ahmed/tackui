"use client";

/**
 * useDialogFocus — the shared focus-management behavior for the app's
 * hand-rolled dialogs (#503): initial focus placement on open, a Tab /
 * Shift+Tab trap while open, and focus restored to the trigger on close.
 * Escape and backdrop dismissal stay each dialog's own logic — this hook
 * never touches them.
 *
 * Contract:
 * - **Open (mount)** — the currently-focused element is captured as the
 *   restore target (the control that opened the dialog), then initial
 *   focus is placed: the `initialFocus()` element when it resolves to a
 *   focusable one, else the first focusable inside the container.
 * - **While open** — Tab and Shift+Tab cycle within the container,
 *   wrapping at both ends; focus that drifted outside (the browser's
 *   landing spot, a click on surrounding text) is pulled back to the
 *   nearest edge. A dialog with nothing focusable (a loading state, or a
 *   fully locked confirm) keeps Tab inert rather than letting it reach
 *   the background page.
 * - **Pane switches** — a `resetKey` change re-runs initial placement
 *   WITHOUT re-capturing the restore target: the trigger keeps its claim
 *   on the close restore.
 * - **Close (unmount)** — focus returns to the captured element when it
 *   is still connected.
 * - **One trap at a time** — the trap is a document-level capture
 *   listener; consumers must not co-mount (the app's dialogs are
 *   state-driven single-dialog renders), or two traps fight over Tab.
 *
 * Testing note: placement (and resetKey re-placement) runs in a passive
 * effect, so a dialog that opens asynchronously can be in the DOM — and
 * RTL's `findBy*`/`waitFor` poll can resolve on it — before the effect
 * has flushed. Tests asserting placement after an async open must await
 * it (`await waitFor(() => expect(document.activeElement)...)) rather
 * than asserting on the resolved element (#543, #555).
 *
 * Initial-focus choice per dialog kind (the convention the app's dialogs
 * follow, and the one for dialogs added after #503): forms focus their
 * first field; confirms focus Cancel — the safe action, so Enter can't
 * fire the destructive or committed action by accident; panes without a
 * natural target take the first-focusable fallback.
 */

import { useEffect, useRef, type RefObject } from "react";

/** What Tab can reach, without requiring layout measurements. */
const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "details > summary:first-of-type:not([tabindex='-1'])",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

function isFocusable(el: HTMLElement): boolean {
  if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true" || el.matches(":disabled")) {
    return false;
  }
  // In a closed disclosure, only its summary participates in Tab order.
  for (let details = el.closest("details:not([open])"); details;
    details = details.parentElement?.closest("details:not([open])") ?? null) {
    if (!details.querySelector(":scope > summary")?.contains(el)) return false;
  }
  return true;
}

function focusables(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ).filter(isFocusable);
}

export function useDialogFocus<T extends HTMLElement>(
  containerRef: RefObject<T | null>,
  {
    initialFocus,
    resetKey,
  }: {
    /** Where initial focus lands, evaluated at placement time. Return
     *  null to take the first-focusable fallback. */
    initialFocus?: () => T | HTMLElement | null;
    /** Re-run initial placement when this changes (a pane switch inside
     *  one long-lived dialog); the restore target is NOT re-captured. */
    resetKey?: string | null;
  } = {},
): void {
  // The latest placement picker without making it a hook dependency —
  // callers close over render state (e.g. the active pane).
  const initialFocusRef = useRef(initialFocus);
  useEffect(() => {
    initialFocusRef.current = initialFocus;
  });

  // Capture the trigger on mount; restore it on unmount (the close).
  // Declared BEFORE the placement effect so the capture reads the
  // trigger's focus before initial placement moves it.
  const restoreRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const active = document.activeElement;
    restoreRef.current =
      active instanceof HTMLElement && active !== document.body
        ? active
        : null;
    return () => {
      const el = restoreRef.current;
      if (el && el.isConnected) el.focus();
    };
  }, []);

  // Initial placement on mount, re-run on a resetKey change.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const explicit = initialFocusRef.current?.() ?? null;
    const target =
      explicit && isFocusable(explicit)
        ? explicit
        : (focusables(container)[0] ?? null);
    target?.focus();
  }, [containerRef, resetKey]);

  // The trap: Tab / Shift+Tab cycle inside the container while open.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const container = containerRef.current;
      if (!container) return;
      const cycle = focusables(container);
      if (cycle.length === 0) {
        // Nothing Tab can reach while open: stay inert rather than let
        // focus escape into the background page.
        e.preventDefault();
        return;
      }
      const first = cycle[0];
      const last = cycle[cycle.length - 1];
      const active = document.activeElement;
      if (
        !(active instanceof HTMLElement) ||
        !container.contains(active) ||
        !cycle.includes(active)
      ) {
        // Focus is outside the cycle — outside the container entirely,
        // or inside it on an element that just left the cycle (a control
        // disabled mid-flight keeps DOM focus). Pull it back in at the
        // nearest edge instead of letting native Tab move from wherever
        // it sits (which can reach browser chrome).
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
        return;
      }
      if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    // Capture phase: the trap owns Tab no matter where focus sits.
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [containerRef]);
}
