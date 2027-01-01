// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createAuthClient } from "better-auth/react";
import { AccountMenu } from "./account-menu";

// The auth client and data hooks are mocked at the module boundary.
const { signOut, push, refresh, sessionState, authConfig } =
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
      saasMode: false,
      user: null as { name?: string; email?: string } | null,
    },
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
    signOut,
  },
}));

vi.mock("@/lib/auth/use-auth-config", () => ({
  useAuthConfig: () => ({
    config: authConfig,
    loading: false,
  }),
}));

vi.mock("@/lib/billing/use-invitations", () => ({
  useInvitations: () => ({ count: 0, invitations: [], refresh: () => {} }),
}));

const TRANSPORT_COPY = "Couldn't reach the server — please try again.";
const SIGNOUT_COPY = "Couldn't sign out — please try again.";

function renderMenu() {
  render(<AccountMenu collapsed />);
  fireEvent.click(screen.getByRole("button", { name: "Ada Lovelace" }));
}

describe("AccountMenu — hosted navigation", () => {
  beforeEach(() => {
    sessionState.session = {
      user: { name: "Ada Lovelace", email: "ada@example.com", role: "user" },
    };
    authConfig.authDisabled = false;
    authConfig.saasMode = false;
  });

  afterEach(() => {
    authConfig.saasMode = false;
    cleanup();
  });

  it("links to the demo and homepage in hosted mode", () => {
    authConfig.saasMode = true;
    renderMenu();
    expect(screen.getByRole("link", { name: "Try the demo" }).getAttribute("href")).toBe("/demo");
    expect(screen.getByRole("link", { name: "TackUI home" }).getAttribute("href")).toBe("/");
  });

  it("omits hosted links for a signed-in self-hosted account", () => {
    renderMenu();
    expect(screen.queryByRole("link", { name: "Try the demo" })).toBeNull();
    expect(screen.queryByRole("link", { name: "TackUI home" })).toBeNull();
  });
});

describe("AccountMenu — inline action failures (#583)", () => {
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
  });

  afterEach(cleanup);

  it("keeps Sign out focusable and stops a second activation while it is pending", async () => {
    signOut.mockImplementationOnce(() => new Promise(() => {}));
    renderMenu();
    const button = screen.getByRole("button", { name: "Sign out" }) as HTMLButtonElement;

    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBe("true"));
    expect(button.disabled).toBe(false);
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    expect(signOut).toHaveBeenCalledTimes(1);
  });

  it("clears the previous error on retry and keeps focus on Sign out", async () => {
    signOut
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockImplementationOnce(() => new Promise(() => {}));
    renderMenu();
    const button = screen.getByRole("button", { name: "Sign out" });
    button.focus();

    fireEvent.click(button);
    expect((await screen.findByRole("alert")).textContent).toBe(TRANSPORT_COPY);
    expect(button.getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(button);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);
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
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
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
      screen.getByRole("link", { name: "Account settings" }),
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
    signOut.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    renderMenu();
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      TRANSPORT_COPY,
    );
    const trigger = screen.getByRole("button", { name: "Ada Lovelace" });

    // A pointer press on the error can move focus to body in a browser.
    fireEvent.pointerDown(screen.getByRole("alert"));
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

  it("shows one Admin settings entry in solo mode, with no Models/Tools entries (#638)", () => {
    sessionState.session = null;
    authConfig.authDisabled = true;
    authConfig.user = { name: "Local Admin", email: "admin@local" };

    render(<AccountMenu collapsed />);
    fireEvent.click(screen.getByRole("button", { name: "Local Admin" }));

    // Models and Tools are tabs on /admin (#635) — the menu has a single
    // entry that lands on the page and lets the tabs do the navigating.
    expect(screen.getByRole("button", { name: "Admin settings" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Models" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Tools" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Admin settings" }));
    expect(push).toHaveBeenCalledWith("/admin");
  });

  it("shows one Admin settings entry for a real platform admin too (#638)", () => {
    sessionState.session = {
      user: { name: "Ada Lovelace", email: "ada@example.com", role: "admin" },
    };
    authConfig.authDisabled = false;

    render(<AccountMenu collapsed />);
    fireEvent.click(screen.getByRole("button", { name: "Ada Lovelace" }));

    expect(screen.getByRole("button", { name: "Admin settings" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Models" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Tools" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Admin settings" }));
    expect(push).toHaveBeenCalledWith("/admin");
  });

  it("Escape after a failed action closes the popup and clears the stale inline error", async () => {
    signOut.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    renderMenu();
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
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

  it("links to Account settings and leaves workspace actions in the switcher", () => {
    renderMenu();
    expect(screen.getByRole("link", { name: "Account settings" }).getAttribute("href")).toBe("/app/account");
    expect(screen.queryByRole("button", { name: /Workspace:/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "New workspace" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Manage subscription" })).toBeNull();
    expect(screen.queryByRole("button", { name: "API keys & tokens" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Connections" })).toBeNull();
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
