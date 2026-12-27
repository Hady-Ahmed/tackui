// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import ForgotPasswordPage from "./page";

/**
 * Wires the forgot-password page's transport handling (#597), the sibling
 * of the login/signup fix (#592). Better Auth's client rejects on a
 * transport failure (the #583 probe pinned that, and the #597 probe
 * confirmed it for `requestPasswordReset`), so the unguarded await left
 * `loading` stuck and produced an unhandled rejection. The rejection now
 * shows the shared retry copy in a new inline error line and resets the
 * busy flag in `finally`.
 *
 * The page had no error line before, so the render gained the minimal one
 * the transport copy needs (matching reset-password). The returned
 * `{ error }` path stays exactly as it was — the anti-enumeration
 * confirmation renders regardless — and is pinned below so the catch
 * cannot take it over.
 *
 * The auth client is mocked at the module boundary. RTL cleanup runs in
 * afterEach (vitest's `globals: false` disables auto-cleanup).
 */

const { requestPasswordReset } = vi.hoisted(() => ({
  requestPasswordReset: vi.fn(),
}));

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: { requestPasswordReset },
}));

const TRANSPORT_COPY = "Couldn't reach the server — please try again.";
const CONFIRMATION_COPY = /If an account with that email exists/;

function fillAndSubmitRequest() {
  fireEvent.change(screen.getByPlaceholderText("Email"), {
    target: { value: "ada@example.com" },
  });
  fireEvent.submit(document.querySelector("form") as HTMLFormElement);
}

describe("ForgotPasswordPage — transport failures (#597)", () => {
  beforeEach(() => {
    requestPasswordReset.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it("a reset-request rejection shows the transport copy, re-enables the button, and keeps the form", async () => {
    requestPasswordReset.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    render(<ForgotPasswordPage />);
    fillAndSubmitRequest();

    expect(await screen.findByText(TRANSPORT_COPY)).toBeTruthy();
    // Without the `finally`, the rejected call skips setLoading(false) and
    // the button stays disabled on "Sending...".
    await waitFor(() =>
      expect(
        (
          screen.getByRole("button", {
            name: "Send reset link",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    expect(screen.queryByText(CONFIRMATION_COPY)).toBeNull();
  });

  it("rate limiting keeps the form open and tells the user when to retry", async () => {
    requestPasswordReset.mockResolvedValueOnce({
      error: { status: 429, message: "Rate limited" },
    });

    render(<ForgotPasswordPage />);
    fillAndSubmitRequest();

    expect(await screen.findByText(/wait a few minutes before requesting another link/i)).toBeTruthy();
    expect(screen.queryByText(CONFIRMATION_COPY)).toBeNull();
    expect(screen.queryByText("Rate limited")).toBeNull();
  });

  it("a successful request still shows the confirmation message", async () => {
    requestPasswordReset.mockResolvedValueOnce({ error: null });

    render(<ForgotPasswordPage />);
    fillAndSubmitRequest();

    expect(await screen.findByText(CONFIRMATION_COPY)).toBeTruthy();
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
  });
});
