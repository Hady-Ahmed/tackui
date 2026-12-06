// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createAuthClient } from "better-auth/react";
import { AccountMenu } from "./account-menu";

/**
 * Component-level wiring of the account menu's inline action failures
 * (#583). "Manage subscription" and "Sign out" used to fail silently: a
 * rejected fetch was an unhandled rejection with no surface, and the
 * menu had no error line at all. Both now show a retryable inline
 * message, keep the menu open, and never navigate on failure.
 *
 * The fetch global is stubbed per test; the auth client, router and the
 * data hooks are mocked at the module boundary (the menu is a client
 * component; the sidebar/page owns the real hooks). RTL cleanup runs in
 * afterEach (vitest's `globals: false` disables auto-cleanup). Follows the
 * repo's component-test template (components/catalog-admin.test.tsx).
 */

const { signOut, push, refresh } = vi.hoisted(() => ({
  signOut: vi.fn(
    async (): Promise<{ error: { message?: string } | null }> => ({
      error: null,
    }),
  ),
  push: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh }),
}));

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: {
    useSession: () => ({
      data: {
        user: {
          name: "Ada Lovelace",
          email: "ada@example.com",
          role: "user",
        },
      },
      isPending: false,
    }),
    signOut,
  },
}));

vi.mock("@/lib/auth/use-auth-config", () => ({
  useAuthConfig: () => ({
    config: { authDisabled: false },
    loading: false,
  }),
}));

vi.mock("@/lib/auth/use-can-manage-agents", () => ({
  useCanManageAgents: () => ({ canManage: true, loading: false }),
}));

vi.mock("@/lib/billing/use-billing", () => ({
  useBilling: () => ({
    billing: {
      plan: "pro",
      status: "active",
      seats: 1,
      currentPeriodEnd: null,
      limits: {
        maxAgents: 10,
        concurrentRuns: 3,
        runsPerMinute: 20,
        maxMembers: 5,
        canCreateOrg: true,
        label: "Pro",
      },
    },
    loading: false,
  }),
}));

vi.mock("@/lib/billing/use-invitations", () => ({
  useInvitations: () => ({ count: 0, invitations: [], refresh: () => {} }),
}));

vi.mock("@/components/org-switcher", () => ({ OrgSwitcher: () => null }));
vi.mock("@/components/invite-dialog", () => ({ InviteDialog: () => null }));
vi.mock("@/components/upgrade-dialog", () => ({ UpgradeDialog: () => null }));
vi.mock("@/components/new-workspace-dialog", () => ({
  NewWorkspaceDialog: () => null,
}));

const TRANSPORT_COPY = "Couldn't reach the server — please try again.";
const PORTAL_COPY = "Couldn't open the billing portal — please try again.";
const SIGNOUT_COPY = "Couldn't sign out — please try again.";

function response(body: unknown, init: { ok?: boolean; status?: number } = {}) {
  const ok = init.ok ?? true;
  return {
    ok,
    status: init.status ?? (ok ? 200 : 500),
    json: async () => body,
  } as Response;
}

function renderMenu() {
  render(<AccountMenu collapsed />);
  fireEvent.click(screen.getByRole("button", { name: "Ada Lovelace" }));
}

describe("AccountMenu — inline action failures (#583)", () => {
  // The component calls `window.location.assign`, so the stub needs only
  // that. Same delete/reassign pattern as the invite suite: vitest's
  // jsdom worker installs `location` on the global with `configurable:
  // true`.
  const originalLocation = window.location;
  let assign: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    signOut.mockReset();
    signOut.mockResolvedValue({ error: null });
    push.mockReset();
    refresh.mockReset();
    assign = vi.fn();
    delete (window as { location?: Location }).location;
    (window as { location?: Location }).location = {
      assign,
    } as unknown as Location;
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete (window as { location?: Location }).location;
    (window as { location?: Location }).location = originalLocation;
  });

  it("portal transport failure shows the shared copy, keeps the menu open, and retries", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    vi.stubGlobal("fetch", fetchMock);

    renderMenu();
    fireEvent.click(
      screen.getByRole("button", { name: "Manage subscription" }),
    );

    expect((await screen.findByRole("alert")).textContent).toBe(
      TRANSPORT_COPY,
    );
    // Menu stays open: the other items are still rendered.
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Clicking the item again retries the portal request.
    fireEvent.click(
      screen.getByRole("button", { name: "Manage subscription" }),
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it("an in-flight action marks both items aria-disabled and a second activation cannot double-fire", async () => {
    // A never-resolving request is the only way to observe the lock: the
    // handler's `if (actionBusy) return` and the aria-disabled state are
    // both load-bearing — deleting the guard double-fires the fetch, and
    // deleting the state drops the attributes asserted here.
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetchMock);

    renderMenu();
    const portal = screen.getByRole("button", {
      name: "Manage subscription",
    }) as HTMLButtonElement;
    const signOutButton = screen.getByRole("button", {
      name: "Sign out",
    }) as HTMLButtonElement;

    portal.focus();
    fireEvent.click(portal);
    await waitFor(() =>
      expect(portal.getAttribute("aria-disabled")).toBe("true"),
    );
    expect(signOutButton.getAttribute("aria-disabled")).toBe("true");
    // Both items stay natively enabled and keep the old muted look while
    // in flight (#593). jsdom only blurs natively disabled elements, so
    // the activeElement check is a proxy — the browser check is manual.
    expect(portal.disabled).toBe(false);
    expect(signOutButton.disabled).toBe(false);
    expect(portal.className).toContain("opacity-50");
    expect(document.activeElement).toBe(portal);

    fireEvent.click(portal);
    fireEvent.click(signOutButton);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(signOut).not.toHaveBeenCalled();
    // No error line for a request that is still in flight.
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a failed action clears aria-disabled and one more activation retries without tabbing away", async () => {
    let calls = 0;
    const fetchMock = vi.fn(() => {
      calls += 1;
      return calls === 1
        ? Promise.reject(new TypeError("Failed to fetch"))
        : new Promise<Response>(() => {});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderMenu();
    const portal = screen.getByRole("button", {
      name: "Manage subscription",
    }) as HTMLButtonElement;

    portal.focus();
    fireEvent.click(portal);
    expect((await screen.findByRole("alert")).textContent).toBe(
      TRANSPORT_COPY,
    );
    expect(portal.getAttribute("aria-disabled")).toBeNull();
    // jsdom does not blur an aria-disabled element, so this is a proxy
    // for browser focus retention, not proof of it.
    expect(document.activeElement).toBe(portal);

    // One activation (what Enter on a focused button dispatches) retries
    // without tabbing back through the page.
    fireEvent.click(portal);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(portal.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(portal);
  });

  it("a retry clears the previous error before the new attempt settles", async () => {
    let calls = 0;
    const fetchMock = vi.fn(() => {
      calls += 1;
      return calls === 1
        ? Promise.reject(new TypeError("Failed to fetch"))
        : new Promise<Response>(() => {});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderMenu();
    const portal = screen.getByRole("button", {
      name: "Manage subscription",
    });
    fireEvent.click(portal);
    expect((await screen.findByRole("alert")).textContent).toBe(
      TRANSPORT_COPY,
    );

    fireEvent.click(portal);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    // The stale copy is gone while the retry is in flight.
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("closing and reopening the menu drops a stale failure message", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    vi.stubGlobal("fetch", fetchMock);

    renderMenu();
    fireEvent.click(
      screen.getByRole("button", { name: "Manage subscription" }),
    );
    expect((await screen.findByRole("alert")).textContent).toBe(
      TRANSPORT_COPY,
    );

    // Close via the trigger, then reopen: the failure belonged to the
    // previous open and must not reappear without a new attempt.
    fireEvent.click(screen.getByRole("button", { name: "Ada Lovelace" }));
    fireEvent.click(screen.getByRole("button", { name: "Ada Lovelace" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("portal non-ok response shows the friendly copy and never redirects", async () => {
    const fetchMock = vi.fn(async () =>
      response({ error: "Billing not configured" }, { ok: false, status: 500 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    renderMenu();
    fireEvent.click(
      screen.getByRole("button", { name: "Manage subscription" }),
    );

    expect((await screen.findByRole("alert")).textContent).toBe(PORTAL_COPY);
    expect(assign).not.toHaveBeenCalled();
    // Pin the request shape: a method/URL change must not slip through.
    expect(fetchMock).toHaveBeenCalledWith("/api/billing/portal", {
      method: "POST",
    });
  });

  it("portal success without a URL shows the friendly copy instead of doing nothing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response({})),
    );

    renderMenu();
    fireEvent.click(
      screen.getByRole("button", { name: "Manage subscription" }),
    );

    expect((await screen.findByRole("alert")).textContent).toBe(PORTAL_COPY);
    expect(assign).not.toHaveBeenCalled();
  });

  it("portal success with a URL assigns the portal location", async () => {
    const url = "https://billing.stripe.com/session/test";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response({ url })),
    );

    renderMenu();
    fireEvent.click(
      screen.getByRole("button", { name: "Manage subscription" }),
    );

    await waitFor(() => expect(assign).toHaveBeenCalledWith(url));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("sign-out transport failure shows the shared copy and never navigates", async () => {
    signOut.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    renderMenu();
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));

    expect((await screen.findByRole("alert")).textContent).toBe(
      TRANSPORT_COPY,
    );
    expect(push).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("sign-out returning an error shows the friendly copy and never navigates", async () => {
    signOut.mockResolvedValueOnce({ error: { message: "Session expired" } });

    renderMenu();
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));

    expect((await screen.findByRole("alert")).textContent).toBe(SIGNOUT_COPY);
    expect(push).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("sign-out success still navigates to the login page", async () => {
    renderMenu();
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));

    await waitFor(() => expect(push).toHaveBeenCalledWith("/login"));
    expect(refresh).toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

/**
 * Probe evidence for #583: better-auth's client does not swallow a
 * transport failure. `createFetch` only catch-wraps `betterFetch` when
 * `catchAllError` is configured, and the client config never sets it —
 * so the `fetch` rejection propagates through `$fetch` and the dynamic
 * action proxy to `authClient.signOut()`. This test pins that boundary:
 * the menu's `try`/`catch` is load-bearing, not defensive noise.
 */
describe("AccountMenu transport probe (#583)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("authClient.signOut rejects when the underlying fetch rejects", async () => {
    // If a future better-auth starts swallowing transport errors, this
    // fails — that is the alarm the component's try/catch depends on, not
    // a menu regression. The call-count assertion proves the stubbed
    // fetch was the one the client actually used (no real network hop).
    const fetchMock = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = createAuthClient({ baseURL: "http://localhost:3000" });

    await expect(client.signOut()).rejects.toThrow("Failed to fetch");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
