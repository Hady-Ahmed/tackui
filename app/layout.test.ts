import { describe, expect, it, vi } from "vitest";

/**
 * The keyboard fix (#618) is a viewport-declaration contract, not a
 * component behaviour: Chromium only resizes the layout viewport when the
 * page declares `interactive-widget=resizes-content`. Pin the export so a
 * later metadata change cannot silently drop it.
 */

vi.mock("next/font/google", () => ({
  Amiri: () => ({ variable: "--font-arabic" }),
  Geist: () => ({ variable: "--font-geist-sans" }),
  Geist_Mono: () => ({ variable: "--font-geist-mono" }),
}));

vi.mock("@/components/cookie-notice", () => ({
  CookieNotice: () => null,
}));

import { viewport } from "./layout";

describe("root layout — viewport", () => {
  it("resizes the layout viewport when the on-screen keyboard opens", () => {
    expect(viewport.interactiveWidget).toBe("resizes-content");
  });
});
