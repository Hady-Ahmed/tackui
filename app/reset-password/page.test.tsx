// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import ResetPasswordPage from "./page";

/**
 * Wires the reset-password page's transport handling (#597), the sibling
 * of the login/signup fix (#592). Better Auth's client rejects on a
 * transport failure (the #583 probe pinned that, and the #597 probe
 * confirmed it for `resetPassword`), so the unguarded await left `loading`
 * stuck and produced an unhandled rejection. The rejection now shows the
 * shared retry copy in the existing form-error line and resets the busy
 * flag in `finally`; the `{ error }` and success-navigation paths are
 * unchanged. The success navigation stays outside the try, per the #592
 * review, so a throw there is not labeled a transport failure.
 *
 * The auth client, router and search params are mocked at the module
 * boundary; a valid `token` is driven through `useSearchParams` so the
 * form renders. RTL cleanup runs in afterEach (vitest's `globals: false`
 * disables auto-cleanup).
 */

const { resetPassword, router, currentToken, currentError } = vi.hoisted(
  () => ({
    resetPassword: vi.fn(),
    router: { push: vi.fn(), refresh: vi.fn() },
    currentToken: { value: "valid-token" as string | null },
    currentError: { value: null as string | null },
  }),
);

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: { resetPassword },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
  useSearchParams: () => ({
    get: (key: string) => {
      if (key === "token") return currentToken.value;
      if (key === "error") return currentError.value;
      return null;
    },
  }),
}));

const TRANSPORT_COPY = "Couldn't reach the server — please try again.";

function fillAndSubmitReset() {
  fireEvent.change(
    screen.getByPlaceholderText("New password (min 8 characters)"),
    { target: { value: "correct-horse-battery" } },
  );
  fireEvent.change(screen.getByPlaceholderText("Confirm new password"), {
    target: { value: "correct-horse-battery" },
  });
  fireEvent.submit(document.querySelector("form") as HTMLFormElement);
}

describe("ResetPasswordPage — transport failures (#597)", () => {
  beforeEach(() => {
    resetPassword.mockReset();
    router.push.mockReset();
    router.refresh.mockReset();
    currentToken.value = "valid-token";
    currentError.value = null;
  });

  afterEach(() => {
    cleanup();
  });

  it("a reset rejection shows the transport copy, re-enables the button, and never navigates", async () => {
    resetPassword.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    render(<ResetPasswordPage />);
    fillAndSubmitReset();

    expect(await screen.findByText(TRANSPORT_COPY)).toBeTruthy();
    // Without the `finally`, the rejected call skips setLoading(false) and
    // the button stays disabled on "Resetting...".
    await waitFor(() =>
      expect(
        (
          screen.getByRole("button", {
            name: "Reset password",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    expect(router.push).not.toHaveBeenCalled();
  });

  it("an invalid token points the user to request a new reset link", async () => {
    resetPassword.mockResolvedValueOnce({
      error: { code: "INVALID_TOKEN", message: "Invalid or expired token" },
    });

    render(<ResetPasswordPage />);
    fillAndSubmitReset();

    expect(await screen.findByText(/this reset link is invalid or expired/i)).toBeTruthy();
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
    expect(router.push).not.toHaveBeenCalled();
  });

  it("a successful reset still navigates to the login page", async () => {
    resetPassword.mockResolvedValueOnce({ error: null });

    render(<ResetPasswordPage />);
    fillAndSubmitReset();

    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/login"));
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
  });
});
