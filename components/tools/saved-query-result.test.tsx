// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SavedQueryResult } from "./saved-query-result";

vi.mock("./query-chart", () => ({
  chartButton: "",
  downloadQueryFile: vi.fn(),
  QueryChart: ({ rows }: { rows: unknown[] }) => <p>Chart has {rows.length} points</p>,
}));

const chart = { kind: "bar" as const, title: "Orders", x: "order", series: ["total"] };
const reference = {
  result_id: "83f9f41c-6e2c-42c3-a728-8ec70cbcb1ca", thread_id: "thread",
  source: "Reporting", columns: ["order", "total"], row_count: 500, truncated: false, chart,
};
const dataset = Array.from({ length: 500 }, (_, index) => ({ order: `Order ${index + 1}`, total: index }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("SavedQueryResult", () => {
  it("pages the table from the same result and keeps the chart when revisiting a cached page", async () => {
    const fetcher = vi.fn(async (path: string) => {
      const params = new URL(path, "http://localhost").searchParams;
      const start = (Number(params.get("page")) - 1) * 50;
      return Response.json({
        ...reference, rows: dataset.slice(start, start + 50),
        ...(params.has("chart") && { chart_rows: dataset }),
      });
    });
    vi.stubGlobal("fetch", fetcher);
    render(<SavedQueryResult result={reference} />);

    const table = await screen.findByRole("table");
    expect(within(table).getAllByRole("row")).toHaveLength(51);
    expect(within(table).getByRole("cell", { name: "Order 1" })).toBeTruthy();
    expect(screen.getByText("Chart has 500 points")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByRole("cell", { name: "Order 51" })).toBeTruthy();
    expect(screen.getByText(/Page 2 of 10/)).toBeTruthy();
    expect(screen.getByText("Chart has 500 points")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    await waitFor(() => expect(screen.getByRole("cell", { name: "Order 1" })).toBeTruthy());

    expect(fetcher.mock.calls.map(([path]) => new URL(path, "http://localhost").search)).toEqual([
      "?thread=thread&page=1&chart=1", "?thread=thread&page=2",
    ]);
  });

  it("explains when the saved result has expired", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 404 })));
    render(<SavedQueryResult result={reference} />);
    expect((await screen.findByRole("alert")).textContent).toContain("expired or is unavailable");
    expect(screen.queryByRole("table")).toBeNull();
  });
});
