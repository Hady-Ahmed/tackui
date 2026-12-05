// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CheckoutCancelledBanner } from "./checkout-cancelled-banner";

/**
 * Component tests for the post-checkout cancel banner (#519). Stripe's
 * `cancel_url` lands on `/app?upgrade_cancelled=1`; the banner reads the
 * param on mount (window.location.search, the same mount-only pattern
 * as the cookie notice / upgraded banner — no useSearchParams/Suspense)
 * and is dismissed by stripping the param via history.replaceState.
 * Each test sets the jsdom URL directly with replaceState (same-origin
 * navigation jsdom fully supports) and resets it afterward — the URL,
 * like localStorage, persists across tests in a file.
 *
 * No billing-mode gate to test: the banner reads only the URL param and
 * imports nothing from lib/billing, so these tests render it with no
 * billing configuration at all — the param alone drives rendering,
 * which is the pinned contract.
 */

const CHARGED_LINE = "Checkout cancelled — you haven't been charged.";
const UPGRADE_LINE = "You can upgrade anytime.";

function setUrl(search: string) {
  window.history.replaceState({}, "", `/app${search}`);
}

describe("CheckoutCancelledBanner", () => {
  beforeEach(() => {
    setUrl("");
  });

  afterEach(() => {
    cleanup();
    setUrl("");
  });

  it("upgrade_cancelled=1: renders the pinned copy verbatim", () => {
    setUrl("?upgrade_cancelled=1");
    render(<CheckoutCancelledBanner />);
    expect(screen.getByText(CHARGED_LINE)).toBeTruthy();
    expect(screen.getByText(UPGRADE_LINE)).toBeTruthy();
  });

  it("no param: renders nothing", () => {
    setUrl("");
    render(<CheckoutCancelledBanner />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("an empty value renders nothing", () => {
    setUrl("?upgrade_cancelled=");
    render(<CheckoutCancelledBanner />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("the banner is announced as a live status region (role=status)", () => {
    setUrl("?upgrade_cancelled=1");
    render(<CheckoutCancelledBanner />);
    expect(screen.getByRole("status")).toBeTruthy();
  });

  it("mounting does not strip the param — a refresh before dismissal re-shows the banner", () => {
    setUrl("?upgrade_cancelled=1");
    render(<CheckoutCancelledBanner />);
    expect(screen.getByText(CHARGED_LINE)).toBeTruthy();
    expect(window.location.search).toBe("?upgrade_cancelled=1");
  });

  it("dismissing removes the banner AND strips the param, so the dismissal survives a refresh", () => {
    setUrl("?upgrade_cancelled=1");
    render(<CheckoutCancelledBanner />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(window.location.search).toBe("");
    // The refreshed page (param gone) stays quiet.
    cleanup();
    render(<CheckoutCancelledBanner />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("the card renders through the shared notice stack (#512), keeping its status role and neutral card styling", () => {
    setUrl("?upgrade_cancelled=1");
    render(<CheckoutCancelledBanner />);
    const card = screen.getByRole("status");
    expect(card.parentElement?.id).toBe("notice-stack");
    expect(card.classList.contains("pointer-events-auto")).toBe(true);
    expect(card.classList.contains("rounded-lg")).toBe(true);
    expect(card.classList.contains("p-3")).toBe(true);
    expect(card.classList.contains("shadow-lg")).toBe(true);
    // The fixed positioning the card used to carry itself is the stack's
    // job now — the card must not double-anchor.
    expect(card.classList.contains("fixed")).toBe(false);
  });
});
