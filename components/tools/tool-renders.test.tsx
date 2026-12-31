// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolRenders } from "./tool-renders";

type ToolOutput = { name: string; status: string; parameters: unknown; result: string };

const { registerTool } = vi.hoisted(() => ({
  registerTool: vi.fn<(config: { name: string; render: (props: ToolOutput) => ReactElement }) => void>(),
}));

vi.mock("@copilotkit/react-core/v2", () => ({ useRenderTool: registerTool }));

function renderResult(result: unknown, name = "search_issue_tracker") {
  render(<ToolRenders agentId="agent-1" />);
  const { render: renderTool } = registerTool.mock.calls.find(([config]) => config.name === name)?.[0]
    ?? registerTool.mock.calls[0][0];
  render(renderTool({
    name, status: "complete", parameters: { milestone: "Spring release" },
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

  it("shows the query chart and its table inline and keeps the table stable when chart controls change", () => {
    renderResult({
      source: "Reporting",
      columns: ["c0_well", "c1_oil", "c2_gas"],
      rows: [
        { c0_well: "Well 1", c1_oil: "10.25", c2_gas: 50 },
        { c0_well: "Well 2", c1_oil: "20.50", c2_gas: null },
        { c0_well: "Well 3", c1_oil: "10.50", c2_gas: 28 },
        { c0_well: "Well 4", c1_oil: "12.50", c2_gas: 29 },
      ],
      truncated: true,
      chart: { kind: "line", title: "Production by well", x: "c0_well", series: ["c1_oil", "c2_gas"] },
    }, "query_data_source");

    expect(screen.getByRole("figure", { name: "Production by well" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "Line chart" })).toBeTruthy();
    expect(screen.getByText(/Result truncated/)).toBeTruthy();
    expect(screen.getByRole("cell", { name: "20.50" })).toBeTruthy();
    expect(screen.getByRole("cell", { name: "NULL" })).toBeTruthy();
    const gas = screen.getByRole("button", { name: "gas" });
    fireEvent.click(gas);
    expect(gas.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(screen.getByRole("button", { name: "Reset view" }).hasAttribute("disabled")).toBe(false);
    expect(screen.getAllByRole("row")).toHaveLength(5);
    fireEvent.click(screen.getByRole("button", { name: "Reset view" }));
    expect(screen.getByRole("status").textContent).toContain("Rows 1–4 of 4");
  });

  it("explains a quick query row limit and copies its SQL from Query details without a chart", async () => {
    const sql = "SELECT well FROM reporting.wells ORDER BY well LIMIT 2;";
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    renderResult({
      source: "Reporting", columns: ["well"], rows: [{ well: "A" }, { well: "B" }],
      truncated: true, truncation: { reason: "row_limit", limit: 2 },
      query_details: { sql, row_limit: 2 },
    }, "query_data_source");

    expect(screen.getByText("Reporting · 2 rows kept")).toBeTruthy();
    expect(screen.getByText("More rows matched than the 2-row limit.")).toBeTruthy();
    expect(screen.getByRole("table")).toBeTruthy();
    fireEvent.click(screen.getByText("Query details"));
    expect(screen.getByRole("region", { name: "SQL statement" }).textContent).toBe(sql);
    fireEvent.click(screen.getByRole("button", { name: "Copy SQL" }));
    expect(await screen.findByText("SQL copied.")).toBeTruthy();
    expect(writeText).toHaveBeenCalledWith(sql);
  });

  it("zooms to a dragged range, switches to panning, and can select another range", () => {
    renderResult({
      source: "Reporting",
      columns: ["c0_well", "c1_oil"],
      rows: Array.from({ length: 12 }, (_, row) => ({ c0_well: `Well ${row + 1}`, c1_oil: row * 2 })),
      truncated: false,
      chart: { kind: "bar", title: "Production by well", x: "c0_well", series: ["c1_oil"] },
    }, "query_data_source");

    const plot = screen.getByRole("img", { name: "Bar chart" });
    vi.spyOn(plot, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ width: 474, height: 260 }));
    Object.defineProperty(plot, "setPointerCapture", { value: vi.fn() });
    const range = screen.getByRole("button", { name: "Select zoom range" });
    const pan = screen.getByRole("button", { name: "Pan" });
    expect(range.getAttribute("aria-pressed")).toBe("true");
    expect(pan.hasAttribute("disabled")).toBe(true);
    const drag = (from: number, to: number, startY = 100, endY = startY) => {
      fireEvent.pointerDown(plot, { button: 0, pointerId: 1, clientX: from, clientY: startY });
      fireEvent.pointerMove(plot, { pointerId: 1, clientX: to, clientY: endY });
      fireEvent.pointerUp(plot, { pointerId: 1, clientX: to, clientY: endY });
    };
    drag(160, 260);
    expect(screen.getByRole("status").textContent).toContain("Rows 4–6 of 12");
    expect(pan.getAttribute("aria-pressed")).toBe("true");
    drag(360, 160);
    expect(screen.getByRole("status").textContent).toContain("Rows 5–8 of 12");
    fireEvent.click(range);
    drag(260, 160);
    expect(screen.getByRole("status").textContent).toContain("Row 6 of 12");
    expect(pan.getAttribute("aria-pressed")).toBe("true");

    const reset = screen.getByRole("button", { name: "Reset view" });
    fireEvent.click(reset);
    drag(260, 160, 163, 65);
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Rows 4–6 of 12 · Y-axis");
    const zoomed = status.textContent;
    fireEvent.keyDown(plot, { key: "ArrowUp" });
    expect(status.textContent).toContain("Rows 4–6 of 12 · Y-axis");
    expect(status.textContent).not.toBe(zoomed);
    fireEvent.click(reset);
    drag(160, 160, 65, 163);
    expect(status.textContent).toContain("Rows 1–12 of 12 · Y-axis");
    expect(pan.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(reset);
    expect(status.textContent).toBe("Rows 1–12 of 12");
    expect(screen.getAllByRole("row")).toHaveLength(13);
  });

  it("keeps the downloadable table when the backend reports an unsuitable chart", () => {
    renderResult({
      source: "Reporting",
      columns: ["c0_well"],
      rows: [{ c0_well: "Well 1" }],
      truncated: false,
      chart_error: "Choose distinct chart columns from the query's select list.",
    }, "query_data_source");

    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.getByText(/Choose distinct chart columns/)).toBeTruthy();
    expect(screen.getByRole("table")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Download CSV" })).toBeTruthy();
  });
});
