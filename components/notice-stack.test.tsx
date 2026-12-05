// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CookieNotice } from "./cookie-notice";
import { UpgradedBanner } from "./upgraded-banner";

/**
 * Component tests for the shared notice stack (#512). The cookie notice
 * (root-layout subtree) and the upgrade banner (page subtree) must land
 * in ONE stack container laid out as a column, so both can be live at
 * the same viewport spot without overlapping.
 *
 * jsdom cannot observe viewport geometry — getBoundingClientRect is all
 * zeros — so overlap-freedom is pinned constructively, the same way the
 * #480 placement pins work at the class-string level: both cards must be
 * distinct siblings inside the single flex-column stack container
 * (column layout cannot overlap siblings), the container must carry the
 * shared top-center geometry, and the pointer-events discipline must
 * keep the empty band and the inter-card gap click-through.
 *
 * The stack host is a module-scoped DOM node created on the first live
 * notice and kept for the document's lifetime — within this file it
 * persists across tests by design (like jsdom's localStorage and URL).
 * The host-laziness test below must therefore stay FIRST: once a later
 * test has mounted a live notice, the host exists for the rest of the
 * file's document.
 */

const NOTICE_TEXT = /We use essential cookies for authentication/;
const TEAM_LINE = "You're on Team — invites are open.";
const FALLBACK_LINE =
  "If your plan hasn't updated yet, give it a few seconds and refresh.";

/** The shared fixed-position host both notices portal into. */
function stackHost(): HTMLElement {
  const host = document.getElementById("notice-stack");
  if (!host) throw new Error("the notice-stack host is not mounted");
  return host;
}

function setUrl(search: string) {
  window.history.replaceState({}, "", `/app${search}`);
}

function renderBothNotices() {
  return render(
    <>
      <UpgradedBanner />
      <CookieNotice />
    </>,
  );
}

const hasClass = (el: Element, cls: string) => el.classList.contains(cls);

describe("NoticeSlot stack", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    setUrl("");
  });

  it("quiet notices create no stack host at all — the container exists only once a notice is live", () => {
    // Runs first: the host is module-scoped and never torn down, so this
    // pin only holds before any live notice has mounted in this file.
    // Quiet = the cookie notice already dismissed + no checkout param.
    localStorage.setItem("cookie-notice-dismissed", "1");
    renderBothNotices();
    expect(document.getElementById("notice-stack")).toBeNull();
    expect(screen.queryByText(NOTICE_TEXT)).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("both notices live at once: one shared container, the two cards are distinct siblings inside it", () => {
    setUrl("?upgraded=team");
    renderBothNotices();
    const cards = Array.from(stackHost().children);
    expect(cards).toHaveLength(2);
    const cookieCard = cards.find((c) => c.textContent?.includes("essential cookies"));
    const bannerCard = cards.find((c) => c.textContent?.includes(TEAM_LINE));
    expect(cookieCard).toBeDefined();
    expect(bannerCard).toBeDefined();
    expect(cookieCard).not.toBe(bannerCard);
  });

  it("the container carries the shared top-center geometry plus the column + gap layout (#480/#512 pins)", () => {
    setUrl("?upgraded=team");
    renderBothNotices();
    const host = stackHost();
    for (const cls of [
      "fixed",
      "top-4",
      "left-1/2",
      "-translate-x-1/2",
      "z-50",
      "w-[calc(100%-2rem)]",
      "max-w-xl",
      "flex",
      "flex-col",
      "gap-2",
    ]) {
      expect(hasClass(host, cls)).toBe(true);
    }
    // The #480 regression pin: never re-anchored to the bottom over the
    // composer.
    expect(hasClass(host, "bottom-4")).toBe(false);
  });

  it("the container is click-through where no card is (empty band + inter-card gap); cards opt back in", () => {
    setUrl("?upgraded=team");
    renderBothNotices();
    const host = stackHost();
    expect(hasClass(host, "pointer-events-none")).toBe(true);
    for (const card of Array.from(host.children)) {
      expect(hasClass(card, "pointer-events-auto")).toBe(true);
    }
  });

  it("dismissing the notices one after the other empties the stack without breaking the survivor", () => {
    setUrl("?upgraded=team");
    renderBothNotices();
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(screen.queryByText(NOTICE_TEXT)).toBeNull();
    expect(screen.getByText(TEAM_LINE)).toBeTruthy();
    expect(screen.getByText(FALLBACK_LINE)).toBeTruthy();
    expect(stackHost().children).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(window.location.search).toBe("");
    expect(stackHost().children).toHaveLength(0);
  });

  it("the stack works whichever subtree mounts first — render order of the two notices doesn't matter", () => {
    setUrl("?upgraded=pro");
    render(
      <>
        <CookieNotice />
        <UpgradedBanner />
      </>,
    );
    expect(stackHost().children).toHaveLength(2);
    expect(screen.getByText(NOTICE_TEXT)).toBeTruthy();
    expect(screen.getByText("You're on Pro.")).toBeTruthy();
  });

  it("mount/unmount cycles reuse the same host — the container never duplicates", () => {
    setUrl("?upgraded=team");
    renderBothNotices();
    cleanup();
    renderBothNotices();
    expect(document.querySelectorAll("#notice-stack")).toHaveLength(1);
    expect(stackHost().children).toHaveLength(2);
  });
});
