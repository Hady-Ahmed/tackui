import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * CSS-contract pin for the compact mobile composer (#620).
 *
 * CopilotKit's ChatInput deliberately forces its two-row "expanded"
 * layout at <= 767px, which made an empty one-line composer 114px tall.
 * The unlayered shim in globals.css relocates add/textarea/send onto one
 * row (~56px). jsdom has no layout engine and the component test can't
 * see the stylesheet, so assert the shim's structure directly — a future
 * globals.css cleanup that drops it should fail here, not on someone's
 * phone.
 */

const css = readFileSync(new URL("./globals.css", import.meta.url), "utf8");

it("keeps public page navigation clear of the cookie notice", () => {
  expect(css).toMatch(/body:has\(\[data-marketing-page\]\) #notice-stack\s*\{\s*top: auto;\s*bottom: max\(1rem, env\(safe-area-inset-bottom\)\);/);
});

it("smooths landing section links only when motion is allowed", () => {
  expect(css).toMatch(/@media \(prefers-reduced-motion: no-preference\)\s*\{\s*html:has\(#landing-content :is\(#agents, #missions\):target\)\s*\{\s*scroll-behavior: smooth;/);
});

it("places mobile chat notices below the header and behind the sidebar", () => {
  expect(css).toMatch(/@media \(max-width: 767px\)\s*\{\s*body:has\(\[data-chat-shell\]\) #notice-stack\s*\{\s*top: 3\.5rem;\s*z-index: 30;/);
});

/** The shim block, isolated from the surrounding CopilotKit CSS notes. */
function mobileComposerShim(): string {
  const start = css.indexOf("/* Compact mobile composer");
  const end = css.indexOf("/* Markdown tables in chat messages");
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return css.slice(start, end);
}

describe("globals.css — compact mobile composer", () => {
  const shim = mobileComposerShim();

  it("applies only at phone widths", () => {
    expect(shim).toContain("@media (max-width: 767px)");
  });

  it("targets only CopilotKit's forced-expanded input", () => {
    expect(shim).toContain(
      '[data-testid="copilot-chat-input"][data-layout="expanded"]',
    );
  });

  it("collapses the expanded grid to one row and moves the controls inline", () => {
    expect(shim).toContain("grid-template-rows: auto");
    expect(shim).toContain("align-items: center");
    // All three children are pinned to row 1 (add, textarea, actions).
    expect(shim.match(/grid-row: 1;/g)).toHaveLength(3);
    expect(shim).toContain("grid-column: 1 / 2");
    expect(shim).toContain("grid-column: 2 / 3");
    expect(shim).toContain("grid-column: 3 / 4");
  });

  it("trims the single-line height without changing the auto-grow behaviour", () => {
    expect(shim).toContain("min-height: 2.5rem");
    expect(shim).toContain("padding-block: 0.25rem");
    expect(shim).toContain("padding-inline-start: 0");
    // The textarea keeps its own block padding: CopilotKit caches its
    // first height measurement before this shim applies, so trimming the
    // textarea's padding would leave the initial pill 8px too tall.
    expect(shim).not.toContain("padding-block: 0.5rem");
    // No !important / fixed height: the textarea's JS auto-grow must win.
    expect(shim).not.toContain("!important");
    expect(shim).not.toMatch(/[^-]height:\s*\d/);
  });
});
