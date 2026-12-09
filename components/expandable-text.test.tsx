// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ExpandableText } from "./expandable-text";

/**
 * The clamp + Show more/less contract (#625). jsdom has no layout, so
 * metrics are stubbed on HTMLElement.prototype: `scrollHeight` is the
 * full text height, `clientHeight` the clamped box. The toggle appears
 * only when the former exceeds the latter, which is what keeps a short
 * document description from growing a dead control.
 */

const originalScrollHeight = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "scrollHeight",
);
const originalClientHeight = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "clientHeight",
);

function setMetrics(fullHeight: number, visibleHeight: number) {
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get: () => fullHeight,
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => visibleHeight,
  });
}

afterEach(() => {
  cleanup();
  for (const [key, original] of [
    ["scrollHeight", originalScrollHeight],
    ["clientHeight", originalClientHeight],
  ] as const) {
    if (original) {
      Object.defineProperty(HTMLElement.prototype, key, original);
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, key);
    }
  }
});

describe("ExpandableText", () => {
  it("renders no toggle when the text fits the clamp", () => {
    setMetrics(40, 40);
    render(<ExpandableText text="A short description." lines={2} />);

    expect(screen.getByText("A short description.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Show less" })).toBeNull();
  });

  it("clamps overflowing text and toggles Show more / Show less", () => {
    setMetrics(160, 40);
    const text = "A long document description that cannot fit two lines. "
      .repeat(4)
      .trim();
    render(<ExpandableText text={text} lines={2} />);

    const para = screen.getByText(text);
    expect(para.style.display).toBe("-webkit-box");

    const more = screen.getByRole("button", { name: "Show more" });
    expect(more.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(more);

    // Expanded: the clamp is gone, the full text is the same node, and
    // the control flips to the collapsing action.
    expect(para.style.display).toBe("");
    const less = screen.getByRole("button", { name: "Show less" });
    expect(less.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(less);
    expect(para.style.display).toBe("-webkit-box");
    expect(
      screen.getByRole("button", { name: "Show more" }).getAttribute("aria-expanded"),
    ).toBe("false");
  });
});
