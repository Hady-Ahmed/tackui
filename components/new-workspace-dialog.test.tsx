// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NewWorkspaceDialog } from "./new-workspace-dialog";

/**
 * Component-level a11y wiring of the new-workspace dialog (#539): the
 * role="dialog" + aria-modal render, the accessible name, and the shared
 * useDialogFocus contract (opens on the name field — the form
 * convention's first field — Tab trapped, focus restored on close). The
 * dismissal contract (#563): backdrop, Escape and Cancel close; Escape
 * and the backdrop lock while the create round-trip is in flight.
 *
 * The auth client is mocked at the module boundary (the dialog is a
 * client component; the page owns the real hook); no create round-trip
 * runs in these tests (the success path hard-navigates — out of scope
 * here). RTL cleanup runs in afterEach (vitest's `globals: false`
 * disables auto-cleanup). Follows the repo's component-test template
 * (components/publish-dialog.test.tsx).
 */

const { createOrg } = vi.hoisted(() => ({
  createOrg: vi.fn(async () => ({ error: null })),
}));

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: { organization: { create: createOrg } },
}));

type DialogProps = Parameters<typeof NewWorkspaceDialog>[0];

function renderDialog(overrides: Partial<DialogProps> = {}) {
  const onClose = vi.fn();
  const renderResult = render(
    <NewWorkspaceDialog open onClose={onClose} {...overrides} />,
  );
  return { renderResult, onClose };
}

function nameInput(): HTMLInputElement {
  return screen.getByPlaceholderText(
    "Workspace name",
    { exact: true },
  ) as HTMLInputElement;
}

describe("NewWorkspaceDialog — the dialog role and its name (#539)", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders role=dialog + aria-modal, named for the heading it carries", () => {
    renderDialog();
    const dialog = screen.getByRole("dialog", { name: "New workspace" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
  });
});

describe("NewWorkspaceDialog — focus management (#539)", () => {
  const mountedBackgrounds: HTMLButtonElement[] = [];
  afterEach(() => {
    cleanup();
    // cleanup() unmounts React trees but not manually-appended nodes —
    // without this a background button leaks into the next test's DOM.
    for (const el of mountedBackgrounds.splice(0)) el.remove();
  });
  beforeEach(() => {
    createOrg.mockClear();
  });

  /** A focusable element OUTSIDE the dialog — the background page Tab
   *  must never reach while the dialog claims aria-modal. */
  function mountBackground(): HTMLButtonElement {
    const background = document.createElement("button");
    background.type = "button";
    background.textContent = "background menu item";
    document.body.appendChild(background);
    mountedBackgrounds.push(background);
    return background;
  }

  it("opens with focus on its first field (the name input)", () => {
    renderDialog();
    expect(document.activeElement).toBe(nameInput());
  });

  it("Tab cycles within the dialog and never reaches a background control", () => {
    const background = mountBackground();
    renderDialog();

    // Arm the submit (a typed name) so the cycle matches a real filled
    // form: name → Create workspace → Cancel. Forward Tab from the last
    // wraps to the first, Shift+Tab from the first wraps to the last —
    // the background page stays unreachable.
    fireEvent.change(nameInput(), { target: { value: "Design" } });
    const cancel = screen.getByRole("button", { name: "Cancel" });
    fireEvent.keyDown(cancel, { key: "Tab" });
    expect(document.activeElement).toBe(nameInput());
    fireEvent.keyDown(nameInput(), { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(cancel);
    expect(document.activeElement).not.toBe(background);
    expect(createOrg).not.toHaveBeenCalled();
  });

  it("closing returns focus to the control that opened the dialog", () => {
    const trigger = document.createElement("button");
    trigger.type = "button";
    document.body.appendChild(trigger);
    trigger.focus();
    const { renderResult } = renderDialog();

    renderResult.unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it("Escape dismisses the dialog (#563) — the same close the backdrop performs", () => {
    const { onClose } = renderDialog();
    fireEvent.keyDown(window, { key: "Escape" });
    // #563 flipped this suite's deliberate no-op pin: Escape now
    // dismisses the dialog exactly like the backdrop click (same
    // onClose).
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Escape and the backdrop are inert while a create is in flight — Cancel still closes", async () => {
    // The create round-trip never resolves, so `submitting` — the flag
    // the overlay's onClick and the Escape listener both gate on — stays
    // true for the whole assertion.
    createOrg.mockImplementationOnce(() => new Promise<never>(() => {}));
    const { onClose, renderResult } = renderDialog();

    fireEvent.change(nameInput(), { target: { value: "Design" } });
    fireEvent.submit(document.querySelector("form") as HTMLFormElement);
    await waitFor(() => {
      const creating = screen.getByRole("button", {
        name: "Creating…",
      }) as HTMLButtonElement;
      expect(creating.disabled).toBe(true);
    });

    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(renderResult.container.firstElementChild as HTMLElement);
    // Mirrors the overlay's busy suppression: neither dismissal lands
    // while the round-trip is in flight.
    expect(onClose).not.toHaveBeenCalled();

    const cancel = screen.getByRole("button", {
      name: "Cancel",
    }) as HTMLButtonElement;
    expect(cancel.disabled).toBe(false);
    fireEvent.click(cancel);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("backdrop dismissal stays intact: the overlay closes, a click on the panel never does", () => {
    const { onClose, renderResult } = renderDialog();

    fireEvent.click(screen.getByRole("dialog", { name: "New workspace" }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(renderResult.container.firstElementChild as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
