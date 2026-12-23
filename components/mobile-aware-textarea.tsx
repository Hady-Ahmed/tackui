"use client";

import { forwardRef, type ComponentProps } from "react";
import { CopilotChatInput } from "@copilotkit/react-core/v2";
import { hasCoarsePointer, isMobileNewlineEnter } from "@/lib/ui/pointer";

export {
  hasCoarsePointer,
  isMobileNewlineEnter,
  type ComposerEnterKeyEvent,
} from "@/lib/ui/pointer";

type TextAreaProps = ComponentProps<typeof CopilotChatInput.TextArea>;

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
  function MobileAwareTextArea({ className, onKeyDown, ...props }, ref) {
    return (
      <CopilotChatInput.TextArea
        {...props}
        ref={ref}
        aria-label={props["aria-label"] ?? "Message"}
        className={className ? `tackui-chat-textarea ${className}` : "tackui-chat-textarea"}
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
