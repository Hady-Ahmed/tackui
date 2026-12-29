// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { OrgSwitcher } from "./org-switcher";
import type { BillingState } from "@/lib/billing/use-billing";

/**
 * Org switcher's transport handling (#603): a failed switch keeps the
 * menu open and shows the error inline — the previous code closed the
 * menu first, so a rejection (or a returned error) was an unreachable
 * message after the request settled. A returned server error wins over
 * the transport copy, success closes the menu and hard-navigates to
 * /app, and the in-flight guard stops a second org click from firing a
 * second request.
 *
 * The auth client, the orgs hook and next/navigation's router are mocked
 * at the module boundary. The `window.location`
 * stub mirrors the invite/new-workspace suites: vitest's jsdom worker
 * installs `location` on the global with `configurable: true`, so
 * delete/reassign works here even though jsdom itself defines it
 * non-configurable. RTL cleanup runs in afterEach (vitest's
 * `globals: false` disables auto-cleanup).
 */

const { setActive, routerRefresh, orgs, singleWorkspace } = vi.hoisted(() => ({
  setActive: vi.fn(
    async (): Promise<{ error: { message?: string } | null }> => ({
      error: null,
    }),
  ),
  routerRefresh: vi.fn(),
  singleWorkspace: { value: false },
  orgs: [
    { id: "org-1", name: "Personal", slug: "personal" },
    { id: "org-2", name: "Tack UI", slug: "tack-ui" },
  ],
}));
const permissions = vi.hoisted(() => ({ canManage: true }));

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: { organization: { setActive } },
}));

vi.mock("@/lib/auth/use-auth-config", () => ({
  useAuthConfig: () => ({ config: { authDisabled: false } }),
}));
vi.mock("@/lib/auth/use-can-manage-agents", () => ({
  useCanManageAgents: () => ({ canManage: permissions.canManage }),
}));

vi.mock("@/lib/billing/use-orgs", () => ({
  useOrgs: () => ({
    orgs: (singleWorkspace.value ? orgs.slice(0, 1) : orgs).map((org) => ({
      ...org,
      role: "owner",
      plan: "free",
      seats: null,
      memberCount: 1,
    })),
    activeOrgId: "org-1",
    canCreateOrg: true,
  }),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: routerRefresh }),
}));

vi.mock("./new-workspace-dialog", () => ({
  NewWorkspaceDialog: ({ onClose }: { onClose: () => void }) => (
    <div role="dialog" aria-label="New workspace"><button onClick={onClose}>Cancel</button></div>
  ),
}));

vi.mock("./upgrade-dialog", () => ({
  UpgradeDialog: ({ onClose }: { onClose: () => void }) => (
    <div role="dialog" aria-label="Upgrade plan"><button onClick={onClose}>Cancel</button></div>
  ),
}));

const proBilling: BillingState = {
  plan: "pro",
  status: "active",
  seats: 1,
  currentPeriodEnd: null,
  limits: { maxAgents: null, concurrentRuns: 3, runsPerMinute: 20, maxMembers: 1, canCreateOrg: false, label: "Pro" },
};

const TRANSPORT_ERROR = "Couldn't reach the server — please try again.";

type SwitchResponse = { error: { message?: string } | null };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("OrgSwitcher — transport failure and switching state (#603)", () => {
  const originalLocation = window.location;
  let assign: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setActive.mockClear();
    routerRefresh.mockClear();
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

  /** The trigger is the only button naming the active org while closed. */
  function openMenu() {
    const trigger = screen.getByRole("button", {
      name: /Personal/,
    }) as HTMLButtonElement;
    fireEvent.click(trigger);
    return trigger;
  }

  /** The target org row, located by role + name (not index). */
  function tackUiButton(): HTMLButtonElement {
    return screen.getByRole("button", {
      name: /Tack UI/,
    }) as HTMLButtonElement;
  }

  it("a rejected switch keeps the menu open and shows the transport copy inline", async () => {
    setActive.mockRejectedValueOnce(new Error("offline"));
    render(<OrgSwitcher />);
    openMenu();
    fireEvent.click(tackUiButton());

    await screen.findByText(TRANSPORT_ERROR);

    // The menu is still open: the org button and the inline error are
    // both rendered, and nothing navigated or refreshed.
    expect(tackUiButton()).toBeTruthy();
    expect(screen.getByText(TRANSPORT_ERROR)).toBeTruthy();
    expect(setActive).toHaveBeenCalledWith({ organizationId: "org-2" });
    expect(assign).not.toHaveBeenCalled();
    expect(routerRefresh).not.toHaveBeenCalled();
  });

  it("a returned server error keeps the menu open and wins over the transport copy", async () => {
    setActive.mockResolvedValueOnce({
      error: { message: "You are not a member of that workspace." },
    });
    render(<OrgSwitcher />);
    openMenu();
    fireEvent.click(tackUiButton());

    await screen.findByText("You are not a member of that workspace.");

    expect(screen.queryByText(TRANSPORT_ERROR)).toBeNull();
    expect(tackUiButton()).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
    expect(routerRefresh).not.toHaveBeenCalled();
  });

  it("keeps the menu open while the switch is pending, then closes and navigates on success", async () => {
    const pending = deferred<SwitchResponse>();
    setActive.mockImplementationOnce(() => pending.promise);
    render(<OrgSwitcher />);
    openMenu();
    const target = tackUiButton();

    fireEvent.click(target);

    await waitFor(() =>
      expect(target.getAttribute("aria-disabled")).toBe("true"),
    );
    expect(target.disabled).toBe(false);
    // Open until the request settles; a switch only closes on success.
    expect(tackUiButton()).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
    expect(routerRefresh).not.toHaveBeenCalled();

    await act(async () => {
      pending.resolve({ error: null });
    });

    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith(
        new URL("/app", originalLocation.origin).href,
      ),
    );
    expect(routerRefresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: /Tack UI/ })).toBeNull();
  });

  it("opens the direct conversation link after the workspace changes", async () => {
    const destination = "/app?agent=direct-chat&thread=personal-thread";
    const workspaceSwitchHref = vi.fn(async () => destination);
    render(<OrgSwitcher workspaceSwitchHref={workspaceSwitchHref} />);
    openMenu();
    fireEvent.click(tackUiButton());

    await waitFor(() => expect(assign).toHaveBeenCalledWith(new URL(destination, originalLocation.origin).href));
    expect(setActive.mock.invocationCallOrder[0]).toBeLessThan(workspaceSwitchHref.mock.invocationCallOrder[0]);
  });

  it("a second click while a switch is pending fires setActive only once", async () => {
    const pending = deferred<SwitchResponse>();
    setActive.mockImplementationOnce(() => pending.promise);
    render(<OrgSwitcher />);
    const btn = openMenu();
    const target = tackUiButton();

    fireEvent.click(target);
    // aria-disabled leaves the row clickable; the handler's `if (switching)`
    // guard is what stops a second activation from firing again.
    await waitFor(() =>
      expect(target.getAttribute("aria-disabled")).toBe("true"),
    );
    // A real pointer press focuses the row; that focus move must not close
    // the popup while the switch is pending.
    fireEvent.mouseDown(target);
    expect(tackUiButton()).toBeTruthy();
    expect(btn.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(target);

    expect(setActive).toHaveBeenCalledTimes(1);

    // Settle the request so the test leaves no dangling act warning.
    await act(async () => {
      pending.resolve({ error: null });
    });
  });

  it("puts workspace creation and upgrades in the switcher for a single workspace", () => {
    singleWorkspace.value = true;
    try {
      render(<OrgSwitcher billing={proBilling} compact />);
      const trigger = openMenu();
      fireEvent.click(screen.getByRole("button", { name: "New workspace" }));
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      const create = screen.getByRole("dialog", { name: "New workspace" });
      fireEvent.click(within(create).getByRole("button", { name: "Cancel" }));
      fireEvent.click(trigger);
      const billing = screen.getByRole("region", { name: "Billing for Personal" });
      fireEvent.click(within(billing).getByRole("button", { name: "Upgrade plan" }));
      expect(screen.getByRole("dialog", { name: "Upgrade plan" })).toBeTruthy();
    } finally {
      singleWorkspace.value = false;
    }
  });

  it("lets members create a workspace and keeps billing actions permission-gated", () => {
    permissions.canManage = false;
    try {
      render(<OrgSwitcher billing={proBilling} />);
      openMenu();
      expect(screen.getByRole("link", { name: "Members" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "New workspace" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Upgrade plan" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Manage subscription" })).toBeNull();
    } finally {
      permissions.canManage = true;
    }
  });

  it("opens the named workspace's portal and blocks another action while it loads", async () => {
    const response = deferred<Response>();
    const fetchPortal = vi.fn(() => response.promise);
    vi.stubGlobal("fetch", fetchPortal);
    render(<OrgSwitcher billing={proBilling} />);
    openMenu();
    const portal = screen.getByRole("button", { name: "Manage subscription" });
    portal.focus();
    fireEvent.click(portal);
    expect(portal.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(portal);
    fireEvent.click(portal);
    fireEvent.click(tackUiButton());
    expect(setActive).not.toHaveBeenCalled();
    expect(fetchPortal).toHaveBeenCalledExactlyOnceWith("/api/billing/portal", {
      method: "POST",
      headers: { "X-Workspace-Id": "org-1" },
    });

    response.resolve(Response.json({ url: "https://billing.stripe.com/session/test" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://billing.stripe.com/session/test"));
  });

  it("keeps portal failures in the switcher and explains a stale workspace", async () => {
    const fetchPortal = vi.fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(Response.json({}));
    vi.stubGlobal("fetch", fetchPortal);
    render(<OrgSwitcher billing={proBilling} />);
    openMenu();
    const portal = screen.getByRole("button", { name: "Manage subscription" });
    fireEvent.click(portal);
    expect((await screen.findByRole("alert")).textContent).toBe(TRANSPORT_ERROR);
    expect(portal.getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(portal);
    await screen.findByText("Your active workspace changed. Reload the page and try again.");
    fireEvent.click(portal);
    await screen.findByText("Couldn't open the billing portal — please try again.");
    expect(assign).not.toHaveBeenCalled();
  });

  it("a retried switch clears the stale transport copy while the retry is pending", async () => {
    setActive.mockRejectedValueOnce(new Error("offline"));
    render(<OrgSwitcher />);
    openMenu();
    fireEvent.click(tackUiButton());
    await screen.findByText(TRANSPORT_ERROR);

    const retry = deferred<SwitchResponse>();
    setActive.mockImplementationOnce(() => retry.promise);
    fireEvent.click(tackUiButton());

    // setError(null) at handler start drops the old banner even though
    // the menu is still open waiting on the retry.
    expect(screen.queryByText(TRANSPORT_ERROR)).toBeNull();
    expect(tackUiButton()).toBeTruthy();

    await act(async () => {
      retry.resolve({ error: null });
    });
  });
});

/**
 * The #606 disclosure popup: Escape and focus-out dismissal, the trigger's
 * aria-expanded state, and the pointer guards that keep the two in step.
 */
describe("OrgSwitcher — keyboard dismissal and trigger state (#606)", () => {
  afterEach(() => {
    cleanup();
  });

  /** The trigger is the only button naming the active org while closed. */
  function trigger(): HTMLButtonElement {
    return screen.getByRole("button", { name: /Personal/ }) as HTMLButtonElement;
  }

  /** The enabled target org, located by role + name (not index). */
  function targetOrg(): HTMLButtonElement {
    return screen.getByRole("button", { name: /Tack UI/ }) as HTMLButtonElement;
  }

  it("shows one active workspace and a Members link even without billing", () => {
    singleWorkspace.value = true;
    try {
      render(<OrgSwitcher />);
      fireEvent.click(screen.getByRole("button", { name: "Workspace: Personal" }));
      expect(screen.getByRole("link", { name: "Members" }).getAttribute("href")).toBe("/app/members");
      expect(screen.getByRole("button", { name: /^Personal\s*Active$/ }).getAttribute("aria-current")).toBe("true");
      expect(screen.queryByText("Free")).toBeNull();
      expect(screen.queryByRole("button", { name: "New workspace" })).toBeNull();
    } finally {
      singleWorkspace.value = false;
    }
  });

  it("the trigger reports aria-expanded as the popup opens and closes", () => {
    render(<OrgSwitcher />);
    const btn = trigger();

    expect(btn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(btn);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(btn);
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: /Tack UI/ })).toBeNull();
  });

  it("a pointer press on the open trigger closes it and its click does not reopen it", () => {
    render(<OrgSwitcher />);
    const btn = trigger();
    fireEvent.click(btn);

    fireEvent.mouseDown(btn);
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(btn, { detail: 1 });
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: /Tack UI/ })).toBeNull();

    // A lone click (keyboard activation) still toggles both ways.
    fireEvent.click(btn);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(btn);
    expect(btn.getAttribute("aria-expanded")).toBe("false");
  });

  it("a pointer press on the closed trigger still opens it", () => {
    render(<OrgSwitcher />);
    const btn = trigger();

    fireEvent.mouseDown(btn);
    fireEvent.click(btn, { detail: 1 });

    expect(btn.getAttribute("aria-expanded")).toBe("true");
    expect(targetOrg()).toBeTruthy();
  });

  it("a keyboard activation keeps the pending switch's popup open", async () => {
    const pending = deferred<SwitchResponse>();
    setActive.mockImplementationOnce(() => pending.promise);
    render(<OrgSwitcher />);
    const btn = trigger();
    fireEvent.click(btn);
    const row = targetOrg();
    row.focus();

    // Enter/Space on a focused row emits a click with no pointer events.
    fireEvent.click(row);
    await waitFor(() =>
      expect(row.getAttribute("aria-disabled")).toBe("true"),
    );

    // A native `disabled` would blur the row in a browser; jsdom defers its
    // fixup, so `row.disabled === false` is the regression pin here.
    expect(row.disabled).toBe(false);
    expect(document.activeElement).toBe(row);
    expect(targetOrg()).toBeTruthy();
    expect(btn.getAttribute("aria-expanded")).toBe("true");

    await act(async () => {
      pending.reject(new Error("offline"));
    });
    expect(await screen.findByText(TRANSPORT_ERROR)).toBeTruthy();
  });

  it("a pointer press whose click never lands does not swallow the next activation", () => {
    render(<OrgSwitcher />);
    const btn = trigger();
    fireEvent.click(btn);

    fireEvent.mouseDown(btn);
    expect(btn.getAttribute("aria-expanded")).toBe("false");

    // The pointer was released off the trigger, so no click followed.
    fireEvent.mouseDown(btn);
    fireEvent.click(btn, { detail: 1 });
    expect(btn.getAttribute("aria-expanded")).toBe("true");
  });

  it("a stale pointer gate does not swallow a keyboard activation", () => {
    render(<OrgSwitcher />);
    const btn = trigger();
    fireEvent.click(btn);

    fireEvent.mouseDown(btn);
    expect(btn.getAttribute("aria-expanded")).toBe("false");

    fireEvent.keyDown(btn, { key: " " });
    fireEvent.click(btn, { detail: 0 });
    expect(btn.getAttribute("aria-expanded")).toBe("true");
  });

  it("Escape closes the popup and returns focus to the trigger", () => {
    render(<OrgSwitcher />);
    const btn = trigger();
    fireEvent.click(btn);
    const target = targetOrg();
    target.focus();

    fireEvent.keyDown(target, { key: "Escape" });

    expect(screen.queryByRole("button", { name: /Tack UI/ })).toBeNull();
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(btn);
  });

  it("Escape while the popup is closed is a no-op", () => {
    render(<OrgSwitcher />);
    const btn = trigger();

    fireEvent.keyDown(btn, { key: "Escape" });

    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: /Tack UI/ })).toBeNull();
  });

  it("Escape after a failed switch keeps the inline error for the next open", async () => {
    setActive.mockRejectedValueOnce(new Error("offline"));
    render(<OrgSwitcher />);
    const btn = trigger();
    fireEvent.click(btn);
    fireEvent.click(targetOrg());
    await screen.findByText(TRANSPORT_ERROR);

    fireEvent.keyDown(targetOrg(), { key: "Escape" });
    expect(screen.queryByRole("button", { name: /Tack UI/ })).toBeNull();
    expect(document.activeElement).toBe(btn);

    fireEvent.click(btn);
    expect(screen.getByText(TRANSPORT_ERROR)).toBeTruthy();
  });

  it("focus leaving the wrapper closes the popup, but moving between org items does not", () => {
    render(<OrgSwitcher />);
    const btn = trigger();
    fireEvent.click(btn);

    const personal = screen.getAllByRole("button", { name: /Personal/ })[1];
    const target = targetOrg();
    fireEvent.focusOut(personal, { relatedTarget: target });
    expect(targetOrg()).toBeTruthy();

    fireEvent.focusOut(target, { relatedTarget: btn });
    expect(screen.queryByRole("button", { name: /Tack UI/ })).toBeNull();

    fireEvent.click(btn);
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    try {
      outside.focus();
      fireEvent.focusOut(targetOrg(), { relatedTarget: outside });
      expect(screen.queryByRole("button", { name: /Tack UI/ })).toBeNull();
      expect(btn.getAttribute("aria-expanded")).toBe("false");
    } finally {
      outside.remove();
    }
  });

  it("a pointer press inside the popup with a null blur target keeps it open", () => {
    render(<OrgSwitcher />);
    const btn = trigger();
    fireEvent.click(btn);

    // Stand-in for an inert popup press: a browser would move focus to
    // body, which jsdom does not do on pointer events.
    fireEvent.pointerDown(targetOrg());
    fireEvent.focusOut(targetOrg(), { relatedTarget: null });

    expect(targetOrg()).toBeTruthy();
    expect(btn.getAttribute("aria-expanded")).toBe("true");

    // Escape must still work while focus sits on body inside the popup.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("button", { name: /Tack UI/ })).toBeNull();
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(btn);
  });

  it("a null blur target with no pointer press inside closes the popup", () => {
    render(<OrgSwitcher />);
    const btn = trigger();
    fireEvent.click(btn);

    fireEvent.focusOut(targetOrg(), { relatedTarget: null });

    expect(screen.queryByRole("button", { name: /Tack UI/ })).toBeNull();
    expect(btn.getAttribute("aria-expanded")).toBe("false");
  });

  it("Escape stops at an open switcher so an outer popup does not also close", () => {
    const outer = vi.fn();
    render(
      <div onKeyDown={outer}>
        <OrgSwitcher />
      </div>,
    );
    const btn = trigger();
    fireEvent.click(btn);

    fireEvent.keyDown(targetOrg(), { key: "Escape" });
    expect(outer).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /Tack UI/ })).toBeNull();

    fireEvent.keyDown(btn, { key: "Escape" });
    expect(outer).toHaveBeenCalledTimes(1);
  });
});
