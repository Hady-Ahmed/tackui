// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LandingMotion } from "./landing-motion";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("starts the conversation when the prompt enters view and queues the chart after the answer", () => {
  const observe = vi.fn();
  const unobserve = vi.fn();
  const disconnect = vi.fn();
  type Entry = Pick<IntersectionObserverEntry, "target" | "isIntersecting" | "intersectionRatio">;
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

it("leaves the story in its final state when reduced motion is preferred", () => {
  const observer = vi.fn();
  vi.stubGlobal("IntersectionObserver", observer);
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true })));

  render(<LandingMotion><figure data-landing-motion="conversation" aria-label="Sample preview">Preview result</figure></LandingMotion>);
  expect(screen.getByText("Preview result").hasAttribute("data-landing-visible")).toBe(false);
  expect(observer).not.toHaveBeenCalled();
});
