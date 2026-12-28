// @vitest-environment jsdom
import { useState, type ComponentProps } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationChatView } from "./conversation-chat-view";
import { DirectChatSetup, DirectChatView } from "./direct-chat";

const { addContext, removeContext } = vi.hoisted(() => ({
  addContext: vi.fn(() => "model-context"),
  removeContext: vi.fn(),
}));
vi.mock("@copilotkit/react-core/v2", () => {
  const copilotkit = { addContext, removeContext, getAgent: () => null };
  return {
    CopilotChatInput: {},
    useAgent: () => ({ agent: { state: {} } }),
    UseAgentUpdate: { OnStateChanged: "OnStateChanged" },
    useCopilotChatConfiguration: () => null,
    useCopilotKit: () => ({ copilotkit }),
  };
});

vi.mock("./conversation-chat-view", () => ({
  ConversationChatView: ({ inputValue, onInputChange, onSubmitMessage }: ComponentProps<typeof ConversationChatView>) => (
    <form onSubmit={(event) => {
      event.preventDefault();
      onSubmitMessage?.(inputValue?.trim() ?? "");
      onInputChange?.("");
    }}>
      <textarea aria-label="Message" value={inputValue} onChange={(event) => onInputChange?.(event.target.value)} />
      <button type="submit">Send</button>
    </form>
  ),
}));

const models = [
  { id: "gpt-test", provider: "openai-chat", requiresKey: true, depKey: "openai_api_key" },
  { id: "claude-test", provider: "anthropic", requiresKey: true, depKey: "anthropic_api_key" },
];
const catalog = {
  openai: { kind: "model", label: "OpenAI", fields: [{ key: "api_key", label: "API key" }] },
  anthropic: { kind: "model", label: "Anthropic", fields: [{ key: "api_key", label: "API key" }] },
};
function mockFetch(credentials: { provider: string; fields: string[] }[] = []) {
  const request = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/models") return Response.json({ models });
    if (init?.method === "PUT") return Response.json({ provider: "anthropic", fields: ["api_key"] });
    return Response.json({ credentials, catalog });
  });
  vi.stubGlobal("fetch", request);
  return request;
}

function Composer({ submit }: { submit: (message: string) => void }) {
  const [value, setValue] = useState("");
  return (
    <DirectChatSetup keyRequired={false} clearKeyError={() => {}}>
      <DirectChatView inputValue={value} onInputChange={setValue} onSubmitMessage={submit} />
    </DirectChatSetup>
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("direct chat model and API key setup", () => {
  it("preserves the draft through cancel and save and selects a model for the connected provider", async () => {
    const request = mockFetch();
    const submit = vi.fn();
    render(<Composer submit={submit} />);
    await screen.findByRole("button", { name: "Add an API key to use models" });
    const message = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
    fireEvent.change(message, { target: { value: "  Keep this draft  " } });
    const send = screen.getByRole("button", { name: "Send" });

    fireEvent.click(send);
    let dialog = await screen.findByRole("dialog", { name: "Add an API key" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(message.value).toBe("  Keep this draft  "));
    expect(submit).not.toHaveBeenCalled();

    fireEvent.click(send);
    dialog = await screen.findByRole("dialog", { name: "Add an API key" });
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Provider" }), { target: { value: "anthropic" } });
    fireEvent.change(within(dialog).getByLabelText("API key"), { target: { value: "test-byok" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save API key" }));

    const picker = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Chat model" });
    expect(JSON.parse(picker.value)).toEqual({ id: "claude-test", provider: "anthropic" });
    expect(message.value).toBe("  Keep this draft  ");
    expect(submit).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledWith("/api/credentials", expect.objectContaining({
      method: "PUT", body: JSON.stringify({ provider: "anthropic", fields: { api_key: "test-byok" } }),
    }));
    fireEvent.click(send);
    expect(submit).toHaveBeenCalledWith("Keep this draft");
  });

  it("selects a model with a saved key and sends directly", async () => {
    mockFetch([{ provider: "anthropic", fields: ["api_key"] }]);
    const submit = vi.fn();
    render(<Composer submit={submit} />);
    await screen.findByRole("combobox", { name: "Chat model" });
    expect(addContext).toHaveBeenLastCalledWith({
      agentIds: ["direct-chat"],
      description: "tackui_direct_chat_model",
      value: JSON.stringify({ id: "claude-test", provider: "anthropic" }),
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(submit).toHaveBeenCalledWith("Hello");
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
