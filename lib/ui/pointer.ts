/**
 * Pointer/Enter decision helpers shared by the chat composer and the mission
 * composer. Kept free of CopilotKit imports so client components (and their
 * jsdom tests) can use the decision without pulling the chat package's CSS
 * into the test bundle.
 */

/** The subset of a React keydown event the Enter decision needs. */
export type ComposerEnterKeyEvent = {
  key: string;
  shiftKey: boolean;
  keyCode: number;
  nativeEvent: { isComposing?: boolean };
};

/**
 * True when the device's primary pointer is coarse (finger/stylus) — the
 * phones and tablets where Enter on the on-screen keyboard should write a
 * newline. A desktop with a mouse/trackpad reports `fine` even when its
 * window is narrow, so window width is deliberately not part of this.
 */
export function hasCoarsePointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(pointer: coarse)").matches;
}

/**
 * Should this keydown be left to the browser (which inserts a newline)
 * instead of sending the message?
 *
 * Mirrors CopilotKit's own composing guard: Enter during IME composition
 * (or the legacy keyCode 229) must stay with the IME, never with either
 * branch. Shift+Enter is already a newline everywhere, so it delegates.
 */
export function isMobileNewlineEnter(
  event: ComposerEnterKeyEvent,
  coarsePointer: boolean,
): boolean {
  if (!coarsePointer) return false;
  if (event.key !== "Enter" || event.shiftKey) return false;
  if (event.nativeEvent?.isComposing || event.keyCode === 229) return false;
  return true;
}
