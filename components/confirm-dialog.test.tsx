// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { ConfirmDialog } from "./confirm-dialog";

/**
 * The shared confirm shell's own contract (#518) — the affordance
 * semantics every converted surface exercises: the surface-specific
 * accessible name + verbatim message, the caller's confirm/confirming
 * labels, Escape and backdrop dismiss = cancel with the panel click
 * inert, the busy lock (buttons swap to their in-flight labels, disable,
 * and the dismissals go inert), and the #503 focus contract (opens on
 * Cancel, Tab trapped inside, close restores to the trigger). The
 * consumers' wiring (which ask each confirm fires) stays in their
 * suites.
 */

function renderDialog(overrides: {
  label?: string;
  message?: string;
  confirmLabel?: string;
  confirmingLabel?: string;
  tone?: "danger" | "primary";
  busy?: boolean;
  onConfirm?: () => void;
  onCancel?: () => void;
} = {}) {
  return render(
    <ConfirmDialog
      label={overrides.label ?? 'Take down "Weather Bot"'}
      message={
        overrides.message ??
        'Take down "Weather Bot"? The listing leaves the catalog.'
      }
      confirmLabel={overrides.confirmLabel ?? "Take down"}
      confirmingLabel={overrides.confirmingLabel ?? "Taking down…"}
      tone={overrides.tone}
      busy={overrides.busy ?? false}
      onConfirm={overrides.onConfirm ?? (() => {})}
      onCancel={overrides.onCancel ?? (() => {})}
    />,
  );
}

describe("ConfirmDialog — the shared confirm shell (#518)", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders the caller's accessible name, message, and confirm labels verbatim", () => {
    renderDialog();
    const dialog = screen.getByRole("dialog", {
      name: 'Take down "Weather Bot"',
    });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(
      within(dialog).getByText(
        'Take down "Weather Bot"? The listing leaves the catalog.',
      ),
    ).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(
      within(dialog).getByRole("button", { name: "Take down" }),
    ).toBeTruthy();
  });

  it("Escape and a backdrop click both dismiss = cancel; a click on the panel never does", () => {
    const onCancel = vi.fn();
    const view = renderDialog({ onCancel });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
    // The overlay IS the backdrop — a click on it cancels…
    fireEvent.click(view.container.firstElementChild as HTMLElement);
    expect(onCancel).toHaveBeenCalledTimes(2);
    // …but a click inside the panel is stopped and never reads as one.
    fireEvent.click(screen.getByRole("dialog"));
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it("tone: danger is the default; primary styles a consequential non-destructive action (#627)", () => {
    renderDialog();
    expect(
      screen.getByRole("button", { name: "Take down" }).className,
    ).toContain("bg-red-600");
    cleanup();
    renderDialog({ tone: "primary", confirmLabel: "Share on publish" });
    expect(
      screen.getByRole("button", { name: "Share on publish" }).className,
    ).toContain("bg-blue-600");
  });

  it("the confirm fires exactly once per click", () => {
    const onConfirm = vi.fn();
    renderDialog({ onConfirm });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Take down" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Take down" }));
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  it("an in-flight action locks the dialog: the confirming label + disabled buttons, Escape and backdrop inert", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const view = renderDialog({ busy: true, onConfirm, onCancel });
    const dialog = screen.getByRole("dialog");
    const cancelButton = within(dialog).getByRole("button", {
      name: "Cancel",
    }) as HTMLButtonElement;
    const busyButton = within(dialog).getByRole("button", {
      name: "Taking down…",
    }) as HTMLButtonElement;
    expect(cancelButton.disabled).toBe(true);
    expect(busyButton.disabled).toBe(true);
    // The dismissals lock with the buttons: the backdrop's handler is
    // unmounted and the Escape listener never attaches while busy.
    fireEvent.click(view.container.firstElementChild as HTMLElement);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCancel).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("re-arms after the round-trip lands: the buttons enable and the confirm fires", () => {
    const onConfirm = vi.fn();
    const view = renderDialog({ busy: true, onConfirm });
    view.rerender(
      <ConfirmDialog
        label='Take down "Weather Bot"'
        message='Take down "Weather Bot"? The listing leaves the catalog.'
        confirmLabel="Take down"
        confirmingLabel="Taking down…"
        busy={false}
        onConfirm={onConfirm}
        onCancel={() => {}}
      />,
    );
    const confirmButton = within(screen.getByRole("dialog")).getByRole(
      "button",
      { name: "Take down" },
    ) as HTMLButtonElement;
    expect(confirmButton.disabled).toBe(false);
    fireEvent.click(confirmButton);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

describe("ConfirmDialog — dialog focus management (#503)", () => {
  const mountedBackgrounds: HTMLButtonElement[] = [];
  afterEach(() => {
    cleanup();
    // cleanup() unmounts React trees but not manually-appended nodes —
    // without this a background button leaks into the next test's DOM.
    for (const el of mountedBackgrounds.splice(0)) el.remove();
  });

  /** A focusable element OUTSIDE the dialog — the background row action
   *  the issue calls out as reachable while a destructive ask is open. */
  function mountBackground(): HTMLButtonElement {
    const background = document.createElement("button");
    background.type = "button";
    background.textContent = "background row action";
    document.body.appendChild(background);
    mountedBackgrounds.push(background);
    return background;
  }

  it("opens with focus on Cancel — the safe action on a destructive ask", () => {
    renderDialog();
    const dialog = screen.getByRole("dialog");
    expect(document.activeElement).toBe(
      within(dialog).getByRole("button", { name: "Cancel" }),
    );
  });

  it("Tab cycles within the dialog and never reaches a background control", () => {
    const background = mountBackground();
    renderDialog();
    const dialog = screen.getByRole("dialog");
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    const confirm = within(dialog).getByRole("button", { name: "Take down" });
    // Forward from the last wraps to the first; Shift+Tab from the first
    // wraps to the last. The background row action is unreachable either
    // way — the modal ask holds the keyboard.
    fireEvent.keyDown(confirm, { key: "Tab" });
    expect(document.activeElement).toBe(cancel);
    fireEvent.keyDown(cancel, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(confirm);
    expect(document.activeElement).not.toBe(background);
  });

  it("closing returns focus to the control that opened the dialog", () => {
    const trigger = document.createElement("button");
    trigger.type = "button";
    document.body.appendChild(trigger);
    trigger.focus();
    const view = renderDialog();
    expect(document.activeElement).not.toBe(trigger);
    view.unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it("while busy (buttons disabled, nothing focusable) the trap keeps Tab inert", () => {
    const background = mountBackground();
    renderDialog({ busy: true });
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
});
