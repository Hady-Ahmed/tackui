// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationList } from "./conversation-list";

vi.mock("@copilotkit/react-core/v2", () => ({ useAgent: () => ({ agent: undefined }) }));

const firstPage = Array.from({ length: 25 }, (_, index) => ({
  id: `t${index + 1}`, name: `Conversation ${index + 1}`,
}));
const older = { id: "t26", name: "Conversation 26" };

function renderList(agentId = "writer") {
  return render(<ConversationList key={agentId} agentId={agentId} activeThreadId="" missionThreadIds={new Set()} onSelectThread={vi.fn()} onNewChat={vi.fn()} />);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ConversationList", () => {
  it("loads 25 conversations, appends the older page, and can rename an older conversation without dropping that page", async () => {
    let renamed = false;
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string, options?: RequestInit) => {
      const url = new URL(input, "https://example.test");
      calls.push(url.search);
      if (options?.method === "PATCH") {
        expect(url.pathname).toBe("/api/threads/t26");
        expect(JSON.parse(String(options.body))).toEqual({ title: "Updated older conversation" });
        renamed = true;
        return Response.json({ ok: true });
      }
      if (url.searchParams.has("cursor")) return Response.json({ threads: [older], nextCursor: null });
      if (renamed) return Response.json({ threads: [...firstPage, { ...older, name: "Updated older conversation" }], nextCursor: null });
      return Response.json({ threads: firstPage, nextCursor: "next" });
    }));
    renderList();

    await screen.findByText("Conversation 25");
    expect(screen.getAllByRole("listitem")).toHaveLength(25);
    fireEvent.click(screen.getByRole("button", { name: "Load older conversations" }));
    const appended = await screen.findByRole("button", { name: "Conversation 26" });
    expect(document.activeElement).toBe(appended);
    expect(screen.getAllByRole("listitem")).toHaveLength(26);
    expect(screen.queryByRole("button", { name: "Load older conversations" })).toBeNull();
    expect(calls).toEqual(["?agentId=writer&limit=25", "?agentId=writer&limit=25&cursor=next"]);

    fireEvent.click(screen.getByRole("button", { name: "Actions for Conversation 26" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename conversation Conversation 26" }));
    const input = screen.getByRole("textbox", { name: "Conversation name" });
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "Updated older conversation" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Updated older conversation");
    expect(screen.getAllByRole("listitem")).toHaveLength(26);
    expect(calls.at(-1)).toBe("?agentId=writer&limit=26");
  });

  it("retains visible conversations and retries the same cursor after a page fails", async () => {
    let attempts = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      if (!input.includes("cursor=")) return Response.json({ threads: firstPage, nextCursor: "next" });
      expect(input).toContain("cursor=next");
      if (++attempts === 1) return Response.json({}, { status: 503 });
      return Response.json({ threads: [older], nextCursor: null });
    }));
    renderList();
    fireEvent.click(await screen.findByRole("button", { name: "Load older conversations" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Couldn't load older conversations");
    expect(screen.getAllByRole("listitem")).toHaveLength(25);
    fireEvent.click(screen.getByRole("button", { name: "Load older conversations" }));
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(26));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
