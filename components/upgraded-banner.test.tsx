// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { UpgradedBanner } from "./upgraded-banner";

/**
 * Component tests for the post-checkout success banner (#482). Stripe's
 * `success_url` lands on `/app?upgraded=<plan>`; the banner reads the
 * param on mount (window.location.search, the same mount-only pattern
 * as the cookie notice — no useSearchParams/Suspense) and is dismissed
 * by stripping the param via history.replaceState. Each test sets the
 * jsdom URL directly with replaceState (same-origin navigation jsdom
 * fully supports) and resets it afterward — the URL, like localStorage,
 * persists across tests in a file.
 */

const TEAM_LINE = "You're on Team — invites are open.";
const PRO_LINE = "You're on Pro.";
const GENERIC_LINE = "Your upgrade was successful.";
const FALLBACK_LINE =
  "If your plan hasn't updated yet, give it a few seconds and refresh.";

function setUrl(search: string) {
  window.history.replaceState({}, "", `/app${search}`);
}

describe("UpgradedBanner", () => {
  beforeEach(() => {
    setUrl("");
  });

  afterEach(() => {
    cleanup();
    setUrl("");
  });

  it("upgraded=team: renders the Team success line plus the tier-agnostic fallback", () => {
    setUrl("?upgraded=team");
    render(<UpgradedBanner />);
    expect(screen.getByText(TEAM_LINE)).toBeTruthy();
    expect(screen.getByText(FALLBACK_LINE)).toBeTruthy();
  });

  it("upgraded=pro: renders the Pro success line plus the fallback", () => {
    setUrl("?upgraded=pro");
    render(<UpgradedBanner />);
    expect(screen.getByText(PRO_LINE)).toBeTruthy();
    expect(screen.getByText(FALLBACK_LINE)).toBeTruthy();
    expect(screen.queryByText(TEAM_LINE)).toBeNull();
  });

  it("an unrecognized value renders the tier-agnostic success line plus the fallback", () => {
    setUrl("?upgraded=enterprise");
    render(<UpgradedBanner />);
    expect(screen.getByText(GENERIC_LINE)).toBeTruthy();
    expect(screen.getByText(FALLBACK_LINE)).toBeTruthy();
    // The raw param value is never interpolated into the copy.
    expect(screen.queryByText(/enterprise/)).toBeNull();
  });

  it("an empty value renders nothing", () => {
    setUrl("?upgraded=");
    render(<UpgradedBanner />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("a differently-cased value is not a known tier (case-sensitive match)", () => {
    setUrl("?upgraded=TEAM");
    render(<UpgradedBanner />);
    expect(screen.getByText(GENERIC_LINE)).toBeTruthy();
    expect(screen.queryByText(TEAM_LINE)).toBeNull();
  });

  it("no param: renders nothing", () => {
    setUrl("");
    render(<UpgradedBanner />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("the banner is announced as a live status region (role=status)", () => {
    setUrl("?upgraded=team");
    render(<UpgradedBanner />);
    expect(screen.getByRole("status")).toBeTruthy();
  });

  it("mounting does not strip the param — a refresh before dismissal re-shows the banner", () => {
    setUrl("?upgraded=team");
    render(<UpgradedBanner />);
    expect(screen.getByText(TEAM_LINE)).toBeTruthy();
    expect(window.location.search).toBe("?upgraded=team");
  });

  it("dismissing removes the banner AND strips the param, so the dismissal survives a refresh", () => {
    setUrl("?upgraded=team");
    render(<UpgradedBanner />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(window.location.search).toBe("");
    // The refreshed page (param gone) stays quiet.
    cleanup();
    render(<UpgradedBanner />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("the card renders through the shared notice stack (#512), keeping its status role and green card styling", () => {
    setUrl("?upgraded=team");
    render(<UpgradedBanner />);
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
