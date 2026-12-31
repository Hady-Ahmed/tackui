import { describe, expect, it } from "vitest";
import { chartSelection, fullChartView, moveChartView, selectChartRange, viewRows } from "./chart-view";

describe("chart viewport", () => {
  it("zooms both axes around the cursor and moves the anchor with a pinch", () => {
    const view = moveChartView(fullChartView(20), 20, 0.5, { x: 0.3, y: 0.8 });
    expect(view).toEqual({ rows: { start: 3, span: 10 }, values: { start: 0.4, span: 0.5 } });
    expect(moveChartView(view, 20, 0.5, { x: 0.5, y: 0.2 }, { x: 0.6, y: 0.25 })).toEqual({
      rows: { start: 5, span: 5 }, values: { start: 0.4375, span: 0.25 },
    });
  });

  it("bounds panning, resets both axes on a wide zoom, and limits the smallest span", () => {
    const view = { rows: { start: 3, span: 10 }, values: { start: 0.25, span: 0.5 } };
    expect(moveChartView(view, 20, 1, { x: 0, y: 1 }, { x: 1, y: 0 })).toEqual({
      rows: { start: 0, span: 10 }, values: { start: 0.5, span: 0.5 },
    });
    expect(moveChartView(view, 20, 0.001, { x: 1, y: 0 }, { x: 0, y: 0 })).toEqual({
      rows: { start: 13, span: 1 }, values: { start: 0.25, span: 0.01 },
    });
    expect(moveChartView(view, 20, 10, { x: 0.5, y: 0.5 })).toEqual(fullChartView(20));
    expect(viewRows({ start: 15.5, span: 4.5 }, 20)).toEqual({ first: 15, last: 19 });
  });

  it("uses both dimensions of a box drawn in either direction", () => {
    const from = { x: 0.25, y: 0.25 };
    const to = { x: 0.5, y: 0.75 };
    const box = chartSelection(from, to, 400, 192)!;
    expect(box).toEqual({ left: 0.25, right: 0.5, top: 0.25, bottom: 0.75 });
    expect(chartSelection(to, from, 400, 192)).toEqual(box);
    expect(selectChartRange(fullChartView(12), 12, box)).toEqual({
      rows: { start: 3, span: 3 }, values: { start: 0.25, span: 0.5 },
    });
  });

  it("clips the selection to the plot and keeps the other axis on single-axis drags", () => {
    const view = { rows: { start: 2.25, span: 6.5 }, values: { start: 0.25, span: 0.5 } };
    const horizontal = chartSelection({ x: -0.2, y: 0.5 }, { x: 0.25, y: 0.5 }, 400, 192)!;
    expect(selectChartRange(view, 12, horizontal)).toEqual({
      rows: { start: 2, span: 2 }, values: view.values,
    });
    const vertical = chartSelection({ x: 0.5, y: 0.5 }, { x: 0.5, y: 1.2 }, 400, 192)!;
    expect(selectChartRange(view, 12, vertical)).toEqual({
      rows: view.rows, values: { start: 0.5, span: 0.25 },
    });
    const entirePlot = chartSelection({ x: -1, y: -1 }, { x: 2, y: 2 }, 400, 192)!;
    expect(selectChartRange(view, 12, entirePlot)).toEqual(view);
    expect(chartSelection({ x: 0.5, y: 0.5 }, { x: 0.51, y: 0.51 }, 400, 192)).toBeUndefined();
  });
});
