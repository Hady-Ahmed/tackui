// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
 * client component; the page owns the real hook). The success path's
 * hard navigation and its late-completion suppression are pinned with a
 * stubbed `window.location` (#578). RTL cleanup runs in afterEach
 * (vitest's `globals: false` disables auto-cleanup). Follows the repo's
 * component-test template (components/publish-dialog.test.tsx).
 */

const { createOrg } = vi.hoisted(() => ({
  createOrg: vi.fn(
    async (): Promise<{ error: { code?: string; message?: string } | null }> => ({
      error: null,
    }),
  ),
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

describe("NewWorkspaceDialog — a create completion after dismissal is ignored (#578)", () => {
  // The dialog reads `window.location.origin` as well as calling
  // `assign`, so the stub carries the original origin. Same delete/
  // reassign pattern as the invite suite: vitest's jsdom worker installs
  // `location` on the global with `configurable: true`.
  const originalLocation = window.location;
  let assign: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    createOrg.mockClear();
    assign = vi.fn();
    delete (window as { location?: Location }).location;
    (window as { location?: Location }).location = {
      origin: originalLocation.origin,
      assign,
    } as unknown as Location;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    cleanup();
    delete (window as { location?: Location }).location;
    (window as { location?: Location }).location = originalLocation;
  });

  type CreateResponse = { error: { code?: string; message?: string } | null };

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  async function armSubmit() {
    fireEvent.change(nameInput(), { target: { value: "Design" } });
    fireEvent.submit(document.querySelector("form") as HTMLFormElement);
    await waitFor(() => {
      const creating = screen.getByRole("button", {
        name: "Creating…",
      }) as HTMLButtonElement;
      expect(creating.disabled).toBe(true);
    });
  }

  it("closes and navigates to /app when the dialog is still open", async () => {
    const { onClose } = renderDialog();
    await armSubmit();

    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith(
        new URL("/app", originalLocation.origin).href,
      ),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("skips the close and the navigation when the create resolves after dismissal", async () => {
    const created = deferred<CreateResponse>();
    createOrg.mockImplementationOnce(() => created.promise);
    const { onClose, renderResult } = renderDialog();

    await armSubmit();

    // Cancel is the explicit exit and stays enabled mid-flight; the
    // parent reacts by closing the open-gated body.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    renderResult.rerender(
      <NewWorkspaceDialog open={false} onClose={onClose} />,
    );
    expect(screen.queryByRole("dialog")).toBeNull();

    await act(async () => {
      created.resolve({ error: null });
    });

    // The workspace was created, but the dismissed dialog neither closes
    // again nor navigates — it appears on the next load.
    expect(assign).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("NewWorkspaceDialog — transport failures (#603)", () => {
  // Same delete/reassign location stub as the #578 suite: the retry's
  // success path reads `origin` and calls `assign`.
  const originalLocation = window.location;
  let assign: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    createOrg.mockClear();
    assign = vi.fn();
    delete (window as { location?: Location }).location;
    (window as { location?: Location }).location = {
      origin: originalLocation.origin,
      assign,
    } as unknown as Location;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    cleanup();
    delete (window as { location?: Location }).location;
    (window as { location?: Location }).location = originalLocation;
  });

  type CreateResponse = { error: { code?: string; message?: string } | null };

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function submitCreate(workspaceName = "Design") {
    fireEvent.change(nameInput(), { target: { value: workspaceName } });
    fireEvent.submit(document.querySelector("form") as HTMLFormElement);
  }

  it("a rejected create shows the transport copy, keeps the dialog open and does not navigate", async () => {
    createOrg.mockRejectedValueOnce(new Error("offline"));
    const { onClose, renderResult } = renderDialog();
    submitCreate();

    await screen.findByText("Couldn't reach the server — please try again.");

    const create = screen.getByRole("button", {
      name: "Create workspace",
    }) as HTMLButtonElement;
    expect(create.disabled).toBe(false);
    expect(nameInput().value).toBe("Design");
    expect(
      screen.getByRole("dialog", { name: "New workspace" }),
    ).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();

    // The finally's busy reset also re-arms the backdrop, not just Escape.
    fireEvent.click(renderResult.container.firstElementChild as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(assign).not.toHaveBeenCalled();
  });

  it("locks Escape while the create is in flight and unlocks it after the rejection", async () => {
    const pending = deferred<CreateResponse>();
    createOrg.mockImplementationOnce(() => pending.promise);
    const { onClose } = renderDialog();
    submitCreate();

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Creating…" })).toBeTruthy(),
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      pending.reject(new Error("offline"));
    });
    await screen.findByText("Couldn't reach the server — please try again.");

    // Without the finally reset the dialog would stay locked after the
    // failed create.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("a successful retry clears the copy, closes and navigates to /app", async () => {
    createOrg.mockRejectedValueOnce(new Error("offline"));
    const { onClose } = renderDialog();
    submitCreate();
    await screen.findByText("Couldn't reach the server — please try again.");

    const retry = deferred<CreateResponse>();
    createOrg.mockImplementationOnce(() => retry.promise);
    fireEvent.submit(document.querySelector("form") as HTMLFormElement);

    expect(
      screen.queryByText("Couldn't reach the server — please try again."),
    ).toBeNull();

    await act(async () => {
      retry.resolve({ error: null });
    });

    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith(
        new URL("/app", originalLocation.origin).href,
      ),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(createOrg).toHaveBeenCalledTimes(2);
  });
});
