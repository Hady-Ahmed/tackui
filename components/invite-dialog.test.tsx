// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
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
 * restored on close), the dismissal contract (#563: backdrop, Escape and
 * Cancel close; Escape and the backdrop lock while an invite or the
 * Manage seats portal call is in flight), and the
 * success banner naming the recipient it actually emailed — including a
 * second invite after reopening (the open-gated body remount presents a
 * fresh form; the always-mounted body it replaced stranded the form
 * behind the stale banner until a page reload).
 *
 * The at-cap pane (#551) keeps a Cancel exit and offers a Manage seats
 * path to the Stripe portal, so the dialog is never a focus dead end.
 * The success pane (#576) is not a dead end either: it keeps the
 * confirmation and offers **Invite another** (back to a fresh form, the
 * confirmation kept above it) and **Done** (close), with initial focus
 * on Done — the safe action after a completed invite.
 *
 * The auth client is mocked. The dialog receives its target workspace
 * and seat information from the page. RTL
 * cleanup runs in afterEach (vitest's `globals: false` disables
 * auto-cleanup). Follows the repo's component-test template
 * (components/publish-dialog.test.tsx).
 */

const { inviteMember, onInvited, orgState } = vi.hoisted(() => ({
  inviteMember: vi.fn(
    async (): Promise<{
      error: { code?: string; message?: string } | null;
    }> => ({ error: null }),
  ),
  onInvited: vi.fn(),
  // Mutable per-test seat shape: self-host (null) by default, at-cap when
  // a test sets seats === memberCount.
  orgState: { seats: null as number | null, memberCount: 3 },
}));

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: { organization: { inviteMember } },
}));

// Runs before each describe's own beforeEach: every test starts on the
// self-host (unlimited) shape unless it opts into a cap.
beforeEach(() => {
  orgState.seats = null;
  orgState.memberCount = 3;
});

type DialogProps = Parameters<typeof InviteDialog>[0];

function TestInviteDialog(props: Pick<DialogProps, "open" | "onClose"> & Partial<DialogProps>) {
  return <InviteDialog
    workspace={{ id: "other-workspace", name: "Tack UI", ...orgState }}
    canManageSeats
    onInvited={onInvited}
    {...props}
  />;
}

function renderDialog(overrides: Partial<DialogProps> = {}) {
  const onClose = vi.fn();
  const renderResult = render(
    <TestInviteDialog open onClose={onClose} {...overrides} />,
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
    vi.unstubAllGlobals();
    // cleanup() unmounts React trees but not manually-appended nodes —
    // without this a background button leaks into the next test's DOM.
    for (const el of mountedBackgrounds.splice(0)) el.remove();
  });
  beforeEach(() => {
    inviteMember.mockClear();
    onInvited.mockClear();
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

  it("Escape dismisses the dialog (#563) — the same close the backdrop performs", () => {
    const { onClose } = renderDialog();
    fireEvent.keyDown(window, { key: "Escape" });
    // #563 flipped this suite's deliberate no-op pin: Escape now
    // dismisses the dialog exactly like the backdrop click (same
    // onClose).
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Escape and the backdrop are inert while an invite is in flight — Cancel still closes", async () => {
    // The invite round-trip never resolves, so `submitting` (half of the
    // composed busy flag the overlay's onClick and the Escape listener
    // both gate on) stays true for the whole assertion.
    inviteMember.mockImplementationOnce(() => new Promise<never>(() => {}));
    const { onClose, renderResult } = renderDialog();

    fireEvent.change(emailInput(), { target: { value: "ada@test.dev" } });
    fireEvent.submit(document.querySelector("form") as HTMLFormElement);
    await waitFor(() => {
      const send = screen.getByRole("button", {
        name: "Sending…",
      }) as HTMLButtonElement;
      expect(send.disabled).toBe(true);
    });

    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(renderResult.container.firstElementChild as HTMLElement);
    // Mirrors the overlay's busy suppression: neither dismissal lands
    // while the round-trip is in flight.
    expect(onClose).not.toHaveBeenCalled();

    // Cancel is the explicit exit and stays enabled mid-flight.
    const cancel = screen.getByRole("button", {
      name: "Cancel",
    }) as HTMLButtonElement;
    expect(cancel.disabled).toBe(false);
    fireEvent.click(cancel);
    expect(onClose).toHaveBeenCalledTimes(1);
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
    onInvited.mockClear();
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
      organizationId: "other-workspace",
    });
    expect(onInvited).toHaveBeenCalled();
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
    renderResult.rerender(<TestInviteDialog open={false} onClose={onClose} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    renderResult.rerender(<TestInviteDialog open onClose={onClose} />);

    expect(screen.queryByText(/invitation sent/i)).toBeNull();
    expect(emailInput().value).toBe("");
    fireEvent.change(emailInput(), { target: { value: "grace@test.dev" } });
    fireEvent.submit(document.querySelector("form") as HTMLFormElement);
    await screen.findByText("Invitation sent to grace@test.dev.");
    expect(inviteMember).toHaveBeenLastCalledWith({
      email: "grace@test.dev",
      role: "member",
      organizationId: "other-workspace",
    });
  });
});

describe("InviteDialog — the success pane keeps an exit (#576)", () => {
  afterEach(() => {
    cleanup();
  });
  beforeEach(() => {
    inviteMember.mockClear();
    onInvited.mockClear();
  });

  async function sendTo(address: string) {
    fireEvent.change(emailInput(), { target: { value: address } });
    fireEvent.submit(document.querySelector("form") as HTMLFormElement);
    await screen.findByText(`Invitation sent to ${address}.`);
  }

  it("offers Invite another and Done, and starts on Done", async () => {
    renderDialog();
    await sendTo("ada@test.dev");

    expect(
      screen.getByRole("button", { name: "Invite another" }),
    ).toBeTruthy();
    const done = screen.getByRole("button", { name: "Done" });
    // The invite just completed, so re-entering must not start another
    // one: Done is the safe initial focus (the confirm convention).
    await waitFor(() => expect(document.activeElement).toBe(done));
    expect(screen.queryByPlaceholderText("teammate@example.com")).toBeNull();
  });

  it("Done closes the dialog", async () => {
    const { onClose } = renderDialog();
    await sendTo("ada@test.dev");

    fireEvent.click(screen.getByRole("button", { name: "Done" }));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Invite another returns to a fresh form, keeps the confirmation and focuses email", async () => {
    renderDialog();
    // Send as admin so the reset below is observable: a genuinely fresh
    // form starts on the Member default, like a close/reopen does.
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "admin" },
    });
    await sendTo("ada@test.dev");

    fireEvent.click(screen.getByRole("button", { name: "Invite another" }));

    // Fresh form (the email cleared on success, role back to Member) with
    // the earlier confirmation riding above it, focus on the first field.
    expect(emailInput().value).toBe("");
    expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe(
      "member",
    );
    expect(screen.getByText("Invitation sent to ada@test.dev.")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(emailInput()));

    fireEvent.change(emailInput(), { target: { value: "grace@test.dev" } });
    fireEvent.submit(document.querySelector("form") as HTMLFormElement);
    await screen.findByText("Invitation sent to grace@test.dev.");
    expect(inviteMember).toHaveBeenLastCalledWith({
      email: "grace@test.dev",
      role: "member",
      organizationId: "other-workspace",
    });
    // The success pane is back for the new recipient.
    expect(screen.queryByRole("button", { name: "Send invite" })).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Done" }),
      ),
    );
  });

  it("the at-cap pane wins if the last seat fills after a successful invite", async () => {
    // The success pane sits below at-cap in the pane order: a refresh that
    // fills the final seat must show the cap + its exits, not a stale
    // "sent" pane whose only actions assume another invite is possible.
    orgState.seats = 4;
    orgState.memberCount = 3;
    const { renderResult, onClose } = renderDialog();
    await sendTo("ada@test.dev");
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();

    orgState.seats = 3;
    renderResult.rerender(<TestInviteDialog open onClose={onClose} />);

    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    expect(screen.getByRole("button", { name: "Manage seats" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
  });

  it("a failed second invite keeps the earlier confirmation and the form", async () => {
    renderDialog();
    await sendTo("ada@test.dev");
    fireEvent.click(screen.getByRole("button", { name: "Invite another" }));

    inviteMember.mockResolvedValueOnce({
      error: { code: "INVITE_FAILED", message: "Could not send that invite." },
    });
    fireEvent.change(emailInput(), { target: { value: "grace@test.dev" } });
    fireEvent.submit(document.querySelector("form") as HTMLFormElement);

    await screen.findByText("Could not send that invite.");
    // The previous confirmation survives the failed retry; the form (not
    // the success pane) owns the error.
    expect(screen.getByText("Invitation sent to ada@test.dev.")).toBeTruthy();
    expect(emailInput()).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
  });

  it("appears with a finite seat count too (SaaS, below the cap)", async () => {
    orgState.seats = 10;
    orgState.memberCount = 3;
    renderDialog();
    await sendTo("ada@test.dev");

    // The only mode-dependent copy is the seats line above the pane.
    expect(screen.getByText("Team seats: 3/10 used")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Invite another" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
  });
});

describe("InviteDialog — the at-cap pane keeps an exit and a seat path (#551)", () => {
  const originalLocation = window.location;
  const mountedBackgrounds: HTMLButtonElement[] = [];
  let assign: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    inviteMember.mockClear();
    onInvited.mockClear();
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

  it("shows the selected workspace's seats without opening another workspace's billing portal", () => {
    renderDialog({
      workspace: { id: "another-team", name: "Another Team", seats: 5, memberCount: 5 },
      canManageSeats: false,
    });
    expect(screen.getByText("Invite someone to Another Team.")).toBeTruthy();
    expect(screen.getByText("Team seats: 5/5 used")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Manage seats" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Send invite" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }));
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

    expect(screen.getByText(/All 3 seats are in use/)).toBeTruthy();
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
    renderResult.rerender(<TestInviteDialog open onClose={onClose} />);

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
      headers: { "X-Workspace-Id": "other-workspace" },
    });
  });

  it("does not navigate when the portal response lands after dismissal (#578)", async () => {
    let resolvePortal!: (value: {
      ok: boolean;
      json: () => Promise<{ url: string }>;
    }) => void;
    const portal = new Promise<{
      ok: boolean;
      json: () => Promise<{ url: string }>;
    }>((resolve) => {
      resolvePortal = resolve;
    });
    vi.stubGlobal("fetch", vi.fn(() => portal));
    const { onClose, renderResult } = renderDialog();

    fireEvent.click(screen.getByRole("button", { name: "Manage seats" }));
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Opening…" }) as HTMLButtonElement)
          .disabled,
      ).toBe(true),
    );

    // #551 keeps Cancel enabled at the cap — including mid-portal-call.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    renderResult.rerender(<TestInviteDialog open={false} onClose={onClose} />);
    expect(screen.queryByRole("dialog")).toBeNull();

    await act(async () => {
      resolvePortal({
        ok: true,
        json: async () => ({ url: "https://billing.stripe.com/x" }),
      });
    });

    // The portal opened server-side, but the dismissed dialog does not
    // take the user there after the fact.
    expect(assign).not.toHaveBeenCalled();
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

  it("Escape dismisses from the at-cap pane too (#563)", () => {
    const { onClose } = renderDialog();
    // The listener is pane-independent (mounted at the body root), so the
    // at-cap pane closes on Escape exactly like the form pane.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Escape and the backdrop are inert while Manage seats is in flight — Cancel still closes (#563)", async () => {
    const fetchMock = vi.fn(() => new Promise<never>(() => {}));
    vi.stubGlobal("fetch", fetchMock);
    const { onClose, renderResult } = renderDialog();
    const manage = screen.getByRole("button", {
      name: "Manage seats",
    }) as HTMLButtonElement;

    fireEvent.click(manage);
    await waitFor(() => expect(manage.disabled).toBe(true));
    expect(manage.textContent).toBe("Opening…");

    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(renderResult.container.firstElementChild as HTMLElement);
    // `managingSeats` is part of the composed busy flag, so the portal
    // round-trip locks both dismissals exactly like an in-flight invite.
    expect(onClose).not.toHaveBeenCalled();

    // #551 keeps Cancel enabled at cap — including mid-portal-call.
    const cancel = screen.getByRole("button", {
      name: "Cancel",
    }) as HTMLButtonElement;
    expect(cancel.disabled).toBe(false);
    fireEvent.click(cancel);
    expect(onClose).toHaveBeenCalledTimes(1);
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

describe("InviteDialog — transport failures (#603)", () => {
  afterEach(() => {
    cleanup();
  });
  beforeEach(() => {
    inviteMember.mockClear();
    onInvited.mockClear();
  });

  type InviteResponse = {
    error: { code?: string; message?: string } | null;
  };

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function submitInvite(address = "ada@test.dev") {
    fireEvent.change(emailInput(), { target: { value: address } });
    fireEvent.submit(document.querySelector("form") as HTMLFormElement);
  }

  it("a rejected invite shows the transport copy, keeps the form and does not refresh", async () => {
    inviteMember.mockRejectedValueOnce(new Error("offline"));
    const { onClose, renderResult } = renderDialog();
    submitInvite();

    await screen.findByText("Couldn't reach the server — please try again.");

    // The form (not the success pane) owns the failure: the button is
    // re-enabled for a retry and the recipient is still in the input.
    expect(screen.queryByText(/invitation sent/i)).toBeNull();
    const send = screen.getByRole("button", {
      name: "Send invite",
    }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    expect(emailInput().value).toBe("ada@test.dev");
    expect(onInvited).not.toHaveBeenCalled();
    expect(
      screen.getByRole("dialog", { name: "Invite member" }),
    ).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    // The finally's busy reset also re-arms the backdrop, not just Escape.
    fireEvent.click(renderResult.container.firstElementChild as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("locks Escape while the invite is in flight and unlocks it after the rejection", async () => {
    const pending = deferred<InviteResponse>();
    inviteMember.mockImplementationOnce(() => pending.promise);
    const { onClose } = renderDialog();
    submitInvite();

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Sending…" })).toBeTruthy(),
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      pending.reject(new Error("offline"));
    });
    await screen.findByText("Couldn't reach the server — please try again.");

    // The finally reset is what re-arms the Escape listener after a failed
    // send; without it the dialog stays locked until Cancel.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("a successful retry clears the transport copy and shows the success pane", async () => {
    inviteMember.mockRejectedValueOnce(new Error("offline"));
    renderDialog();
    submitInvite();
    await screen.findByText("Couldn't reach the server — please try again.");

    const retry = deferred<InviteResponse>();
    inviteMember.mockImplementationOnce(() => retry.promise);
    fireEvent.submit(document.querySelector("form") as HTMLFormElement);

    // setError(null) at handler start drops the stale banner while the
    // retry is still pending.
    expect(
      screen.queryByText("Couldn't reach the server — please try again."),
    ).toBeNull();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Sending…" })).toBeTruthy(),
    );

    await act(async () => {
      retry.resolve({ error: null });
    });

    await screen.findByText("Invitation sent to ada@test.dev.");
    expect(onInvited).toHaveBeenCalledTimes(1);
    expect(inviteMember).toHaveBeenCalledTimes(2);
  });
});
