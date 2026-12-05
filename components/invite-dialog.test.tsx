// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { InviteDialog } from "./invite-dialog";

/**
 * Component-level a11y wiring of the invite dialog (#539): the
 * role="dialog" + aria-modal render, the accessible name, the shared
 * useDialogFocus contract (opens on the email field, Tab trapped, focus
 * restored on close), the dismissal contracts pinned AS-IS (backdrop +
 * Cancel close, no Escape — #527 owns any Escape change), and the
 * success banner naming the recipient it actually emailed — including a
 * second invite after reopening (the open-gated body remount presents a
 * fresh form; the always-mounted body it replaced stranded the form
 * behind the stale banner until a page reload).
 *
 * The auth client and the orgs hook are mocked at the module boundary
 * (the dialog is a client component; the page owns the real hooks). RTL
 * cleanup runs in afterEach (vitest's `globals: false` disables
 * auto-cleanup). Follows the repo's component-test template
 * (components/publish-dialog.test.tsx).
 */

const { inviteMember, refreshOrgs } = vi.hoisted(() => ({
  inviteMember: vi.fn(async () => ({ error: null })),
  refreshOrgs: vi.fn(),
}));

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: { organization: { inviteMember } },
}));

vi.mock("@/lib/billing/use-orgs", () => ({
  // Self-host shape: seats null = unlimited, no cap banner, form shows.
  useOrgs: () => ({
    orgs: [
      {
        id: "org-1",
        name: "Tack UI",
        slug: "tack-ui",
        role: "owner",
        plan: "self-host",
        seats: null,
        memberCount: 3,
      },
    ],
    activeOrgId: "org-1",
    canCreateOrg: true,
    seats: null,
    memberCount: 3,
    refresh: refreshOrgs,
  }),
}));

type DialogProps = Parameters<typeof InviteDialog>[0];

function renderDialog(overrides: Partial<DialogProps> = {}) {
  const onClose = vi.fn();
  const renderResult = render(
    <InviteDialog open onClose={onClose} {...overrides} />,
  );
  return { renderResult, onClose };
}

function emailInput(): HTMLInputElement {
  return screen.getByPlaceholderText(
    "teammate@example.com",
    { exact: true },
  ) as HTMLInputElement;
}

describe("InviteDialog — the dialog role and its name (#539)", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders role=dialog + aria-modal, named for the heading it carries", () => {
    renderDialog();
    const dialog = screen.getByRole("dialog", { name: "Invite member" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
  });
});

describe("InviteDialog — focus management (#539)", () => {
  const mountedBackgrounds: HTMLButtonElement[] = [];
  afterEach(() => {
    cleanup();
    // cleanup() unmounts React trees but not manually-appended nodes —
    // without this a background button leaks into the next test's DOM.
    for (const el of mountedBackgrounds.splice(0)) el.remove();
  });
  beforeEach(() => {
    inviteMember.mockClear();
    refreshOrgs.mockClear();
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

  it("opens with focus on its first field (the email input)", () => {
    renderDialog();
    expect(document.activeElement).toBe(emailInput());
  });

  it("Tab cycles within the dialog and never reaches a background control", () => {
    const background = mountBackground();
    renderDialog();

    // Arm the submit (a typed recipient) so the cycle matches a real
    // filled form: email → role select → Send invite → Cancel. Forward
    // Tab from the last wraps to the first, Shift+Tab from the first
    // wraps to the last — the background page stays unreachable.
    fireEvent.change(emailInput(), { target: { value: "ada@test.dev" } });
    const cancel = screen.getByRole("button", { name: "Cancel" });
    fireEvent.keyDown(cancel, { key: "Tab" });
    expect(document.activeElement).toBe(emailInput());
    fireEvent.keyDown(emailInput(), { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(cancel);
    expect(document.activeElement).not.toBe(background);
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

  it("Escape stays this dialog's own business — the focus hook adds no dismissal", () => {
    const { onClose } = renderDialog();
    fireEvent.keyDown(document.body, { key: "Escape" });
    // Pinned as-is: this dialog's dismissal is backdrop + Cancel only;
    // the focus work must not change that (#527 owns any Escape change).
    expect(onClose).not.toHaveBeenCalled();
  });

  it("backdrop dismissal stays intact: the overlay closes, a click on the panel never does", () => {
    const { onClose, renderResult } = renderDialog();

    fireEvent.click(screen.getByRole("dialog", { name: "Invite member" }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(renderResult.container.firstElementChild as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("InviteDialog — the success banner names the recipient (#539)", () => {
  afterEach(() => {
    cleanup();
  });
  beforeEach(() => {
    inviteMember.mockClear();
    refreshOrgs.mockClear();
  });

  it("a successful invite renders the address it sent to — not “the invitee”", async () => {
    const { onClose } = renderDialog();

    fireEvent.change(emailInput(), { target: { value: "ada@test.dev" } });
    fireEvent.submit(
      document.querySelector("form") as HTMLFormElement,
    );

    await screen.findByText("Invitation sent to ada@test.dev.");
    // The bug this pins: the banner used to read the already-cleared
    // input state and fall back to "the invitee".
    expect(screen.queryByText(/the invitee/)).toBeNull();
    expect(inviteMember).toHaveBeenCalledWith({
      email: "ada@test.dev",
      role: "member",
    });
    expect(refreshOrgs).toHaveBeenCalled();
    // The banner replaces the form; the dialog stays open (dismissal is
    // the user's Cancel / backdrop).
    expect(screen.queryByRole("button", { name: /send invite/i })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("a second invite works: reopening presents a fresh form and names the second recipient", async () => {
    const { onClose, renderResult } = renderDialog();

    fireEvent.change(emailInput(), { target: { value: "ada@test.dev" } });
    fireEvent.submit(document.querySelector("form") as HTMLFormElement);
    await screen.findByText("Invitation sent to ada@test.dev.");

    // Close, then reopen: the body remounts — the stale banner must not
    // come back, and the form must be fresh (this used to strand the
    // dialog on the old banner until a page reload).
    renderResult.rerender(<InviteDialog open={false} onClose={onClose} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    renderResult.rerender(<InviteDialog open onClose={onClose} />);

    expect(screen.queryByText(/invitation sent/i)).toBeNull();
    expect(emailInput().value).toBe("");
    fireEvent.change(emailInput(), { target: { value: "grace@test.dev" } });
    fireEvent.submit(document.querySelector("form") as HTMLFormElement);
    await screen.findByText("Invitation sent to grace@test.dev.");
    expect(inviteMember).toHaveBeenLastCalledWith({
      email: "grace@test.dev",
      role: "member",
    });
  });
});
