// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import type { Message, UserMessage } from "@ag-ui/core";
import type { ComponentType, PropsWithChildren } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationChatView } from "./conversation-chat-view";

vi.mock("@copilotkit/react-core/v2", () => ({
  CopilotChatUserMessage: ({ messageRenderer: Bubble, copyButton: Copy, toolbar: Toolbar }: {
    messageRenderer?: ComponentType;
    copyButton?: ComponentType;
    toolbar?: ComponentType<PropsWithChildren>;
  }) => {
    const actions = Copy ? <Copy /> : <button type="button">Copy user message</button>;
    return (
      <div>
        {Bubble ? <Bubble /> : <p data-testid="user-text-bubble" />}
        {Toolbar ? <Toolbar>{actions}</Toolbar> : <div data-testid="user-toolbar">{actions}</div>}
      </div>
    );
  },
  CopilotChat: {
    View: ({ connectingIndicator: Indicator, isConnecting, isRunning, messageView, messages }: {
      connectingIndicator: ComponentType;
      isConnecting?: boolean;
      isRunning?: boolean;
      messageView?: {
        cursor?: ComponentType;
        userMessage?: ComponentType<{ message: UserMessage }>;
        assistantMessage?: { toolbarVisible?: boolean };
        reasoningMessage?: {
          header: ComponentType<{ hasContent: boolean; isStreaming: boolean; isOpen: boolean }>;
          isRunning?: boolean;
        };
      };
      messages?: Message[];
    }) => {
      const Cursor = messageView?.cursor ?? (() => <span data-testid="live-cursor" />);
      const ReasoningHeader = messageView?.reasoningMessage?.header;
      const UserMessageView = messageView?.userMessage;
      const user = messages?.find((message) => message.role === "user");
      const reasoning = messages?.find((message) => message.role === "reasoning");
      const reasoningStreaming = messageView?.reasoningMessage?.isRunning ?? Boolean(isRunning);
      return (
        <>
          {isConnecting && <Indicator />}
          {isRunning && <Cursor />}
          {messageView?.assistantMessage?.toolbarVisible !== false && <button type="button">Copy</button>}
          {messages?.map((message) => message.role === "assistant" && message.content && (
            <p key={message.id}>{message.content}</p>
          ))}
          {UserMessageView && user && <UserMessageView message={user} />}
          {ReasoningHeader && reasoning && (
            <ReasoningHeader hasContent={Boolean(reasoning.content)} isOpen={reasoningStreaming} isStreaming={reasoningStreaming} />
          )}
          <textarea aria-label="Message" />
        </>
      );
    },
  },
}));

beforeEach(() => vi.useFakeTimers());

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("ConversationChatView", () => {
  it("keeps the composer in place and shows the status after 200 ms", () => {
    const view = render(<ConversationChatView isConnecting isRunning />);
    const composer = screen.getByRole("textbox", { name: "Message" });
    act(() => vi.advanceTimersByTime(199));
    expect(screen.queryByText("Opening conversation…")).toBeNull();
    expect(screen.queryByTestId("live-cursor")).toBeNull();

    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByRole("status").textContent).toBe("Opening conversation…");
    expect(screen.getByRole("textbox", { name: "Message" })).toBe(composer);

    view.rerender(<ConversationChatView />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Message" })).toBe(composer);
  });

  it("cancels the delay after a fast restore and keeps the cursor for live replies", () => {
    const view = render(<ConversationChatView isConnecting />);
    act(() => vi.advanceTimersByTime(80));
    view.rerender(<ConversationChatView isRunning />);
    act(() => vi.advanceTimersByTime(200));
    expect(screen.queryByText("Opening conversation…")).toBeNull();
    expect(screen.getByTestId("live-cursor")).toBeTruthy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps assistant actions hidden until history replay finishes", () => {
    const view = render(<ConversationChatView isConnecting />);
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();

    view.rerender(<ConversationChatView />);
    expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
  });

  it("points legacy replies to the result card instead of displaying the original expiry", () => {
    const expires = "2027-01-01T17:22:23.803538+00:00";
    const unrelated = "2027-01-01T17:24:00.000000+00:00";
    const messages: Message[] = [
      { id: "request", role: "user", content: "Show 500 orders." },
      { id: "call", role: "assistant", toolCalls: [
        { id: "save", type: "function", function: { name: "save_data_source_result", arguments: "{}" } },
      ] },
      { id: "result", role: "tool", toolCallId: "save", content: JSON.stringify({
        result_id: "14836a1d-b2c7-4175-add2-36d8671cbf17", thread_id: "chat", source: "Orders",
        columns: ["c0_order_number", "c1_amount"], row_count: 500, truncated: false, expires_at: expires,
      }) },
      { id: "reply", role: "assistant", content: `500 orders. Expires: \`${expires.replaceAll("-", "‑")}\`.` },
      { id: "next-request", role: "user", content: "What is the log timestamp?" },
      { id: "next-reply", role: "assistant", content: `Log times: ${expires} and ${unrelated}.` },
    ];
    const view = render(<ConversationChatView messages={messages} isConnecting />);
    expect(screen.getByText("500 orders. Expires: see the result card.")).toBeTruthy();
    expect(screen.getByText(`Log times: ${expires} and ${unrelated}.`)).toBeTruthy();
    view.rerender(<ConversationChatView messages={messages} />);
    expect(screen.getByText("500 orders. Expires: see the result card.")).toBeTruthy();
  });

  it("omits the text bubble and copy action for a file-only message during replay and live chat", () => {
    const file = { type: "document", source: { type: "url", value: "/api/chat-attachments/file" } } as const;
    const message: UserMessage = { id: "file-only", role: "user", content: [file] };
    const view = render(<ConversationChatView messages={[message]} isConnecting />);
    expect(screen.queryByTestId("user-text-bubble")).toBeNull();
    expect(screen.queryByTestId("user-toolbar")).toBeNull();

    view.rerender(<ConversationChatView messages={[message]} />);
    expect(screen.queryByTestId("user-text-bubble")).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy user message" })).toBeNull();

    view.rerender(<ConversationChatView messages={[
      { ...message, content: [file, { type: "text", text: "Review this document" }] },
    ]} />);
    expect(screen.getByTestId("user-text-bubble")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy user message" })).toBeTruthy();
  });

  it("shows reasoning as settled during replay and as thinking during a live run", () => {
    const messages = [{ id: "reasoning-1", role: "reasoning" as const, content: "Release readiness summary" }];
    const view = render(<ConversationChatView isConnecting isRunning messages={messages} />);
    expect(screen.getByRole("button", { name: "Reasoning" }).getAttribute("aria-expanded")).toBe("false");

    view.rerender(<ConversationChatView isRunning messages={messages} />);
    expect(screen.getByRole("button", { name: "Thinking…" }).getAttribute("aria-expanded")).toBe("true");
  });
});
