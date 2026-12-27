// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import SignupPage from "./page";

/**
 * Wires the signup page's transport-failure handling (#592). Better Auth's
 * client rejects on a transport failure (the #583 probe pinned that), so an
 * unguarded `await authClient.*` left the submit locked and produced an
 * unhandled rejection. Both handlers now catch the rejection, show the
 * shared retry copy in the page's existing line, and reset their busy flag
 * in `finally`; the `{ error }`, verification-prompt and `/app` navigation
 * paths are unchanged.
 *
 * The auth client and router are mocked at the module boundary; the page
 * still fetches its own config from `/api/auth/config`, so `fetch` is
 * stubbed per render and restored in afterEach. `window.location` uses the
 * delete/reassign stub from the invite/account-menu suites because the
 * success path assigns `href`. RTL cleanup runs in afterEach (vitest's
 * `globals: false` disables auto-cleanup).
 */

const { signUpEmail, signInSocial, router, currentRedirect } = vi.hoisted(() => ({
  signUpEmail: vi.fn(),
  signInSocial: vi.fn(),
  router: { push: vi.fn(), refresh: vi.fn() },
  currentRedirect: { value: null as string | null },
}));

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: {
    signUp: { email: signUpEmail },
    signIn: { social: signInSocial },
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
  useSearchParams: () => ({ get: () => currentRedirect.value }),
}));

const TRANSPORT_COPY = "Couldn't reach the server — please try again.";

const baseConfig = {
  emailAndPassword: true,
  social: ["google"],
  oidc: false,
  authDisabled: false,
  emailVerification: false,
};

function stubConfig(overrides: Partial<typeof baseConfig> = {}) {
  const fetchMock = vi.fn(
    async () =>
      ({
        ok: true,
        json: async () => ({ ...baseConfig, ...overrides }),
      }) as Response,
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function renderSignup(overrides: Partial<typeof baseConfig> = {}) {
  stubConfig(overrides);
  const result = render(<SignupPage />);
  await screen.findByPlaceholderText("Name");
  return result;
}

function fillAndSubmitSignUp() {
  fireEvent.change(screen.getByPlaceholderText("Name"), {
    target: { value: "Ada Lovelace" },
  });
  fireEvent.change(screen.getByPlaceholderText("Email"), {
    target: { value: "ada@example.com" },
  });
  fireEvent.change(
    screen.getByPlaceholderText("Password (min 8 characters)"),
    { target: { value: "correct-horse-battery" } },
  );
  fireEvent.submit(document.querySelector("form") as HTMLFormElement);
}

describe("SignupPage", () => {
  const originalLocation = window.location;
  let locationStub: { href: string; origin: string };

  beforeEach(() => {
    currentRedirect.value = null;
    signUpEmail.mockReset();
    signInSocial.mockReset();
    router.push.mockReset();
    router.refresh.mockReset();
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

  it("email sign-up rejection shows the transport copy, resets loading, and never navigates", async () => {
    signUpEmail.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    await renderSignup();
    fillAndSubmitSignUp();

    expect(await screen.findByText(TRANSPORT_COPY)).toBeTruthy();
    const submit = screen.getByRole("button", {
      name: "Create account",
    }) as HTMLButtonElement;
    // Without the `finally`, the rejected call skips setLoading(false) and
    // the form stays disabled ("Creating account...").
    await waitFor(() => expect(submit.disabled).toBe(false));
    expect(locationStub.href).toBe("");
    expect(router.push).not.toHaveBeenCalled();
  });

  it("social sign-in rejection shows the transport copy in the page error line", async () => {
    signInSocial.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    await renderSignup();
    fireEvent.click(
      screen.getByRole("button", { name: "Continue with Google" }),
    );

    expect(await screen.findByText(TRANSPORT_COPY)).toBeTruthy();
    expect(locationStub.href).toBe("");
  });

  it("starts OIDC sign-in when SSO is the only configured external provider", async () => {
    signInSocial.mockResolvedValueOnce({ error: null });

    await renderSignup({ social: [], oidc: true });
    fireEvent.click(screen.getByRole("button", { name: "Continue with SSO" }));

    expect(signInSocial).toHaveBeenCalledWith({
      provider: "oidc",
      callbackURL: "/app",
    });
  });

  it("a successful sign-up with email verification still shows the check-your-email prompt", async () => {
    signUpEmail.mockResolvedValueOnce({ error: null });

    await renderSignup({ emailVerification: true });
    fillAndSubmitSignUp();

    expect(await screen.findByText("Check your email")).toBeTruthy();
    expect(locationStub.href).toBe("");
  });

  it("a successful sign-up without verification still hard-navigates to /app", async () => {
    signUpEmail.mockResolvedValueOnce({ error: null });

    await renderSignup();
    fillAndSubmitSignUp();

    await waitFor(() =>
      expect(locationStub.href).toBe("http://localhost:3000/app"),
    );
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
  });

  it("carries the selected listing to email verification and the sign-in link", async () => {
    currentRedirect.value = "/app/catalog#weather-bot";
    signUpEmail.mockResolvedValueOnce({ error: null });

    await renderSignup({ emailVerification: true });
    expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href"))
      .toBe("/login?redirect=%2Fapp%2Fcatalog%23weather-bot");
    fillAndSubmitSignUp();

    expect(await screen.findByText("Check your email")).toBeTruthy();
    expect(signUpEmail).toHaveBeenCalledWith(expect.objectContaining({
      callbackURL: "/verify-email?redirect=%2Fapp%2Fcatalog%23weather-bot",
    }));
  });

  it("opens the selected listing immediately when email verification is off", async () => {
    currentRedirect.value = "/app/catalog#weather-bot";
    signUpEmail.mockResolvedValueOnce({ error: null });

    await renderSignup();
    fillAndSubmitSignUp();

    await waitFor(() => expect(locationStub.href).toBe("http://localhost:3000/app/catalog#weather-bot"));
  });

  it("a rejected sign-up offers recovery without repeating the server message", async () => {
    signUpEmail.mockResolvedValueOnce({
      error: { message: "Email already registered" },
    });

    await renderSignup();
    fillAndSubmitSignUp();

    expect(await screen.findByText(/check your details, or sign in/i)).toBeTruthy();
    expect(screen.queryByText("Email already registered")).toBeNull();
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
    expect(locationStub.href).toBe("");
  });
});
