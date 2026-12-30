import { describe, expect, it } from "vitest";
import { moveChartView, viewRows } from "./chart-view";

describe("chart viewport", () => {
  it("zooms around the cursor and moves the anchor with a pinch", () => {
    expect(moveChartView({ start: 0, count: 20 }, 20, 0.5, 0.3)).toEqual({ start: 3, count: 10 });
    expect(moveChartView({ start: 3, count: 10 }, 20, 0.5, 0.5, 0.6)).toEqual({ start: 5, count: 5 });
  });

  it("bounds pans and zooms at the edges of the returned rows", () => {
    const view = { start: 3, count: 10 };
    expect(moveChartView(view, 20, 1, 0, 1)).toEqual({ start: 0, count: 10 });
    expect(moveChartView(view, 20, 0.01, 1, 0)).toEqual({ start: 13, count: 1 });
    expect(moveChartView(view, 20, 10, 0.5)).toEqual({ start: 0, count: 20 });
    expect(viewRows({ start: 15.5, count: 4.5 }, 20)).toEqual({ first: 15, last: 19 });
  });
});
