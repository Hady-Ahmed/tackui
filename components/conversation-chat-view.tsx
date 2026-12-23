"use client";

import { useEffect, useState, type ComponentProps } from "react";
import { CopilotChat } from "@copilotkit/react-core/v2";

const OPENING_DELAY_MS = 200;
const replayMessageView = {
  cursor: () => <></>,
  assistantMessage: { toolbarVisible: false },
};

function OpeningConversation() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), OPENING_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);

  return (
    <div role="status" className={visible ? "px-4 py-8 text-center text-sm text-zinc-600 dark:text-zinc-400" : "sr-only"}>
      {visible ? "Opening conversation…" : null}
    </div>
  );
}

export function ConversationChatView(props: ComponentProps<typeof CopilotChat.View>) {
  return (
    <CopilotChat.View
      {...props}
      connectingIndicator={OpeningConversation}
      messageView={props.isConnecting ? replayMessageView : props.messageView}
    />
  );
}
