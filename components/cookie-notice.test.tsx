// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CookieNotice } from "./cookie-notice";

/**
 * Component tests for the SaaS-mode cookie notice (#480). The component
 * is self-contained (no data hooks), so nothing is mocked — the suite
 * conventions still apply: jsdom via the per-file `@vitest-environment`
 * directive, RTL cleanup in afterEach (vitest's `globals: false`
 * disables RTL's auto-cleanup), and localStorage cleared per test
 * (jsdom's storage persists across tests in a file).
 *
 * jsdom cannot observe viewport overlap — the original bug (#480) was a
 * bottom-center fixed notice sitting over the chat composer and
 * intercepting its pointer events — so the placement is pinned at the
 * class-string level below: the fixed container must carry the
 * top-center utilities and must NOT carry the old `bottom-4`. That is a
 * deliberate regression pin; the "why" lives in the component docstring.
 *
 * Since #512 the notice renders through the shared notice stack
 * (see notice-stack.test.tsx for the cross-notice stacking pins): the
 * fixed container found below is the stack host, and the card itself
 * keeps only its visual identity + pointer-events opt-in.
 */

const NOTICE_TEXT = /We use essential cookies for authentication/;
const STORAGE_KEY = "cookie-notice-dismissed";

/** The fixed-positioned notice container — the shared stack host since #512 (the text sits three divs deep). */
function noticeContainer(): Element {
  const container = screen.getByText(NOTICE_TEXT).closest("div.fixed");
  if (!container) throw new Error("the cookie notice is not fixed-positioned");
  return container;
}

const hasClass = (el: Element, cls: string) => el.classList.contains(cls);

describe("CookieNotice", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it("first visit: renders the notice text, the privacy-policy link, and the OK control", () => {
    render(<CookieNotice />);
    expect(screen.getByText(NOTICE_TEXT)).toBeTruthy();
    expect(screen.getByText(/No advertising or tracking cookies/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "privacy policy" }).getAttribute("href")).toBe(
      "/privacy",
    );
    expect(screen.getByRole("button", { name: "OK" })).toBeTruthy();
  });

  it("clicking OK dismisses the notice and persists the dismissal to localStorage", () => {
    render(<CookieNotice />);
    expect(screen.getByText(NOTICE_TEXT)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(screen.queryByText(NOTICE_TEXT)).toBeNull();
    expect(localStorage.getItem(STORAGE_KEY)).toBe("1");
  });

  it("a previously-dismissed browser never shows the notice again", () => {
    localStorage.setItem(STORAGE_KEY, "1");
    render(<CookieNotice />);
    expect(screen.queryByText(NOTICE_TEXT)).toBeNull();
    expect(screen.queryByRole("button", { name: "OK" })).toBeNull();
  });

  it("placement: fixed top-center of the viewport via the shared notice stack — never re-anchored to the bottom over the composer (#480/#512 regression pins)", () => {
    // Deliberate regression pin: jsdom can't test viewport overlap, so
    // the position is pinned at the class-string level. The bottom of
    // the chat surface belongs to the composer at every viewport — the
    // notice must stay top-center (see the component docstring). Since
    // #512 the fixed container is the shared stack host, and the card
    // itself no longer carries its own fixed positioning (the stack
    // supplies it) — it keeps its visual identity and opts pointer
    // events back in.
    render(<CookieNotice />);
    const host = noticeContainer();
    expect(host.id).toBe("notice-stack");
    expect(hasClass(host, "fixed")).toBe(true);
    expect(hasClass(host, "top-4")).toBe(true);
    expect(hasClass(host, "left-1/2")).toBe(true);
    expect(hasClass(host, "-translate-x-1/2")).toBe(true);
    expect(hasClass(host, "z-50")).toBe(true);
    expect(hasClass(host, "bottom-4")).toBe(false);
    const card = host.firstElementChild;
    if (!card) throw new Error("the cookie notice card is missing");
    expect(hasClass(card, "fixed")).toBe(false);
    expect(hasClass(card, "pointer-events-auto")).toBe(true);
    expect(hasClass(card, "rounded-lg")).toBe(true);
    expect(hasClass(card, "p-3")).toBe(true);
    expect(hasClass(card, "shadow-lg")).toBe(true);
  });
});
