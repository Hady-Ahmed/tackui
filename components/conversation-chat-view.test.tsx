// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationChatView } from "./conversation-chat-view";

vi.mock("@copilotkit/react-core/v2", () => ({
  CopilotChat: {
    View: ({ connectingIndicator: Indicator, isConnecting, isRunning, messageView }: {
      connectingIndicator: ComponentType;
      isConnecting?: boolean;
      isRunning?: boolean;
      messageView?: { cursor?: ComponentType; assistantMessage?: { toolbarVisible?: boolean } };
    }) => {
      const Cursor = messageView?.cursor ?? (() => <span data-testid="live-cursor" />);
      return (
        <>
          {isConnecting && <Indicator />}
          {isRunning && <Cursor />}
          {messageView?.assistantMessage?.toolbarVisible !== false && <button type="button">Copy</button>}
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
});
