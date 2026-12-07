"use client";

import { forwardRef, type ComponentProps } from "react";
import { CopilotChatInput } from "@copilotkit/react-core/v2";

type TextAreaProps = ComponentProps<typeof CopilotChatInput.TextArea>;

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
 * instead of being handed to CopilotKit (which sends the message)?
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

/**
 * The composer's textarea, with Enter-to-send disabled on touch devices
 * (#621). CopilotKit's ChatInput hard-codes "Enter without Shift sends"
 * and exposes no setting for it; its `textArea` slot hands us the original
 * `onKeyDown`, so on a coarse pointer we simply don't call it and don't
 * preventDefault — the browser writes the newline. Desktop (fine pointer)
 * keeps Enter-to-send, Shift+Enter remains a newline everywhere, and the
 * send button is untouched. Everything else delegates unchanged.
 */
export const MobileAwareTextArea = forwardRef<HTMLTextAreaElement, TextAreaProps>(
  function MobileAwareTextArea({ onKeyDown, ...props }, ref) {
    return (
      <CopilotChatInput.TextArea
        {...props}
        ref={ref}
        onKeyDown={(event) => {
          if (isMobileNewlineEnter(event, hasCoarsePointer())) {
            return;
          }
          onKeyDown?.(event);
        }}
      />
    );
  },
);
