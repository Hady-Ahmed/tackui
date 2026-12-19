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

const { signOut, push, refresh, sessionState, authConfig, orgSwitcherState } =
  vi.hoisted(() => ({
    signOut: vi.fn(
      async (): Promise<{ error: { message?: string } | null }> => ({
        error: null,
      }),
    ),
    push: vi.fn(),
    refresh: vi.fn(),
    sessionState: {
      session: {
        user: {
          name: "Ada Lovelace",
          email: "ada@example.com",
          role: "user",
        },
      } as { user: { name: string; email: string; role: string } } | null,
    },
    authConfig: {
      authDisabled: false,
      user: null as { name?: string; email?: string } | null,
    },
    orgSwitcherState: { real: false },
  }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh }),
}));

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: {
    useSession: () => ({
      data: sessionState.session,
      isPending: false,
    }),
    useListOrganizations: () => ({
      data: [
        { id: "org-1", name: "Personal", slug: "personal" },
        { id: "org-2", name: "Tack UI", slug: "tack-ui" },
      ],
      isPending: false,
    }),
    useActiveOrganization: () => ({
      data: { id: "org-1", name: "Personal", slug: "personal" },
    }),
    organization: {
      setActive: async () => ({ error: null }),
    },
    signOut,
  },
}));

vi.mock("@/lib/auth/use-auth-config", () => ({
  useAuthConfig: () => ({
    config: authConfig,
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

vi.mock("@/components/org-switcher", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./org-switcher")>();
  return {
    OrgSwitcher: () => (orgSwitcherState.real ? <actual.OrgSwitcher /> : null),
  };
});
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
    sessionState.session = {
      user: { name: "Ada Lovelace", email: "ada@example.com", role: "user" },
    };
    authConfig.authDisabled = false;
    authConfig.user = null;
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
 * The #606 disclosure popup: Escape and focus-out dismissal, the trigger's
 * aria-expanded state, and the pointer guards that keep the two in step.
 */
describe("AccountMenu — keyboard dismissal and trigger state (#606)", () => {
  beforeEach(() => {
    signOut.mockReset();
    signOut.mockResolvedValue({ error: null });
    push.mockReset();
    refresh.mockReset();
    sessionState.session = {
      user: { name: "Ada Lovelace", email: "ada@example.com", role: "user" },
    };
    authConfig.authDisabled = false;
    authConfig.user = null;
    orgSwitcherState.real = false;
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    orgSwitcherState.real = false;
  });

  it("the trigger reports aria-expanded as the popup opens and closes", () => {
    render(<AccountMenu collapsed />);
    const trigger = screen.getByRole("button", { name: "Ada Lovelace" });

    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
  });

  it("a pointer press on the open trigger closes it and its click does not reopen it", () => {
    renderMenu();
    const trigger = screen.getByRole("button", { name: "Ada Lovelace" });

    fireEvent.mouseDown(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger, { detail: 1 });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();

    // A new, independent activation opens it again.
    fireEvent.click(trigger, { detail: 1 });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
  });

  it("a pointer press on the closed trigger still opens it", () => {
    render(<AccountMenu collapsed />);
    const trigger = screen.getByRole("button", { name: "Ada Lovelace" });

    fireEvent.mouseDown(trigger);
    fireEvent.click(trigger, { detail: 1 });

    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
  });

  it("a pointer press whose click never lands does not swallow the next activation", () => {
    renderMenu();
    const trigger = screen.getByRole("button", { name: "Ada Lovelace" });

    fireEvent.mouseDown(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    // The pointer was released off the trigger, so no click followed.
    fireEvent.mouseDown(trigger);
    fireEvent.click(trigger, { detail: 1 });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
  });

  it("a stale pointer gate does not swallow a keyboard activation", () => {
    renderMenu();
    const trigger = screen.getByRole("button", { name: "Ada Lovelace" });

    fireEvent.mouseDown(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(trigger, { detail: 0 });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
  });

  it("a lone click on the open trigger still closes it (keyboard activation)", () => {
    renderMenu();
    const trigger = screen.getByRole("button", { name: "Ada Lovelace" });

    fireEvent.click(trigger);

    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
  });

  it("Escape closes the popup and returns focus to the trigger", () => {
    renderMenu();
    const trigger = screen.getByRole("button", { name: "Ada Lovelace" });
    const item = screen.getByRole("button", { name: "Sign out" });
    item.focus();

    fireEvent.keyDown(item, { key: "Escape" });

    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });

  it("Escape while the popup is closed is a no-op", () => {
    render(<AccountMenu collapsed />);
    const trigger = screen.getByRole("button", { name: "Ada Lovelace" });

    fireEvent.keyDown(trigger, { key: "Escape" });

    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
  });

  it("focus leaving the wrapper closes the popup, including when it lands on the trigger", () => {
    renderMenu();
    const trigger = screen.getByRole("button", { name: "Ada Lovelace" });

    fireEvent.focusOut(screen.getByRole("button", { name: "Sign out" }), {
      relatedTarget: trigger,
    });
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();

    fireEvent.click(trigger);
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    try {
      outside.focus();
      fireEvent.focusOut(screen.getByRole("button", { name: "Sign out" }), {
        relatedTarget: outside,
      });
      expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
    } finally {
      outside.remove();
    }
  });

  it("moving focus between popup items does not close the popup", () => {
    renderMenu();

    fireEvent.focusOut(
      screen.getByRole("button", { name: "Manage subscription" }),
      { relatedTarget: screen.getByRole("button", { name: "Sign out" }) },
    );

    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
    expect(
      screen
        .getByRole("button", { name: "Ada Lovelace" })
        .getAttribute("aria-expanded"),
    ).toBe("true");
  });

  it("a pointer press inside the popup with a null blur target keeps the menu and its error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );

    renderMenu();
    fireEvent.click(
      screen.getByRole("button", { name: "Manage subscription" }),
    );
    expect((await screen.findByRole("alert")).textContent).toBe(
      TRANSPORT_COPY,
    );
    const trigger = screen.getByRole("button", { name: "Ada Lovelace" });

    // A press on inert content (the plan label) moves focus to body in a
    // browser; that is not a departure from the popup.
    fireEvent.pointerDown(screen.getByText("Plan"));
    fireEvent.focusOut(screen.getByRole("button", { name: "Sign out" }), {
      relatedTarget: null,
    });

    expect(screen.getByRole("alert").textContent).toBe(TRANSPORT_COPY);
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    // Escape must still work while focus sits on body inside the popup.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });

  it("a null blur target with no pointer press inside closes the menu", () => {
    renderMenu();
    const trigger = screen.getByRole("button", { name: "Ada Lovelace" });

    fireEvent.focusOut(screen.getByRole("button", { name: "Sign out" }), {
      relatedTarget: null,
    });

    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("solo mode's trigger exposes aria-expanded and Escape closes its popup", () => {
    sessionState.session = null;
    authConfig.authDisabled = true;
    authConfig.user = { name: "Local Admin", email: "admin@local" };

    render(<AccountMenu collapsed />);
    const trigger = screen.getByRole("button", { name: "Local Admin" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    const item = screen.getByRole("button", { name: "Admin settings" });
    item.focus();
    fireEvent.keyDown(item, { key: "Escape" });

    expect(screen.queryByRole("button", { name: "Admin settings" })).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });

  it("lists the platform-admin tabs and routes each directly (#634/#635)", () => {
    sessionState.session = null;
    authConfig.authDisabled = true;
    authConfig.user = { name: "Local Admin", email: "admin@local" };

    render(<AccountMenu collapsed />);
    fireEvent.click(screen.getByRole("button", { name: "Local Admin" }));

    // The catalogs used to be reachable only through the Admin settings
    // header's sentence — now each tab is a peer menu entry of its own.
    expect(screen.getByRole("button", { name: "Admin settings" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Models" }));

    expect(push).toHaveBeenCalledWith("/admin?tab=models");
    expect(screen.queryByRole("button", { name: "Models" })).toBeNull();

    // The menu closed on the first pick; reopen it for the other tab.
    fireEvent.click(screen.getByRole("button", { name: "Local Admin" }));
    fireEvent.click(screen.getByRole("button", { name: "Tools" }));
    expect(push).toHaveBeenCalledWith("/admin?tab=tools");
  });

  it("lists Models and Tools for a real platform admin too (#635)", () => {
    sessionState.session = {
      user: { name: "Ada Lovelace", email: "ada@example.com", role: "admin" },
    };
    authConfig.authDisabled = false;

    render(<AccountMenu collapsed />);
    fireEvent.click(screen.getByRole("button", { name: "Ada Lovelace" }));

    expect(screen.getByRole("button", { name: "Admin settings" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Models" }));
    expect(push).toHaveBeenCalledWith("/admin?tab=models");

    fireEvent.click(screen.getByRole("button", { name: "Ada Lovelace" }));
    fireEvent.click(screen.getByRole("button", { name: "Tools" }));
    expect(push).toHaveBeenCalledWith("/admin?tab=tools");
  });

  it("Escape after a failed action closes the popup and clears the stale inline error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );

    renderMenu();
    fireEvent.click(
      screen.getByRole("button", { name: "Manage subscription" }),
    );
    expect((await screen.findByRole("alert")).textContent).toBe(
      TRANSPORT_COPY,
    );

    const item = screen.getByRole("button", { name: "Sign out" });
    item.focus();
    fireEvent.keyDown(item, { key: "Escape" });

    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Ada Lovelace" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("Escape closes the nested org popup first, then the account menu", () => {
    orgSwitcherState.real = true;
    render(<AccountMenu collapsed />);
    const accountTrigger = screen.getByRole("button", { name: "Ada Lovelace" });
    fireEvent.click(accountTrigger);

    const orgTrigger = screen.getByRole("button", { name: /Personal/ });
    fireEvent.click(orgTrigger);

    expect(screen.getByRole("button", { name: /Tack UI/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();

    // The org's document capture listener consumes the first Escape.
    fireEvent.keyDown(screen.getByRole("button", { name: /Tack UI/ }), {
      key: "Escape",
    });
    expect(screen.queryByRole("button", { name: /Tack UI/ })).toBeNull();
    expect(document.activeElement).toBe(orgTrigger);
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
    expect(accountTrigger.getAttribute("aria-expanded")).toBe("true");

    // The second Escape reaches the account's document bubble listener.
    fireEvent.keyDown(orgTrigger, { key: "Escape" });
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
    expect(accountTrigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(accountTrigger);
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
