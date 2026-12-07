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
import { OrgSwitcher } from "./org-switcher";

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
 * at the module boundary; the switcher's own list comes from the auth
 * client (two orgs, so it does not self-hide). The `window.location`
 * stub mirrors the invite/new-workspace suites: vitest's jsdom worker
 * installs `location` on the global with `configurable: true`, so
 * delete/reassign works here even though jsdom itself defines it
 * non-configurable. RTL cleanup runs in afterEach (vitest's
 * `globals: false` disables auto-cleanup).
 */

const { setActive, routerRefresh, orgs } = vi.hoisted(() => ({
  setActive: vi.fn(
    async (): Promise<{ error: { message?: string } | null }> => ({
      error: null,
    }),
  ),
  routerRefresh: vi.fn(),
  orgs: [
    { id: "org-1", name: "Personal", slug: "personal" },
    { id: "org-2", name: "Tack UI", slug: "tack-ui" },
  ],
}));

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: {
    useListOrganizations: () => ({ data: orgs, isPending: false }),
    useActiveOrganization: () => ({
      data: { id: "org-1", name: "Personal", slug: "personal" },
    }),
    organization: { setActive },
  },
}));

vi.mock("@/lib/billing/use-orgs", () => ({
  useOrgs: () => ({
    orgs: [
      {
        id: "org-1",
        name: "Personal",
        slug: "personal",
        role: "owner",
        plan: "free",
        seats: null,
        memberCount: 1,
      },
      {
        id: "org-2",
        name: "Tack UI",
        slug: "tack-ui",
        role: "owner",
        plan: "free",
        seats: null,
        memberCount: 1,
      },
    ],
    activeOrgId: "org-1",
    canCreateOrg: true,
    seats: null,
    memberCount: 1,
    refresh: () => {},
  }),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: routerRefresh }),
}));

const TRANSPORT_ERROR = "Couldn't reach the server — please try again.";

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

  /** The trigger is the only button naming the active org while closed. */
  function openMenu() {
    fireEvent.click(screen.getByRole("button", { name: /Personal/ }));
  }

  /** The enabled target org, located by role + name (not index). */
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

    await waitFor(() => expect(target.disabled).toBe(true));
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

  it("a second click while a switch is pending fires setActive only once", async () => {
    const pending = deferred<SwitchResponse>();
    setActive.mockImplementationOnce(() => pending.promise);
    render(<OrgSwitcher />);
    openMenu();
    const target = tackUiButton();

    fireEvent.click(target);
    // `disabled` is the effective guard through the DOM — React skips the
    // click listener on a disabled button. The handler's `if (switching)`
    // early return is defense-in-depth for a same-task double invocation
    // (unreachable through the rendered DOM, hence not pinned here).
    await waitFor(() => expect(target.disabled).toBe(true));
    fireEvent.click(target);

    expect(setActive).toHaveBeenCalledTimes(1);

    // Settle the request so the test leaves no dangling act warning.
    await act(async () => {
      pending.resolve({ error: null });
    });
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
