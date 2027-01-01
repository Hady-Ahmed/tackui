// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LandingMotion } from "./landing-motion";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Entry = Pick<IntersectionObserverEntry, "target" | "isIntersecting" | "intersectionRatio">;

it("starts the conversation when the prompt enters view and queues the chart after the answer", () => {
  const observe = vi.fn();
  const unobserve = vi.fn();
  const disconnect = vi.fn();
  let notify: (entries: Entry[]) => void = () => {};
  function MockObserver(callback: (entries: Entry[]) => void) {
    notify = callback;
    return { observe, unobserve, disconnect };
  }
  vi.stubGlobal("IntersectionObserver", MockObserver);

  render(
    <LandingMotion>
      <figure aria-label="Sample preview" data-landing-motion="conversation">
        <p data-conversation-prompt>Preview question</p>
        <p data-conversation-answer>Preview answer</p>
        <div data-landing-motion="chart">Preview chart</div>
      </figure>
    </LandingMotion>,
  );
  const preview = screen.getByRole("figure", { name: "Sample preview" });
  const anchor = screen.getByText("Preview question");
  const chart = screen.getByText("Preview chart");
  expect(observe).toHaveBeenCalledWith(anchor);
  expect(observe).toHaveBeenCalledWith(chart);

  notify([{ target: anchor, isIntersecting: true, intersectionRatio: 0.05 }]);
  expect(preview.hasAttribute("data-landing-visible")).toBe(false);
  expect(unobserve).not.toHaveBeenCalled();

  notify([{ target: anchor, isIntersecting: true, intersectionRatio: 0.5 }]);
  expect(preview.hasAttribute("data-landing-visible")).toBe(true);
  expect(unobserve).toHaveBeenCalledWith(anchor);
  expect(preview.hasAttribute("data-answer-shown")).toBe(false);
  fireEvent.animationEnd(anchor);
  expect(preview.hasAttribute("data-answer-shown")).toBe(false);
  fireEvent.animationEnd(screen.getByText("Preview answer"));
  expect(preview.hasAttribute("data-answer-shown")).toBe(true);
  notify([{ target: chart, isIntersecting: true, intersectionRatio: 0.5 }]);
  expect(chart.hasAttribute("data-landing-visible")).toBe(true);
});

it("keeps the preview usable without an intersection observer", () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  render(<LandingMotion><figure data-landing-motion="conversation" aria-label="Sample preview"><a href="/demo">Try the demo</a></figure></LandingMotion>);
  expect(screen.getByRole("link", { name: "Try the demo" }).getAttribute("href")).toBe("/demo");
  expect(screen.getByRole("figure", { name: "Sample preview" }).hasAttribute("data-landing-visible")).toBe(false);
});

it("leaves visible entrances still and prepares only the ones below the viewport", () => {
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(800);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return new DOMRect(0, this.hasAttribute("data-below-fold") ? 1000 : 300, 100, 100);
  });
  const observe = vi.fn();
  const unobserve = vi.fn();
  vi.stubGlobal("IntersectionObserver", function () {
    return { observe, unobserve, disconnect: vi.fn() };
  });

  render(
    <LandingMotion>
      <div data-landing-motion data-landing-entrance>Already visible</div>
      <div data-landing-motion data-landing-entrance data-below-fold>
        <a href="/demo">Below the fold</a>
      </div>
    </LandingMotion>,
  );
  const visible = screen.getByText("Already visible");
  const link = screen.getByRole("link", { name: "Below the fold" });
  const below = link.parentElement;
  expect(visible.hasAttribute("data-landing-pending")).toBe(false);
  expect(observe).toHaveBeenCalledExactlyOnceWith(below);
  expect(below?.hasAttribute("data-landing-pending")).toBe(true);

  fireEvent.focusIn(link);
  expect(below?.hasAttribute("data-landing-pending")).toBe(false);
  expect(unobserve).toHaveBeenCalledWith(below);
});

it("staggers paths that enter together and starts a later path immediately", () => {
  let notify: (entries: Entry[]) => void = () => {};
  vi.stubGlobal("IntersectionObserver", function (callback: typeof notify) {
    notify = callback;
    return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
  });

  render(
    <LandingMotion>
      <div data-landing-motion="path">Build</div>
      <div data-landing-motion="path">Install</div>
      <div data-landing-motion="path">Connect</div>
    </LandingMotion>,
  );
  const paths = ["Build", "Install", "Connect"].map(label => screen.getByText(label));
  const entries = paths.map(target => ({ target, isIntersecting: true, intersectionRatio: 0.5 }));
  notify(entries.slice(0, 2));
  notify(entries.slice(2));
  expect(paths.map(path => path.style.getPropertyValue("--path-delay"))).toEqual(["0ms", "90ms", "0ms"]);
});

it("leaves the story in its final state when reduced motion is preferred", () => {
  const observer = vi.fn();
  vi.stubGlobal("IntersectionObserver", observer);
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true })));

  render(<LandingMotion><figure data-landing-motion="conversation" aria-label="Sample preview">Preview result</figure></LandingMotion>);
  expect(screen.getByText("Preview result").hasAttribute("data-landing-visible")).toBe(false);
  expect(observer).not.toHaveBeenCalled();
});
