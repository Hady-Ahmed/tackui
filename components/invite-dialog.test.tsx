// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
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
 * The at-cap pane (#551) keeps a Cancel exit and offers a Manage seats
 * path to the Stripe portal, so the dialog is never a focus dead end.
 *
 * The auth client and the orgs hook are mocked at the module boundary
 * (the dialog is a client component; the page owns the real hooks). RTL
 * cleanup runs in afterEach (vitest's `globals: false` disables
 * auto-cleanup). Follows the repo's component-test template
 * (components/publish-dialog.test.tsx).
 */

const { inviteMember, refreshOrgs, orgState } = vi.hoisted(() => ({
  inviteMember: vi.fn(async () => ({ error: null })),
  refreshOrgs: vi.fn(),
  // Mutable per-test seat shape: self-host (null) by default, at-cap when
  // a test sets seats === memberCount.
  orgState: { seats: null as number | null, memberCount: 3 },
}));

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: { organization: { inviteMember } },
}));

vi.mock("@/lib/billing/use-orgs", () => ({
  useOrgs: () => ({
    orgs: [
      {
        id: "org-1",
        name: "Tack UI",
        slug: "tack-ui",
        role: "owner",
        plan: "self-host",
        seats: orgState.seats,
        memberCount: orgState.memberCount,
      },
    ],
    activeOrgId: "org-1",
    canCreateOrg: true,
    seats: orgState.seats,
    memberCount: orgState.memberCount,
    refresh: refreshOrgs,
  }),
}));

// Runs before each describe's own beforeEach: every test starts on the
// self-host (unlimited) shape unless it opts into a cap.
beforeEach(() => {
  orgState.seats = null;
  orgState.memberCount = 3;
});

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

describe("InviteDialog — the at-cap pane keeps an exit and a seat path (#551)", () => {
  const originalLocation = window.location;
  const mountedBackgrounds: HTMLButtonElement[] = [];
  let assign: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    inviteMember.mockClear();
    refreshOrgs.mockClear();
    orgState.seats = 3;
    orgState.memberCount = 3;
    // `delete window.location` works because vitest's jsdom worker
    // installs `location` on the global with `configurable: true` (its
    // populateGlobal shim), and in this environment `window` IS that
    // global — NOT because jsdom itself makes `window.location`
    // replaceable (jsdom 31 defines it non-configurable). The stub
    // therefore rides vitest's global shim; if that shim changes, swap
    // this for vi.stubGlobal or a navigation spy.
    assign = vi.fn();
    delete (window as { location?: Location }).location;
    (window as { location?: Location }).location = {
      assign,
    } as unknown as Location;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    cleanup();
    delete (window as { location?: Location }).location;
    (window as { location?: Location }).location = originalLocation;
    for (const el of mountedBackgrounds.splice(0)) el.remove();
  });

  function mountBackground(): HTMLButtonElement {
    const background = document.createElement("button");
    background.type = "button";
    background.textContent = "background menu item";
    document.body.appendChild(background);
    mountedBackgrounds.push(background);
    return background;
  }

  it("renders the cap banner, Manage seats and Cancel — focus lands on Cancel", () => {
    renderDialog();

    expect(screen.getByText(/You've used all 3 seats\./)).toBeTruthy();
    expect(screen.queryByPlaceholderText("teammate@example.com")).toBeNull();
    const manage = screen.getByRole("button", {
      name: "Manage seats",
    }) as HTMLButtonElement;
    const cancel = screen.getByRole("button", {
      name: "Cancel",
    }) as HTMLButtonElement;
    expect(manage.disabled).toBe(false);
    expect(cancel.disabled).toBe(false);
    // The pane has a focusable exit, and initial focus is the safe action.
    expect(document.activeElement).toBe(cancel);
  });

  it("cycles Tab within the at-cap pane and never reaches the background", () => {
    const background = mountBackground();
    renderDialog();
    const manage = screen.getByRole("button", { name: "Manage seats" });
    const cancel = screen.getByRole("button", { name: "Cancel" });

    fireEvent.keyDown(cancel, { key: "Tab" });
    expect(document.activeElement).toBe(manage);
    fireEvent.keyDown(manage, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(cancel);
    expect(document.activeElement).not.toBe(background);
  });

  it("a seats value that resolves after mount moves focus into the at-cap pane — and close still restores the original trigger", async () => {
    // The motivating resetKey case: the dialog opens on the normal form
    // (seats not loaded yet), then the live seats value arrives and the
    // form swaps out for the at-cap pane.
    orgState.seats = null;
    const trigger = mountBackground();
    trigger.textContent = "Invite member";
    trigger.focus();
    const { onClose, renderResult } = renderDialog();
    expect(document.activeElement).toBe(emailInput());

    orgState.seats = 3;
    orgState.memberCount = 3;
    renderResult.rerender(<InviteDialog open onClose={onClose} />);

    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Cancel" }),
      ),
    );
    expect(screen.queryByPlaceholderText("teammate@example.com")).toBeNull();

    // The pane switch re-places focus but must NOT re-capture the restore
    // target: close still returns to the trigger that opened the dialog.
    renderResult.unmount();
    expect(document.activeElement).toBe(trigger);
  });

  it("Manage seats opens the billing portal and navigates to its URL", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ url: "https://billing.stripe.com/x" }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    renderDialog();

    fireEvent.click(screen.getByRole("button", { name: "Manage seats" }));

    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith("https://billing.stripe.com/x"),
    );
    expect(fetchMock).toHaveBeenCalledWith("/api/billing/portal", {
      method: "POST",
    });
  });

  it("a non-ok portal response shows one friendly retryable error, not the server string", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      json: async () => ({ error: "No active subscription to manage." }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    renderDialog();
    const manage = screen.getByRole("button", {
      name: "Manage seats",
    }) as HTMLButtonElement;

    fireEvent.click(manage);
    await screen.findByText(
      "Couldn't open the billing portal — please try again.",
    );
    // The route's own copy is developer text and must not be surfaced.
    expect(screen.queryByText("No active subscription to manage.")).toBeNull();
    expect(assign).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Invite member" })).toBeTruthy();
    // Re-enabled on failure so the click can be retried.
    expect(manage.disabled).toBe(false);

    fireEvent.click(manage);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it("an ok portal response without a URL shows the friendly fallback and keeps the dialog open", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({}),
    }));
    vi.stubGlobal("fetch", fetchMock);
    renderDialog();
    const manage = screen.getByRole("button", {
      name: "Manage seats",
    }) as HTMLButtonElement;

    fireEvent.click(manage);

    await screen.findByText(
      "Couldn't open the billing portal — please try again.",
    );
    expect(assign).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Invite member" })).toBeTruthy();
    // The no-URL path is retryable too.
    expect(manage.disabled).toBe(false);
  });

  it("the in-flight portal call locks the button so a second click cannot double-fire", async () => {
    const fetchMock = vi.fn(() => new Promise<never>(() => {}));
    vi.stubGlobal("fetch", fetchMock);
    renderDialog();
    const manage = screen.getByRole("button", {
      name: "Manage seats",
    }) as HTMLButtonElement;

    fireEvent.click(manage);

    await waitFor(() => expect(manage.disabled).toBe(true));
    expect(manage.textContent).toBe("Opening…");
    fireEvent.click(manage);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a rejected fetch shows the transport copy without throwing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    renderDialog();

    fireEvent.click(screen.getByRole("button", { name: "Manage seats" }));

    await screen.findByText("Couldn't reach the server — please try again.");
    expect(screen.getByRole("dialog", { name: "Invite member" })).toBeTruthy();
  });

  it("Cancel still closes the dialog at cap", () => {
    const { onClose } = renderDialog();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("the backdrop still closes the dialog at cap", () => {
    const { onClose, renderResult } = renderDialog();

    fireEvent.click(renderResult.container.firstElementChild as HTMLElement);

    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
