// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { DeleteConfirmDialog } from "./delete-confirm-dialog";
import { buildAgentDeleteConfirmMessage } from "@/lib/catalog/delete-confirm";

/**
 * The shared delete-confirm dialog's own contract — the affordance
 * semantics both delete surfaces exercise through their consumer suites
 * (the /agents row action, #484; the builder form's edit panel, #501),
 * pinned here directly: the verbatim single-sourced copy for BOTH
 * branches (the copy assertion calls buildAgentDeleteConfirmMessage
 * itself, so a forked render fails), Escape and backdrop dismiss =
 * cancel with the panel click inert, the busy lock, and the #503 focus
 * contract (opens on Cancel, Tab trapped inside, close restores to the
 * trigger). The consumers' wiring (which delete each confirm fires)
 * stays in their suites.
 */

const target = { name: "Research Agent", liveCatalogListing: false };

function renderDialog(overrides: {
  deleting?: boolean;
  onConfirm?: () => void;
  onCancel?: () => void;
  target?: typeof target;
} = {}) {
  return render(
    <DeleteConfirmDialog
      target={overrides.target ?? target}
      deleting={overrides.deleting ?? false}
      onConfirm={overrides.onConfirm ?? (() => {})}
      onCancel={overrides.onCancel ?? (() => {})}
    />,
  );
}

describe("DeleteConfirmDialog — the shared agent delete-confirm (#484, #501)", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders the single-sourced message verbatim for both copy branches, with the dialog semantics and button treatment", () => {
    for (const liveCatalogListing of [false, true]) {
      renderDialog({ target: { name: "Research Agent", liveCatalogListing } });
      const dialog = screen.getByRole("dialog", {
        name: 'Delete agent "Research Agent"',
      });
      expect(dialog.getAttribute("aria-modal")).toBe("true");
      // The paragraph IS the single-sourced message, never a fork —
      // asserted through the composing function itself.
      expect(
        within(dialog).getByText(
          buildAgentDeleteConfirmMessage("Research Agent", { liveCatalogListing }),
        ),
      ).toBeTruthy();
      expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeTruthy();
      expect(within(dialog).getByRole("button", { name: "Delete" })).toBeTruthy();
      cleanup();
    }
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

  it("an in-flight DELETE locks the dialog: 'Deleting…' + disabled buttons, Escape and backdrop inert", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const view = renderDialog({ deleting: true, onConfirm, onCancel });
    const dialog = screen.getByRole("dialog");
    const cancelButton = within(dialog).getByRole("button", {
      name: "Cancel",
    }) as HTMLButtonElement;
    const deletingButton = within(dialog).getByRole("button", {
      name: "Deleting…",
    }) as HTMLButtonElement;
    expect(cancelButton.disabled).toBe(true);
    expect(deletingButton.disabled).toBe(true);
    // The dismissals lock with the buttons: the backdrop's handler is
    // unmounted and the Escape listener never attaches while deleting.
    fireEvent.click(view.container.firstElementChild as HTMLElement);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCancel).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("re-arms after the round-trip lands: the buttons enable and the confirm fires", () => {
    const onConfirm = vi.fn();
    const view = renderDialog({ deleting: true, onConfirm });
    view.rerender(
      <DeleteConfirmDialog
        target={target}
        deleting={false}
        onConfirm={onConfirm}
        onCancel={() => {}}
      />,
    );
    const deleteButton = within(screen.getByRole("dialog")).getByRole(
      "button",
      { name: "Delete" },
    ) as HTMLButtonElement;
    expect(deleteButton.disabled).toBe(false);
    fireEvent.click(deleteButton);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

describe("DeleteConfirmDialog — dialog focus management (#503)", () => {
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
    const del = within(dialog).getByRole("button", { name: "Delete" });
    // Forward from the last wraps to the first; Shift+Tab from the first
    // wraps to the last. The background row action is unreachable either
    // way — the modal ask holds the keyboard.
    fireEvent.keyDown(del, { key: "Tab" });
    expect(document.activeElement).toBe(cancel);
    fireEvent.keyDown(cancel, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(del);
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

  it("while the DELETE is in flight the trap keeps Tab inert (buttons disabled, nothing focusable)", () => {
    const background = mountBackground();
    renderDialog({ deleting: true });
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

  it("Escape and backdrop dismissal stay intact: Escape cancels and the panel click never does", () => {
    const onCancel = vi.fn();
    const view = renderDialog({ onCancel });
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
    // The panel itself is still not a backdrop.
    fireEvent.click(screen.getByRole("dialog"));
    expect(onCancel).toHaveBeenCalledTimes(1);
    // The overlay still is.
    fireEvent.click(view.container.firstElementChild as HTMLElement);
    expect(onCancel).toHaveBeenCalledTimes(2);
  });
});
