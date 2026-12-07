// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  hasCoarsePointer,
  isMobileNewlineEnter,
  MobileAwareTextArea,
} from "./mobile-aware-textarea";

/**
 * Enter-to-send on phones (#621). CopilotKit's ChatInput sends on any
 * unshifted Enter and offers no setting; the textarea slot wrapper leaves
 * the key to the browser on a coarse pointer. These tests pin the decision
 * (including the IME guard) and the slot delegation, since jsdom cannot
 * exercise a real soft keyboard.
 */

vi.mock("@copilotkit/react-core/v2", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  const TextArea = React.forwardRef<
    HTMLTextAreaElement,
    React.TextareaHTMLAttributes<HTMLTextAreaElement>
  >(function MockTextArea(props, ref) {
    return React.createElement("textarea", { ...props, ref });
  });
  return { CopilotChatInput: { TextArea } };
});

function stubPointer(coarse: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: coarse && query === "(pointer: coarse)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
}

describe("isMobileNewlineEnter", () => {
  const enter = {
    key: "Enter",
    shiftKey: false,
    keyCode: 13,
    nativeEvent: { isComposing: false },
  };

  it("claims an unshifted Enter only on a coarse pointer", () => {
    expect(isMobileNewlineEnter(enter, true)).toBe(true);
    expect(isMobileNewlineEnter(enter, false)).toBe(false);
  });

  it("delegates Shift+Enter (already a newline) and other keys", () => {
    expect(isMobileNewlineEnter({ ...enter, shiftKey: true }, true)).toBe(false);
    expect(isMobileNewlineEnter({ ...enter, key: "a" }, true)).toBe(false);
  });

  it("never claims an IME Enter", () => {
    expect(
      isMobileNewlineEnter({ ...enter, nativeEvent: { isComposing: true } }, true),
    ).toBe(false);
    expect(isMobileNewlineEnter({ ...enter, keyCode: 229 }, true)).toBe(false);
  });
});

describe("MobileAwareTextArea", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("leaves Enter to the browser on a coarse pointer without calling CopilotKit's handler", () => {
    stubPointer(true);
    const onKeyDown = vi.fn();
    render(<MobileAwareTextArea onKeyDown={onKeyDown} />);

    // fireEvent returns false when the event was defaultPrevented; the
    // newline depends on NOT preventing the browser's default.
    const notPrevented = fireEvent.keyDown(screen.getByRole("textbox"), {
      key: "Enter",
    });

    expect(notPrevented).toBe(true);
    expect(onKeyDown).not.toHaveBeenCalled();
  });

  it("delegates Enter on a fine pointer so desktop still sends", () => {
    stubPointer(false);
    const onKeyDown = vi.fn();
    render(<MobileAwareTextArea onKeyDown={onKeyDown} />);

    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });

    expect(onKeyDown).toHaveBeenCalledTimes(1);
  });

  it("delegates Shift+Enter and composing Enter on a coarse pointer", () => {
    stubPointer(true);
    const onKeyDown = vi.fn();
    render(<MobileAwareTextArea onKeyDown={onKeyDown} />);
    const textarea = screen.getByRole("textbox");

    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: true });

    expect(onKeyDown).toHaveBeenCalledTimes(2);
  });

  it("detects the primary pointer as coarse only when the media query matches", () => {
    stubPointer(true);
    expect(hasCoarsePointer()).toBe(true);
    vi.unstubAllGlobals();
    stubPointer(false);
    expect(hasCoarsePointer()).toBe(false);
  });
});
