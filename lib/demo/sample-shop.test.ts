import { describe, expect, it } from "vitest";
import { parseQueryResult, queryResultCsv } from "@/lib/tools/query-result";
import { sampleAnswers } from "./sample-shop";

describe("sample shop sales", () => {
  it("ranks December revenue and matches the exported product data", () => {
    const result = parseQueryResult(sampleAnswers.products.result);
    expect(result?.rows[0]).toEqual({ product: "Moss glaze mug", revenue_usd: 4700 });
    expect(result?.query_details?.sql).toContain("week_start < DATE '2027-01-01'");
    expect(queryResultCsv(result!)).toMatch(/^product,revenue usd\r\nMoss glaze mug,4700\r\n/);
  });

  it("groups the same sales by week and collection for the line chart", () => {
    const result = parseQueryResult(sampleAnswers.weekly.result);
    expect(result?.chart?.series).toEqual(["ceramics", "textiles", "home"]);
    expect(result?.rows).toHaveLength(8);
    expect(result?.rows.at(-1)).toEqual({ week_start: "2026-12-28", ceramics: 1310, textiles: 980, home: 860 });
  });
});
