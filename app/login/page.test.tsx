// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import LoginPage from "./page";

/**
 * Wires the login page's transport-failure handling (#592). Better Auth's
 * client rejects on a transport failure (the #583 probe pinned that), so an
 * unguarded `await authClient.*` left the submit locked and produced an
 * unhandled rejection. Each handler now catches the rejection, shows the
 * shared retry copy in the page's existing line, and resets its busy flag
 * in `finally` — success and returned `{ error }` paths are unchanged.
 *
 * The auth client, router and auth-config hook are mocked at the module
 * boundary. `window.location` is stubbed with the delete/reassign pattern
 * from the invite/account-menu suites because the success path assigns
 * `href`. RTL cleanup runs in afterEach (vitest's `globals: false`
 * disables auto-cleanup).
 */

const {
  signInEmail,
  signInSocial,
  sendVerificationEmail,
  router,
  currentRedirect,
} = vi.hoisted(() => ({
  signInEmail: vi.fn(),
  signInSocial: vi.fn(),
  sendVerificationEmail: vi.fn(),
  router: { push: vi.fn(), refresh: vi.fn() },
  currentRedirect: { value: null as string | null },
}));

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: {
    signIn: { email: signInEmail, social: signInSocial },
    sendVerificationEmail,
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
  useSearchParams: () => ({
    get: (key: string) =>
      key === "redirect" ? currentRedirect.value : null,
  }),
}));

vi.mock("@/lib/auth/use-auth-config", () => ({
  useAuthConfig: () => ({
    config: {
      emailAndPassword: true,
      social: ["google"],
      oidc: false,
      authDisabled: false,
      emailVerification: true,
      user: null,
    },
    loading: false,
  }),
}));

const TRANSPORT_COPY = "Couldn't reach the server — please try again.";

function fillAndSubmitSignIn() {
  fireEvent.change(screen.getByPlaceholderText("Email"), {
    target: { value: "ada@example.com" },
  });
  fireEvent.change(screen.getByPlaceholderText("Password"), {
    target: { value: "correct-horse-battery" },
  });
  fireEvent.submit(document.querySelector("form") as HTMLFormElement);
}

describe("LoginPage — transport failures (#592)", () => {
  const originalLocation = window.location;
  let locationStub: { href: string; origin: string };

  beforeEach(() => {
    signInEmail.mockReset();
    signInSocial.mockReset();
    sendVerificationEmail.mockReset();
    router.push.mockReset();
    router.refresh.mockReset();
    currentRedirect.value = null;
    locationStub = { href: "", origin: "http://localhost:3000" };
    delete (window as { location?: Location }).location;
    (window as { location?: Location }).location =
      locationStub as unknown as Location;
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete (window as { location?: Location }).location;
    (window as { location?: Location }).location = originalLocation;
  });

  it("email sign-in rejection shows the transport copy, resets loading, and never navigates", async () => {
    signInEmail.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    render(<LoginPage />);
    fillAndSubmitSignIn();

    expect(await screen.findByText(TRANSPORT_COPY)).toBeTruthy();
    const submit = screen.getByRole("button", {
      name: "Sign in",
    }) as HTMLButtonElement;
    // Without the `finally`, the rejected call skips setLoading(false) and
    // the form stays disabled/spinning.
    await waitFor(() => expect(submit.disabled).toBe(false));
    expect(locationStub.href).toBe("");
    expect(router.push).not.toHaveBeenCalled();
  });

  it("resend-verification rejection shows the transport copy and re-enables the button", async () => {
    signInEmail.mockResolvedValueOnce({ error: { status: 403 } });
    sendVerificationEmail.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    render(<LoginPage />);
    fillAndSubmitSignIn();

    const resend = (await screen.findByRole("button", {
      name: "Resend verification email",
    })) as HTMLButtonElement;
    fireEvent.click(resend);

    expect(await screen.findByText(TRANSPORT_COPY)).toBeTruthy();
    // Without the `finally`, `resending` stays true and the button stays
    // disabled ("Sending...").
    await waitFor(() => expect(resend.disabled).toBe(false));
    expect(screen.getByText("Resend verification email")).toBeTruthy();
  });

  it("social sign-in rejection shows the transport copy in the page error line", async () => {
    signInSocial.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    render(<LoginPage />);
    fireEvent.click(
      screen.getByRole("button", { name: "Continue with Google" }),
    );

    expect(await screen.findByText(TRANSPORT_COPY)).toBeTruthy();
    expect(locationStub.href).toBe("");
  });

  it("email sign-in success still hard-navigates to the redirect target", async () => {
    signInEmail.mockResolvedValueOnce({ error: null });

    render(<LoginPage />);
    fillAndSubmitSignIn();

    await waitFor(() => expect(locationStub.href).toBe("/app"));
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
  });

  it("a validated redirect param is honored on success", async () => {
    currentRedirect.value = "/app/agents";
    signInEmail.mockResolvedValueOnce({ error: null });

    render(<LoginPage />);
    fillAndSubmitSignIn();

    await waitFor(() => expect(locationStub.href).toBe("/app/agents"));
  });

  it("a returned sign-in error keeps the server's message, not the transport copy", async () => {
    // A resolved `{ error }` is an HTTP response, not a transport failure:
    // the catch must never own this branch.
    signInEmail.mockResolvedValueOnce({
      error: { status: 401, message: "Invalid credentials" },
    });

    render(<LoginPage />);
    fillAndSubmitSignIn();

    expect(await screen.findByText("Invalid credentials")).toBeTruthy();
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
    expect(locationStub.href).toBe("");
  });
});
