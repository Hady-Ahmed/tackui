import { describe, expect, it } from "vitest";
import { parseQueryResult, queryResultCsv } from "./query-result";

const payload = {
  source: "Reporting",
  columns: ["c0_well", "c1_oil", "c2_gas", "c3_note"],
  rows: [
    { c0_well: 'Well "A", north', c1_oil: "-10.250", c2_gas: null, c3_note: "First line\nSecond line" },
    { c0_well: "Well B", c1_oil: "9007199254740993", c2_gas: 25, c3_note: "  =12+4" },
  ],
  truncated: true,
  chart: { kind: "bar", title: "Production by well", x: "c0_well", series: ["c1_oil", "c2_gas"] },
};

describe("data-source charts", () => {
  it("accepts chart columns from the same result and exports all returned columns in order", () => {
    const result = parseQueryResult(payload);
    expect(result).toEqual(payload);
    expect(queryResultCsv(result!)).toBe(
      'well,oil,gas,note\r\n' +
      '"Well ""A"", north",-10.250,,"First line\nSecond line"\r\n' +
      "Well B,9007199254740993,25,'  =12+4\r\n",
    );
  });

  it("keeps the table's distinct fallback labels when display names would collide", () => {
    expect(queryResultCsv({
      columns: ["c0_total_sales", "c1_total_sales", "c2_quoted,header", "c3_=formula"],
      rows: [{ c0_total_sales: 2, c1_total_sales: 3, "c2_quoted,header": 4, "c3_=formula": 5 }],
    })).toBe('c0_total_sales,c1_total_sales,"quoted,header",\'=formula\r\n2,3,4,5\r\n');
  });

  it.each([
    { ...payload, chart: { ...payload.chart, kind: "pie" } },
    { ...payload, chart: { ...payload.chart, series: ["c0_well"] } },
    { ...payload, chart: { ...payload.chart, series: ["c4_missing"] } },
    { ...payload, chart: { ...payload.chart, series: ["c3_note"] } },
    { ...payload, rows: [{ c0_well: "Well B", c1_oil: 10 }] },
    { ...payload, rows: [{ ...payload.rows[1], c1_oil: "1e999" }] },
    { ...payload, rows: [] },
  ])("rejects an invalid chart contract", (result) => {
    expect(parseQueryResult(result)).toBeNull();
  });
});
