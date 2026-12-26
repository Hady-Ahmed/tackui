import { describe, expect, it } from "vitest";
import { authRedirectHref, normalizeVerificationCallback, safeAuthRedirect } from "./auth-redirect";

describe("auth redirects", () => {
  const listing = "/app/catalog#weather-bot";
  const verification = "/verify-email?redirect=%2Fapp%2Fcatalog%23weather-bot";

  it("keeps a local pathname, query, and fragment intact", () => {
    expect(safeAuthRedirect(listing)).toBe(listing);
    const target = "/app/catalog?view=all#weather-bot";
    const url = new URL(authRedirectHref("/signup", target), "https://tackui.example");
    expect(url.pathname).toBe("/signup");
    expect(url.searchParams.get("redirect")).toBe(target);
  });

  it.each([null, "https://other.example", "//other.example", "/\\other.example", "/\t/other.example", "/\r/tackui.invalid"])(
    "falls back for an unsafe or missing destination %s",
    (destination) => {
      expect(safeAuthRedirect(destination)).toBe("/app");
      expect(authRedirectHref("/login", destination)).toBe("/login");
      const callback = "/verify-email?" + new URLSearchParams({ redirect: destination ?? "" });
      expect(normalizeVerificationCallback(callback)).toBe("/verify-email");
    },
  );

  it("keeps the selected listing through email verification and discards unrelated callback data", () => {
    expect(normalizeVerificationCallback(verification)).toBe(verification);
    expect(normalizeVerificationCallback(verification + "&error=invalid_token")).toBe(verification);
    expect(normalizeVerificationCallback("/app/other?redirect=%2Fapp%2Fcatalog")).toBe("/verify-email");
    expect(normalizeVerificationCallback("/")).toBe("/verify-email");
    expect(normalizeVerificationCallback("https://other.example" + verification)).toBe("/verify-email");
  });
});
