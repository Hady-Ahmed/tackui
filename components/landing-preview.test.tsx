// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LandingPreview } from "./landing-preview";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("starts motion once the preview's focal content enters view", () => {
  const observe = vi.fn();
  const disconnect = vi.fn();
  type Entry = Pick<IntersectionObserverEntry, "isIntersecting" | "intersectionRatio">;
  let notify: (entries: Entry[]) => void = () => {};
  function MockObserver(callback: (entries: Entry[]) => void) {
    notify = callback;
    return { observe, disconnect };
  }
  vi.stubGlobal("IntersectionObserver", MockObserver);

  render(
    <LandingPreview aria-label="Sample preview">
      <p data-preview-motion-anchor>Preview result</p>
    </LandingPreview>,
  );
  const preview = screen.getByRole("figure", { name: "Sample preview" });
  const anchor = screen.getByText("Preview result");
  expect(observe).toHaveBeenCalledWith(anchor);

  notify([{ isIntersecting: true, intersectionRatio: 0.05 }]);
  expect(preview.hasAttribute("data-preview-motion")).toBe(false);
  expect(disconnect).not.toHaveBeenCalled();

  notify([{ isIntersecting: true, intersectionRatio: 0.5 }]);
  expect(preview.getAttribute("data-preview-motion")).toBe("played");
  expect(disconnect).toHaveBeenCalledOnce();
});

it("keeps the preview usable without an intersection observer", () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  render(<LandingPreview aria-label="Sample preview"><a href="/demo">Try the demo</a></LandingPreview>);
  expect(screen.getByRole("link", { name: "Try the demo" }).getAttribute("href")).toBe("/demo");
  expect(screen.getByRole("figure", { name: "Sample preview" }).hasAttribute("data-preview-motion")).toBe(false);
});
