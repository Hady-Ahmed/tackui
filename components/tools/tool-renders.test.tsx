// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolRenders } from "./tool-renders";

type ToolOutput = { name: string; status: string; parameters: unknown; result: string };

const { registerTool } = vi.hoisted(() => ({
  registerTool: vi.fn<(config: { render: (props: ToolOutput) => ReactElement }) => void>(),
}));

vi.mock("@copilotkit/react-core/v2", () => ({ useRenderTool: registerTool }));

function renderResult(result: unknown) {
  render(<ToolRenders agentId="agent-1" />);
  const [{ render: renderTool }] = registerTool.mock.calls[0];
  render(renderTool({
    name: "search_issue_tracker", status: "complete", parameters: { milestone: "Spring release" },
    result: JSON.stringify(result),
  }));
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    disconnect() {}
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ToolRenders", () => {
  it("shows the full value of a long table cell in the result", () => {
    const note = `${"Large export verified. ".repeat(15)}No attachments missing.`;
    renderResult([{ note }]);

    const tool = screen.getByRole("button", { name: /^Search issue tracker.*Completed$/ });
    expect(tool.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("table")).toBeNull();
    fireEvent.click(tool);

    expect(tool.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("cell").textContent).toBe(note);
    expect(screen.queryByRole("button", { name: "Show full result" })).toBeNull();
  });

  it("allows users to show the full result and collapse the preview again", () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(240);
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.querySelector("table") ? 500 : 240;
    });
    renderResult([{ note: "First issue" }, { note: "Last issue" }]);
    fireEvent.click(screen.getByRole("button", { name: /^Search issue tracker/ }));

    const disclosure = screen.getByRole("button", { name: "Show full result" });
    const resultId = disclosure.getAttribute("aria-controls")!;
    const result = document.getElementById(resultId);
    expect(result?.classList.contains("overflow-clip")).toBe(true);

    fireEvent.click(disclosure);
    expect(screen.getByRole("button", { name: "Show less" }).getAttribute("aria-expanded")).toBe("true");
    expect(result?.classList.contains("overflow-clip")).toBe(false);
    expect(screen.getByRole("cell", { name: "Last issue" })).toBeTruthy();

    fireEvent.click(disclosure);
    expect(screen.getByRole("button", { name: "Show full result" }).getAttribute("aria-expanded")).toBe("false");
    expect(result?.classList.contains("overflow-clip")).toBe(true);
  });
});
