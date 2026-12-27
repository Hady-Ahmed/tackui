// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import VerifyEmailPage from "./page";

/**
 * Wires the verify-email page's resend transport handling (#597) and its
 * narrowed try (#604), the sibling of the login/signup fix (#592). Better
 * Auth's client rejects on a transport failure (the #583 probe pinned
 * that, and the #597 probe confirmed it for `sendVerificationEmail`), so
 * only the await sits in the try: a rejection shows the shared retry copy
 * and resets the busy flag in `finally`, while the result branches run
 * after it. A resolved-but-unusable value (undefined or null) is treated
 * as a failed request and shows the same retry copy, never the
 * confirmation.
 *
 * The auth client, router and search params are mocked at the module
 * boundary. RTL cleanup runs in afterEach (vitest's `globals: false`
 * disables auto-cleanup).
 */

const { sendVerificationEmail, router, currentError, currentRedirect } = vi.hoisted(() => ({
  sendVerificationEmail: vi.fn(),
  router: { push: vi.fn(), refresh: vi.fn() },
  currentError: { value: "invalid_token" as string | null },
  currentRedirect: { value: null as string | null },
}));

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: { sendVerificationEmail },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
  useSearchParams: () => ({
    get: (key: string) => (key === "error" ? currentError.value : currentRedirect.value),
  }),
}));

const TRANSPORT_COPY = "Couldn't reach the server — please try again.";
const SUCCESS_COPY =
  "If an account exists, a new verification link has been sent.";

function fillAndSubmitResend() {
  fireEvent.change(screen.getByPlaceholderText("your@email.com"), {
    target: { value: "ada@example.com" },
  });
  fireEvent.submit(document.querySelector("form") as HTMLFormElement);
}

describe("VerifyEmailPage — resend transport failures (#597)", () => {
  beforeEach(() => {
    sendVerificationEmail.mockReset();
    router.push.mockReset();
    router.refresh.mockReset();
    currentError.value = "invalid_token";
    currentRedirect.value = null;
  });

  afterEach(() => {
    cleanup();
  });

  it("continues to sign-in with the selected listing after email verification", () => {
    currentError.value = null;
    currentRedirect.value = "/app/catalog#weather-bot";
    render(<VerifyEmailPage />);
    fireEvent.click(screen.getByRole("button", { name: "Continue to sign in" }));
    expect(router.push).toHaveBeenCalledWith("/login?redirect=%2Fapp%2Fcatalog%23weather-bot");
  });

  it("a resend rejection shows the transport copy and re-enables the button", async () => {
    sendVerificationEmail.mockRejectedValueOnce(
      new TypeError("Failed to fetch"),
    );

    render(<VerifyEmailPage />);
    fillAndSubmitResend();

    expect(await screen.findByText(TRANSPORT_COPY)).toBeTruthy();
    // Without the `finally`, the rejected call skips setResending(false)
    // and the button stays disabled on "Sending...".
    await waitFor(() =>
      expect(
        (
          screen.getByRole("button", {
            name: "Resend verification email",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    expect(screen.queryByText(SUCCESS_COPY)).toBeNull();
  });

  it("an undefined resolved value shows the transport copy and re-enables the button", async () => {
    sendVerificationEmail.mockResolvedValueOnce(undefined);

    render(<VerifyEmailPage />);
    fillAndSubmitResend();

    expect(await screen.findByText(TRANSPORT_COPY)).toBeTruthy();
    await waitFor(() =>
      expect(
        (
          screen.getByRole("button", {
            name: "Resend verification email",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    expect(screen.queryByText(SUCCESS_COPY)).toBeNull();
  });

  it("a null resolved value shows the transport copy, not the confirmation", async () => {
    sendVerificationEmail.mockResolvedValueOnce(null);

    render(<VerifyEmailPage />);
    fillAndSubmitResend();

    expect(await screen.findByText(TRANSPORT_COPY)).toBeTruthy();
    await waitFor(() =>
      expect(
        (
          screen.getByRole("button", {
            name: "Resend verification email",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    expect(screen.queryByText(SUCCESS_COPY)).toBeNull();
  });

  it("rate limiting explains when the user can try again", async () => {
    sendVerificationEmail.mockResolvedValueOnce({
      error: { status: 429, message: "Too many requests" },
    });

    render(<VerifyEmailPage />);
    fillAndSubmitResend();

    expect(await screen.findByText(/wait a few minutes and try again/i)).toBeTruthy();
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
    await waitFor(() =>
      expect(
        (
          screen.getByRole("button", {
            name: "Resend verification email",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
  });

  it("a successful resend still shows the confirmation message", async () => {
    sendVerificationEmail.mockResolvedValueOnce({ error: null });

    render(<VerifyEmailPage />);
    fillAndSubmitResend();

    expect(await screen.findByText(SUCCESS_COPY)).toBeTruthy();
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
  });
});
