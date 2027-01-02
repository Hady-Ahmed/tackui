"use client";

import { useEffect, useState, type ComponentProps } from "react";
import { CopilotChat, CopilotChatAttachmentRenderer, CopilotChatUserMessage, type CopilotChatReasoningMessage } from "@copilotkit/react-core/v2";
import { attachmentId } from "@/lib/attachments/parts";
import { ChatCitationProvider, CitationMarkdown } from "./chat-citations";
import { ImagePreview } from "./image-preview";
import { ConversationRunPendingContext } from "./tools/saved-query-result";
import { ChatToolCallsView } from "./tools/tool-renders";

const OPENING_DELAY_MS = 200;
const reasoningMessage = { header: ReasoningHeader, toggle: ReasoningDetails };
const assistantMessage = { toolCallsView: ChatToolCallsView, markdownRenderer: CitationMarkdown };
const userMessage = Object.assign(ChatUserMessage, CopilotChatUserMessage);
const chatMessageView = { reasoningMessage, assistantMessage, userMessage };
const replayMessageView = {
  ...chatMessageView,
  reasoningMessage: { ...reasoningMessage, isRunning: false },
  cursor: () => <></>,
  assistantMessage: { ...assistantMessage, toolbarVisible: false },
};

function EmptyMessageSlot() {
  return null;
}

function ChatUserMessage(props: ComponentProps<typeof CopilotChatUserMessage>) {
  const { content } = props.message;
  const hasText = typeof content === "string"
    ? Boolean(content.trim())
    : content?.some((part) => part.type === "text" && part.text.trim());
  const hasOtherActions = props.onEditMessage || props.additionalToolbarItems ||
    (props.onSwitchToBranch && (props.numberOfBranches ?? 0) > 1);
  const messageProps = hasText ? props : {
    ...props,
    messageRenderer: EmptyMessageSlot,
    copyButton: EmptyMessageSlot,
    toolbar: hasOtherActions ? props.toolbar : EmptyMessageSlot,
  };
  const media = Array.isArray(content) ? content.filter((part) =>
    part.type === "image" || part.type === "document" || part.type === "audio" || part.type === "video",
  ) : [];
  if (props.children || !media.some((part) => part.type === "image" && attachmentId(part))) {
    return <CopilotChatUserMessage {...messageProps} />;
  }

  return (
    <CopilotChatUserMessage {...messageProps}>
      {({ messageRenderer, toolbar }) => (
        <CopilotChatUserMessage.Container
          data-message-id={props.message.id}
          data-testid="copilot-user-message"
          className={`copilotKitMessage copilotKitUserMessage cpk:pt-10 ${props.className ?? ""}`}
        >
          <div className="mb-2 flex max-w-full flex-wrap justify-end gap-2">
            {media.map((part, index) => {
              const name = typeof part.metadata?.filename === "string" ? part.metadata.filename : undefined;
              return part.type === "image" && part.source.type === "url" && attachmentId(part)
                ? <ImagePreview key={index} url={part.source.value} name={name ?? "Image attachment"} />
                : <CopilotChatAttachmentRenderer key={index} type={part.type} source={part.source} filename={name} />;
            })}
          </div>
          {messageRenderer}
          {toolbar}
        </CopilotChatUserMessage.Container>
      )}
    </CopilotChatUserMessage>
  );
}

function ReasoningHeader({
  hasContent, isOpen, isStreaming, onClick,
}: ComponentProps<typeof CopilotChatReasoningMessage.Header>) {
  if (!isStreaming && !hasContent) return null;

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={!hasContent}
      aria-expanded={hasContent ? isOpen : undefined}
      className="inline-flex min-h-9 items-center gap-2 rounded-lg bg-violet-50 px-2.5 text-sm font-medium text-violet-800 focus-visible:outline-2 focus-visible:outline-violet-600 enabled:cursor-pointer enabled:hover:bg-violet-100 dark:bg-violet-950/50 dark:text-violet-200 dark:focus-visible:outline-violet-400 dark:enabled:hover:bg-violet-950"
    >
      <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className="size-4 shrink-0">
        <path d="M7 2.5 8.2 6l3.5 1.2L8.2 8.5 7 12 5.8 8.5 2.3 7.2 5.8 6 7 2.5ZM12.5 2v3m-1.5-1.5h3m-2 7v3m-1.5-1.5h3" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      {isStreaming ? "Thinking…" : "Reasoning"}
      {hasContent && (
        <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className={`size-3.5 shrink-0 motion-safe:transition-transform ${isOpen ? "rotate-180" : ""}`}>
          <path d="m4.5 6.5 3.5 3 3.5-3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )}
    </button>
  );
}

function ReasoningDetails({ isOpen, children }: ComponentProps<typeof CopilotChatReasoningMessage.Toggle>) {
  return <div hidden={!isOpen}>{children}</div>;
}

export function OpeningConversation() {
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
    <ConversationRunPendingContext.Provider value={Boolean(props.isRunning || props.isConnecting)}>
      <ChatCitationProvider messages={props.messages}>
        <CopilotChat.View
          {...props}
          connectingIndicator={OpeningConversation}
          messageView={props.isConnecting ? replayMessageView : props.messageView ?? chatMessageView}
        />
      </ChatCitationProvider>
    </ConversationRunPendingContext.Provider>
  );
}
