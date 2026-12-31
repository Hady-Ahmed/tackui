import { describe, expect, it } from "vitest";
import { chartValueScale } from "./query-chart-canvas";

describe("chart value scale", () => {
  it("maps the cropped Y-axis to data and places values outside it beyond the plot", () => {
    const scale = chartValueScale("bar", [{ label: "oil", values: [10, 40, 100] }], { start: 0.25, span: 0.5 });
    expect(scale.at(0)).toBe(75);
    expect(scale.at(1)).toBe(25);
    expect(scale.fraction(50)).toBe(0.5);
    expect(scale.fraction(100)).toBeLessThan(0);
    expect(scale.fraction(10)).toBeGreaterThan(1);
  });

  it("keeps narrow tick labels distinct and safely formats extreme finite values", () => {
    const narrow = chartValueScale("line", [{ label: "oil", values: [100.01, 100.02] }], { start: 0.25, span: 0.1 });
    expect(new Set([0, 0.25, 0.5, 0.75, 1].map((fraction) => narrow.format(narrow.at(fraction)))).size).toBe(5);
    const extreme = chartValueScale("line", [{ label: "oil", values: [-Number.MAX_VALUE, Number.MAX_VALUE] }], { start: 0, span: 1 });
    expect(extreme.at(0)).toBe(Number.MAX_VALUE);
    expect(extreme.at(1)).toBe(-Number.MAX_VALUE);
    const tiny = chartValueScale("line", [{ label: "oil", values: [0, Number.MIN_VALUE] }], { start: 0.25, span: 0.01 });
    expect(tiny.format(tiny.at(0))).toBeTruthy();
  });
});
