// @vitest-environment jsdom
import { useState, type ComponentProps } from "react";
import type { CopilotChatInput } from "@copilotkit/react-core/v2";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationChatView } from "./conversation-chat-view";
import { ChatSetupDraftContext, saveSetupDraft } from "./chat-setup-draft";
import { DirectChatSetup, DirectChatView } from "./direct-chat";

const { addContext, removeContext } = vi.hoisted(() => ({
  addContext: vi.fn(() => "model-context"),
  removeContext: vi.fn(),
}));
vi.mock("@copilotkit/react-core/v2", () => {
  const copilotkit = { addContext, removeContext, getAgent: () => null };
  return {
    CopilotChatInput: Object.assign(
      ({ value, onChange, onSubmitMessage, sendButton: Send }: ComponentProps<typeof CopilotChatInput>) => (
        <form aria-label="Message composer">
          <textarea aria-label="Message" value={value} onChange={(event) => onChange?.(event.target.value)} />
          {typeof Send === "function" && <Send onClick={() => {
            onSubmitMessage?.(value?.trim() ?? "");
            onChange?.("");
          }} />}
        </form>
      ),
      { SendButton: (props: ComponentProps<"button">) => <button {...props} type="button">Send</button> },
    ),
    useRenderTool: vi.fn(),
    useAgent: () => ({ agent: { state: {} } }),
    UseAgentUpdate: { OnStateChanged: "OnStateChanged" },
    useCopilotChatConfiguration: () => null,
    useCopilotKit: () => ({ copilotkit }),
  };
});

vi.mock("./conversation-chat-view", () => ({
  ConversationChatView: ({ input: Input, inputValue, onInputChange, onSubmitMessage }: ComponentProps<typeof ConversationChatView>) => (
    typeof Input === "function" ? <Input value={inputValue} onChange={onInputChange} onSubmitMessage={onSubmitMessage} /> : null
  ),
}));

const models = [
  { id: "gpt-test", provider: "openai-chat", requiresKey: true, depKey: "openai_api_key" },
  { id: "claude-test", provider: "anthropic", requiresKey: true, depKey: "anthropic_api_key" },
];
const catalog = {
  openai: { kind: "llm", label: "OpenAI", fields: [{ key: "api_key", label: "API key" }] },
  anthropic: { kind: "llm", label: "Anthropic", fields: [{ key: "api_key", label: "API key" }] },
};
function mockFetch(credentials: { provider: string; fields: string[] }[] = [], catalogModels = models, directChatFreeAvailable = false) {
  const request = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/models") return Response.json({ models: catalogModels, directChatFreeAvailable });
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
  sessionStorage.clear();
  localStorage.clear();
});

describe("direct chat model and API key setup", () => {
  it("preserves the draft through cancel and save and selects a model for the connected provider", async () => {
    const request = mockFetch();
    const submit = vi.fn();
    render(<Composer submit={submit} />);
    const composer = within(screen.getByRole("form", { name: "Message composer" }));
    await composer.findByRole("button", { name: "Add an API key to use models" });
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

    await composer.findByRole("button", { name: "Chat model, claude-test, Anthropic" });
    expect(message.value).toBe("  Keep this draft  ");
    expect(submit).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledWith("/api/credentials", expect.objectContaining({
      method: "PUT", body: JSON.stringify({ provider: "anthropic", fields: { api_key: "test-byok" } }),
    }));
    fireEvent.click(send);
    expect(submit).toHaveBeenCalledWith("Keep this draft");
  });

  it("restores the unsent message and model after a workspace switch", async () => {
    mockFetch([
      { provider: "openai", fields: ["api_key"] },
      { provider: "anthropic", fields: ["api_key"] },
    ]);
    const model = JSON.stringify({ id: "claude-test", provider: "anthropic" });
    await saveSetupDraft("direct-switch", "owner", { text: "Keep this draft", files: [], directModel: model });
    render(
      <ChatSetupDraftContext.Provider value={{
        key: "direct-switch", userId: "owner", failed: null, onSubmit: () => {},
        registerComposer: () => () => {}, getComposerDraft: () => undefined,
      }}>
        <Composer submit={vi.fn()} />
      </ChatSetupDraftContext.Provider>,
    );

    await screen.findByRole("button", { name: "Chat model, claude-test, Anthropic" });
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" }).value).toBe("Keep this draft");
  });

  it("offers API key setup for other providers from the model picker", async () => {
    mockFetch([{ provider: "openai", fields: ["api_key"] }]);
    render(<Composer submit={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "Chat model, gpt-test, OpenAI Chat" }));
    const picker = screen.getByRole("dialog", { name: "Choose a model" });
    fireEvent.click(within(picker).getByRole("button", { name: "Add an API key" }));
    expect(screen.queryByRole("dialog", { name: "Choose a model" })).toBeNull();

    const dialog = await screen.findByRole("dialog", { name: "Add an API key" });
    expect(within(dialog).getByRole<HTMLSelectElement>("combobox", { name: "Provider" }).value).toBe("anthropic");
  });

  it("groups by credential provider, searches by name, and distinguishes models with the same id", async () => {
    mockFetch([{ provider: "openai", fields: ["api_key"] }], [
      ...models,
      { ...models[0], provider: "openai-responses" },
    ]);
    render(<Composer submit={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Chat model, gpt-test, OpenAI Chat" }));

    const picker = within(screen.getByRole("dialog", { name: "Choose a model" }));
    const openai = within(picker.getByRole("region", { name: "OpenAI" }));
    expect(openai.getByRole("button", { name: "gpt-test OpenAI Chat" }).getAttribute("aria-current")).toBe("true");
    expect(openai.getByRole("button", { name: "gpt-test OpenAI Responses" })).toBeTruthy();
    expect(within(picker.getByRole("region", { name: "Anthropic" })).getByRole("button", {
      name: "claude-test API key required",
    })).toBeTruthy();

    const search = picker.getByRole("searchbox", { name: "Search models or providers" });
    fireEvent.change(search, { target: { value: "nothing matches" } });
    expect(picker.getByRole("status").textContent).toBe("No matching models.");
    fireEvent.change(search, { target: { value: "gpt-test responses" } });
    expect(picker.queryByRole("region", { name: "Anthropic" })).toBeNull();
    expect(picker.queryByRole("button", { name: "gpt-test OpenAI Chat" })).toBeNull();
    fireEvent.keyDown(search, { key: "Enter" });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Chat model, gpt-test, OpenAI Responses" })).toBeTruthy();
    expect(addContext).toHaveBeenLastCalledWith(expect.objectContaining({
      value: JSON.stringify({ id: "gpt-test", provider: "openai-responses" }),
    }));
  });

  it("defaults to free chat with no key, keeps the key action visible, and sends directly", async () => {
    mockFetch([], models, true);
    const submit = vi.fn();
    render(<Composer submit={submit} />);
    await screen.findByRole("button", { name: "Chat model, Free via OpenRouter" });
    const message = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
    fireEvent.change(message, { target: { value: "Hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Add API key" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Add an API key" })).getByRole("button", { name: "Cancel" }));
    expect(message.value).toBe("Hello");
    expect(addContext).toHaveBeenLastCalledWith(expect.objectContaining({
      value: JSON.stringify({ id: "openrouter/free", provider: "openrouter-free" }),
    }));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(submit).toHaveBeenCalledWith("Hello");
  });

  it("keeps a connected model as the default and makes the free router searchable", async () => {
    mockFetch([{ provider: "openai", fields: ["api_key"] }], models, true);
    const submit = vi.fn();
    render(<Composer submit={submit} />);
    fireEvent.click(await screen.findByRole("button", { name: "Chat model, gpt-test, OpenAI Chat" }));
    const picker = within(screen.getByRole("dialog", { name: "Choose a model" }));
    expect(picker.getAllByRole("region")[0].getAttribute("aria-labelledby"))
      .toBe(picker.getByRole("heading", { name: "OpenRouter" }).id);
    expect(picker.getByRole("button", { name: "claude-test API key required" })).toBeTruthy();
    fireEvent.change(picker.getByRole("searchbox"), { target: { value: "openrouter free" } });
    fireEvent.click(picker.getByRole("button", {
      name: "Free via OpenRouter",
      description: "OpenRouter picks a free model for each reply. Rate limits apply.",
    }));
    expect(screen.getByRole("button", { name: "Chat model, Free via OpenRouter" })).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Hello again" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(submit).toHaveBeenCalledWith("Hello again");
  });

  it("selects a model with a saved key and sends directly", async () => {
    mockFetch([{ provider: "anthropic", fields: ["api_key"] }]);
    const submit = vi.fn();
    render(<Composer submit={submit} />);
    await screen.findByRole("button", { name: "Chat model, claude-test, Anthropic" });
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

it("registers automatic search by default and restores the off setting in a new chat", async () => {
  mockFetch([], models, true);
  const submit = vi.fn();
  const first = render(<Composer submit={submit} />);
  const toggle = await screen.findByRole("button", { name: "Automatic web search" });
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
  const setting = { description: "tackui_direct_chat_web_search", agentIds: ["direct-chat"] };
  expect(addContext).toHaveBeenCalledWith({ ...setting, value: "true" });
  fireEvent.click(toggle);
  expect(addContext).toHaveBeenLastCalledWith({ ...setting, value: "false" });
  first.unmount();
  render(<Composer submit={submit} />);
  const reopened = screen.getByRole("button", { name: "Automatic web search" });
  expect(reopened.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(reopened);
  expect(addContext).toHaveBeenLastCalledWith({ ...setting, value: "true" });
});
