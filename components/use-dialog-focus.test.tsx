// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { useDialogFocus } from "./use-dialog-focus";

/**
 * The shared dialog focus-management hook's own contract (#503) — the
 * behavior every app dialog inherits from it: initial focus placement
 * (explicit target, else the first focusable; a disabled/missing target
 * falls back), the Tab / Shift+Tab cycle that never escapes the panel,
 * the pull-back when focus drifted outside, Tab going inert when nothing
 * is focusable, re-placement on a resetKey change, and the restore to
 * the trigger on unmount. The consuming dialogs pin their own targets
 * (first field on forms, Cancel on confirms) in their suites.
 */

function Harness({
  initialFocusTarget,
  primaryDisabled,
  resetKey,
  offcycle,
}: {
  initialFocusTarget?: "primary" | "none";
  primaryDisabled?: boolean;
  resetKey?: string;
  offcycle?: boolean;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);
  useDialogFocus(panelRef, {
    initialFocus: () =>
      initialFocusTarget === "primary" ? primaryRef.current : null,
    resetKey,
  });
  return (
    <div>
      <button type="button" data-testid="background">
        background
      </button>
      <div ref={panelRef} role="dialog" aria-modal="true">
        <button type="button" data-testid="first">
          First
        </button>
        <button
          type="button"
          data-testid="primary"
          ref={primaryRef}
          disabled={primaryDisabled}
        >
          Primary
        </button>
        <button type="button" data-testid="last">
          Last
        </button>
        {offcycle && (
          <div tabIndex={-1} data-testid="offcycle">
            kept DOM focus, left the cycle
          </div>
        )}
      </div>
    </div>
  );
}

function EmptyHarness() {
  const panelRef = useRef<HTMLDivElement>(null);
  useDialogFocus(panelRef);
  return (
    <div ref={panelRef} role="dialog" aria-modal="true">
      <p>Loading…</p>
    </div>
  );
}

/** A focusable element OUTSIDE the dialog — the thing Tab must never
 *  reach (the background row action while a confirm is open). Mounted
 *  nodes are removed by the shared afterEach below. */
const mountedBackgrounds: HTMLButtonElement[] = [];
function mountBackground(): HTMLButtonElement {
  const background = document.createElement("button");
  background.type = "button";
  background.textContent = "background row action";
  document.body.appendChild(background);
  mountedBackgrounds.push(background);
  return background;
}

/** A trigger focused BEFORE the dialog mounts — the open path's restore
 *  target. Returns its cleanup. */
function mountFocusedTrigger(): {
  trigger: HTMLButtonElement;
  dispose: () => void;
} {
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.textContent = "row action";
  document.body.appendChild(trigger);
  trigger.focus();
  return { trigger, dispose: () => trigger.remove() };
}

describe("useDialogFocus — the shared dialog focus contract (#503)", () => {
  afterEach(() => {
    cleanup();
    // cleanup() unmounts React trees but not manually-appended nodes —
    // without this a background button leaks into the next test's DOM.
    for (const el of mountedBackgrounds.splice(0)) el.remove();
  });

  it("initial focus lands on the explicit target", () => {
    render(<Harness initialFocusTarget="primary" />);
    expect(document.activeElement).toBe(screen.getByTestId("primary"));
  });

  it("without an explicit target it falls back to the first focusable", () => {
    render(<Harness />);
    expect(document.activeElement).toBe(screen.getByTestId("first"));
  });

  it("an explicit target that is disabled falls back to the first focusable", () => {
    render(<Harness initialFocusTarget="primary" primaryDisabled />);
    expect(document.activeElement).toBe(screen.getByTestId("first"));
  });

  it("Tab wraps from the last focusable back to the first — never outside", () => {
    const background = mountBackground();
    render(<Harness />);
    const last = screen.getByTestId("last");
    last.focus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByTestId("first"));
    expect(document.activeElement).not.toBe(background);
  });

  it("Shift+Tab wraps from the first focusable forward to the last", () => {
    const background = mountBackground();
    render(<Harness />);
    const first = screen.getByTestId("first");
    first.focus();
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(screen.getByTestId("last"));
    expect(document.activeElement).not.toBe(background);
  });

  it("focus that drifted outside is pulled back in at the nearest edge", () => {
    const background = mountBackground();
    render(<Harness />);
    // Forward Tab from outside lands on the first; Shift+Tab on the last.
    fireEvent.keyDown(background, { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByTestId("first"));
    fireEvent.keyDown(background, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(screen.getByTestId("last"));
  });

  it("focus inside the panel on an element that left the cycle is pulled back too", () => {
    // The disabled-mid-flight case: a control that keeps DOM focus but
    // left the Tab cycle (disabled, or tabindex=-1). Native Tab from it
    // would move from wherever it sits — in Chrome/WebKit, out to
    // browser chrome — so the trap's drift branch must catch it.
    mountBackground();
    render(<Harness offcycle />);
    screen.getByTestId("offcycle").focus();
    fireEvent.keyDown(screen.getByTestId("offcycle"), { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByTestId("first"));
    screen.getByTestId("offcycle").focus();
    fireEvent.keyDown(screen.getByTestId("offcycle"), {
      key: "Tab",
      shiftKey: true,
    });
    expect(document.activeElement).toBe(screen.getByTestId("last"));
  });

  it("with nothing focusable, Tab stays inert instead of escaping", () => {
    const background = mountBackground();
    render(<EmptyHarness />);
    // jsdom performs no focus traversal on a synthetic keydown, so "the
    // active element didn't move" proves nothing — the honest pin for
    // "inert" is the trap cancelling the (cancelable) event; a deleted
    // handler fails this, because nothing else calls preventDefault.
    const event = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    const preventDefault = vi.spyOn(event, "preventDefault");
    document.body.dispatchEvent(event);
    expect(preventDefault).toHaveBeenCalled();
    expect(document.activeElement).not.toBe(background);
  });

  it("a resetKey change re-places initial focus; the trigger claim survives", () => {
    const { rerender } = render(<Harness initialFocusTarget="primary" resetKey="a" />);
    expect(document.activeElement).toBe(screen.getByTestId("primary"));
    // Focus wanders inside the dialog, then the "pane" changes…
    screen.getByTestId("last").focus();
    rerender(<Harness initialFocusTarget="primary" resetKey="b" />);
    expect(document.activeElement).toBe(screen.getByTestId("primary"));
    // …and the close still restores (verified in the consuming suites).
  });

  it("unmount restores focus to the element that had it on mount", () => {
    const { trigger, dispose } = mountFocusedTrigger();
    const view = render(<Harness initialFocusTarget="primary" />);
    expect(document.activeElement).not.toBe(trigger);
    view.unmount();
    expect(document.activeElement).toBe(trigger);
    dispose();
  });

  it("a restore target that left the document is skipped, not crashed on", () => {
    const { trigger, dispose } = mountFocusedTrigger();
    const view = render(<Harness />);
    dispose();
    view.unmount();
    expect(document.activeElement).not.toBe(trigger);
  });
});
