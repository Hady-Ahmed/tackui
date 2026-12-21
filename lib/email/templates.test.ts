import { describe, it, expect } from "vitest";
import {
  missionNotificationEmail,
  passwordResetEmail,
  verificationEmail,
} from "./templates";

describe("verificationEmail", () => {
  const user = { name: "Alice", email: "alice@example.com" };
  const url = "https://app.example.com/api/auth/verify-email?token=abc123";

  it("returns subject, html, and text", () => {
    const result = verificationEmail(user, url);
    expect(result.subject).toBe("Verify your email address");
    expect(result.html).toBeTruthy();
    expect(result.text).toBeTruthy();
  });

  it("includes the verification URL in both html and text", () => {
    const result = verificationEmail(user, url);
    expect(result.html).toContain(url);
    expect(result.text).toContain(url);
  });

  it("includes the user's name", () => {
    const result = verificationEmail(user, url);
    expect(result.html).toContain("Alice");
    expect(result.text).toContain("Alice");
  });

  it("falls back to email when name is null", () => {
    const result = verificationEmail(
      { name: null, email: "bob@example.com" },
      url,
    );
    expect(result.html).toContain("bob@example.com");
    expect(result.text).toContain("bob@example.com");
  });

  it("escapes HTML in the user's name", () => {
    const result = verificationEmail(
      { name: "<script>alert('xss')</script>", email: "evil@example.com" },
      url,
    );
    expect(result.html).not.toContain("<script>");
    expect(result.html).toContain("&lt;script&gt;");
  });
});

describe("passwordResetEmail", () => {
  const user = { name: "Bob", email: "bob@example.com" };
  const url = "https://app.example.com/reset-password?token=xyz789";

  it("returns subject, html, and text", () => {
    const result = passwordResetEmail(user, url);
    expect(result.subject).toBe("Reset your password");
    expect(result.html).toBeTruthy();
    expect(result.text).toBeTruthy();
  });

  it("includes the reset URL in both html and text", () => {
    const result = passwordResetEmail(user, url);
    expect(result.html).toContain(url);
    expect(result.text).toContain(url);
  });

  it("includes the user's name", () => {
    const result = passwordResetEmail(user, url);
    expect(result.html).toContain("Bob");
    expect(result.text).toContain("Bob");
  });

  it("escapes HTML in the user's name", () => {
    const result = passwordResetEmail(
      { name: "<img src=x onerror=alert(1)>", email: "evil@example.com" },
      url,
    );
    expect(result.html).not.toContain("<img");
    expect(result.html).toContain("&lt;img");
  });
});

describe("missionNotificationEmail", () => {
  const url = "https://app.example.com/app?mission=m1";

  it("uses a transition-specific subject and links to the mission", () => {
    const checkIn = missionNotificationEmail({
      kind: "check_in", title: "Five drafts", missionUrl: url,
    });
    expect(checkIn.subject).toBe("Mission check-in ready: Five drafts");
    expect(checkIn.text).toContain(url);
    const blocked = missionNotificationEmail({
      kind: "blocked",
      title: "Five drafts",
      missionUrl: url,
    });
    expect(blocked.subject).toBe("Your mission needs you: Five drafts");
    expect(blocked.html).toContain(url);
    expect(blocked.text).toContain(url);
    expect(blocked.text).toContain("request for you in Chat");

    expect(
      missionNotificationEmail({
        kind: "completed",
        title: "Five drafts",
        missionUrl: url,
      }).subject,
    ).toBe("Your mission finished: Five drafts");

    expect(
      missionNotificationEmail({
        kind: "paused",
        title: "Five drafts",
        reason: "the cycle budget is exhausted",
        missionUrl: url,
      }).subject,
    ).toBe("Your mission paused: the cycle budget is exhausted");
  });

  it("escapes a hostile mission title in the HTML body", () => {
    const result = missionNotificationEmail({
      kind: "completed",
      title: "<img src=x onerror=alert(1)>",
      missionUrl: url,
    });
    expect(result.html).not.toContain("<img");
    expect(result.html).toContain("&lt;img");
  });

  it("is link-only: no transcript, tool args, or goal text", () => {
    const result = missionNotificationEmail({
      kind: "failed",
      title: "Five drafts",
      missionUrl: url,
    });
    expect(result.text).toContain("Five drafts");
    expect(result.text).not.toMatch(/secret|tool|goal|cycle/i);
  });

  it("flattens header-breaking whitespace in the title and reason", () => {
    const result = missionNotificationEmail({
      kind: "paused",
      title: "Five\r\ndrafts",
      reason: "budget\r\nexhausted",
      missionUrl: url,
    });
    expect(result.subject).toBe(
      "Your mission paused: budget exhausted",
    );
    expect(result.subject).not.toMatch(/[\r\n]/);
    expect(result.text).toContain("Five drafts");
  });
});
