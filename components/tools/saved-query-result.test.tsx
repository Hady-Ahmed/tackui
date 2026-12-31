// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
  vi.useRealTimers();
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
    render(<SavedQueryResult result={reference} toolCallId="saved-query" />);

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

  it("replaces an expired result in place and loads the fresh chart and first page", async () => {
    const fresh = { ...reference, expires_at: new Date(Date.now() + 60_000).toISOString() };
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json(fresh))
      .mockResolvedValueOnce(Response.json({ ...fresh, rows: dataset.slice(0, 50), chart_rows: dataset }));
    vi.stubGlobal("fetch", fetcher);
    const { container } = render(<SavedQueryResult result={{ ...reference, run_id: "run" }} toolCallId="saved-query" />);
    fireEvent.click(await screen.findByRole("button", { name: "Rerun query" }));
    expect(await screen.findByRole("table")).toBeTruthy();
    expect(screen.getByText("Chart has 500 points")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Rerun query" })).toBeNull();
    expect(container.querySelector("time")?.dateTime).toBe(fresh.expires_at);
    expect(fetcher.mock.calls[1]).toEqual([
      `/api/data-sources/results/${reference.result_id}/rerun`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ thread: "thread", toolCallId: "saved-query", runId: "run" }),
      },
    ]);
  });

  it("replaces the open table with a rerun action when its timer expires", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-30T12:00:00Z"));
    const active = { ...reference, expires_at: "2026-12-30T12:01:00Z" };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      ...active, rows: dataset.slice(0, 50), chart_rows: dataset,
    })));
    await act(async () => render(<SavedQueryResult result={active} toolCallId="saved-query" />));
    expect(screen.getByRole("table")).toBeTruthy();
    expect(screen.getByText(/2026/).getAttribute("datetime")).toBe(active.expires_at);
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByRole("button", { name: "Download CSV" })).toBeNull();
    expect(screen.getByRole("button", { name: "Rerun query" })).toBeTruthy();
  });
});
