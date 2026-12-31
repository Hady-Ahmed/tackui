// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { downloadQueryFile } from "./query-chart";
import { ConversationRunPendingContext, SavedQueryResult } from "./saved-query-result";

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

type ResultFetcher = (path: string, options?: RequestInit) => Promise<Response>;

function stubResultFetch(fetcher: ResultFetcher, checkSaved: ResultFetcher = async () => new Response(null, { status: 204 })) {
  vi.stubGlobal("fetch", (...args: Parameters<ResultFetcher>) =>
    (args[0].includes("/rerun?") ? checkSaved : fetcher)(...args));
}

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
    stubResultFetch(fetcher);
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

  it("shows the kept count and size limit from the loaded snapshot", async () => {
    const rows = dataset.slice(0, 63);
    const sql = "SELECT order_number, total, note FROM orders LIMIT 500;";
    stubResultFetch(vi.fn().mockResolvedValue(Response.json({
      ...reference, row_count: rows.length, truncated: true,
      truncation: { reason: "size_limit", limit: 256_000 },
      query_details: { sql, row_limit: 500 },
      rows: rows.slice(0, 50), chart_rows: rows,
    })));
    render(<SavedQueryResult result={reference} toolCallId="saved-query" />);

    expect(await screen.findByText("Reporting · 63 rows kept")).toBeTruthy();
    expect(screen.getByText("The next row would exceed the 256 KB result size limit.")).toBeTruthy();
    expect(screen.getByText("Chart has 63 points")).toBeTruthy();
    expect(screen.getByText(/Page 1 of 2/)).toBeTruthy();
    fireEvent.click(screen.getByText("Query details"));
    expect(screen.getByRole("region", { name: "SQL statement" }).textContent).toBe(sql);
  });

  it("keeps query details with an explanation when SQL exceeds the copy limit", async () => {
    stubResultFetch(vi.fn().mockResolvedValue(Response.json({
      ...reference,
      query_details: { sql: null, row_limit: 500, sql_unavailable: { reason: "size_limit", max_bytes: 16_000 } },
      rows: dataset.slice(0, 50), chart_rows: dataset,
    })));
    render(<SavedQueryResult result={reference} toolCallId="saved-query" />);

    fireEvent.click(await screen.findByText("Query details"));
    const copy = screen.getByRole("button", { name: "Copy SQL" });
    const message = screen.getByText("The statement exceeds the 16 KB limit for copying SQL.");
    expect(copy.hasAttribute("disabled")).toBe(true);
    expect(copy.getAttribute("aria-describedby")).toBe(message.id);
    expect(screen.getByText("SQL row limit 500")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "SQL statement" })).toBeNull();
    expect(screen.getByRole("table")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Download CSV" })).toBeTruthy();
  });

  it("downloads oversized SQL from its stored reference on demand", async () => {
    const id = "fcc7d421-177c-46ba-9d60-2ebe5ffc985f";
    const sql = `SELECT '${"é".repeat(9_000)}' LIMIT 500;`;
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({
        ...reference, rows: dataset.slice(0, 50), chart_rows: dataset,
        query_details: { sql: null, row_limit: 500, sql_unavailable: {
          reason: "size_limit", max_bytes: 16_000, download: { id, thread_id: "thread" },
        } },
      }))
      .mockResolvedValueOnce(new Response(sql));
    stubResultFetch(fetcher);
    render(<SavedQueryResult result={reference} toolCallId="saved-query" />);

    fireEvent.click(await screen.findByText("Query details"));
    expect(fetcher).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Download SQL" }));
    await waitFor(() => expect(downloadQueryFile).toHaveBeenCalledWith(expect.any(Blob), "query.sql"));
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenLastCalledWith(`/api/data-sources/sql/${id}?thread=thread`);
  });

  it("replaces an expired result in place and loads the fresh chart and first page", async () => {
    const fresh = { ...reference, expires_at: new Date(Date.now() + 60_000).toISOString() };
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json(fresh))
      .mockResolvedValueOnce(Response.json({ ...fresh, rows: dataset.slice(0, 50), chart_rows: dataset }));
    stubResultFetch(fetcher);
    const { container } = render(<SavedQueryResult result={{ ...reference, run_id: "run" }} toolCallId="saved-query" />);
    const rerun = screen.getByRole<HTMLButtonElement>("button", { name: "Rerun query" });
    await waitFor(() => expect(rerun.disabled).toBe(false));
    fireEvent.click(rerun);
    expect(await screen.findByRole("table")).toBeTruthy();
    expect(screen.getByText("Chart has 500 points")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Rerun query" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Download CSV" })).toBeTruthy();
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

  it("shows the latest timestamps when reopening an expired result that was rerun", async () => {
    const original = { ...reference, queried_at: "2026-12-26T12:00:00Z", expires_at: "2026-12-27T12:00:00Z" };
    const latest = { status: "expired", queried_at: "2026-12-28T13:00:00Z", expires_at: "2026-12-29T13:00:00Z" };
    stubResultFetch(vi.fn().mockResolvedValue(Response.json(latest)));
    render(<SavedQueryResult result={original} toolCallId="saved-query" />);

    expect((await screen.findByText("Expired")).querySelector("time")?.dateTime).toBe(latest.expires_at);
    expect(screen.getByText("Last run").querySelector("time")?.dateTime).toBe(latest.queried_at);
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByRole("button", { name: "Download CSV" })).toBeNull();
    expect(screen.getByRole("button", { name: "Rerun query" }).hasAttribute("disabled")).toBe(false);
  });

  it("enables the first rerun only after confirming the original 500-row query was saved", async () => {
    const current = {
      ...reference, run_id: "run", queried_at: new Date(Date.now() - 3_600_000).toISOString(),
      expires_at: new Date(Date.now() + 900_000).toISOString(),
    };
    const fresh = {
      ...reference, queried_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    };
    const pending = Promise.withResolvers<Response>();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ ...current, rows: dataset.slice(0, 50), chart_rows: dataset }))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(Response.json({
        ...fresh,
        rows: [{ order: "Updated order", total: 25 }, ...dataset.slice(1, 50)],
        chart_rows: dataset,
      }));
    const saved = Promise.withResolvers<Response>();
    const checkSaved = vi.fn().mockReturnValue(saved.promise);
    stubResultFetch(fetcher, checkSaved);
    const card = <SavedQueryResult result={current} toolCallId="saved-query" />;
    const view = render(<ConversationRunPendingContext.Provider value={true}>{card}</ConversationRunPendingContext.Provider>);
    const lastRun = () => screen.getByText("Last run").querySelector("time")?.dateTime;
    expect(await screen.findByRole("cell", { name: "Order 1" })).toBeTruthy();
    expect(screen.getByText("Chart has 500 points")).toBeTruthy();
    expect(lastRun()).toBe(current.queried_at);
    expect(screen.getByText("Expires").querySelector("time")?.dateTime).toBe(current.expires_at);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Download CSV" }).disabled).toBe(false);
    const rerun = screen.getByRole<HTMLButtonElement>("button", { name: "Rerun query" });
    expect(rerun.disabled).toBe(true);
    expect(checkSaved).not.toHaveBeenCalled();
    fireEvent.click(rerun);
    expect(fetcher).toHaveBeenCalledTimes(1);

    view.rerender(<ConversationRunPendingContext.Provider value={false}>{card}</ConversationRunPendingContext.Provider>);
    expect(checkSaved).toHaveBeenCalledExactlyOnceWith(
      `/api/data-sources/results/${reference.result_id}/rerun?thread=thread&toolCallId=saved-query&runId=run`,
      { signal: expect.any(AbortSignal) },
    );
    expect(rerun.disabled).toBe(true);
    await act(async () => { saved.resolve(new Response(null, { status: 204 })); });
    expect(rerun.disabled).toBe(false);
    fireEvent.click(rerun);
    expect(screen.getByRole("cell", { name: "Order 1" })).toBeTruthy();
    expect(lastRun()).toBe(current.queried_at);
    expect(screen.getByRole("button", { name: "Running query…" }).hasAttribute("disabled")).toBe(true);
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toMatchObject({ expiresAt: current.expires_at });
    await act(async () => { pending.resolve(Response.json(fresh)); });
    expect(await screen.findByRole("cell", { name: "Updated order" })).toBeTruthy();
    expect(screen.queryByRole("cell", { name: "Order 1" })).toBeNull();
    expect(lastRun()).toBe(fresh.queried_at);
    expect(screen.getByText("Expires").querySelector("time")?.dateTime).toBe(fresh.expires_at);
    expect(checkSaved).toHaveBeenCalledTimes(1);
  });

  it("keeps rerun disabled if the saved query could not be verified, and lets the user check again", async () => {
    const checkSaved = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    stubResultFetch(vi.fn().mockResolvedValue(Response.json({
      ...reference, rows: dataset.slice(0, 50), chart_rows: dataset,
    })), checkSaved);
    render(<SavedQueryResult result={reference} toolCallId="saved-query" />);

    expect(await screen.findByText("Could not verify that the original query was saved.")).toBeTruthy();
    const rerun = screen.getByRole<HTMLButtonElement>("button", { name: "Rerun query" });
    expect(rerun.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(rerun.disabled).toBe(false));
  });

  it("expires the table and SQL download at the same time", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-30T12:00:00Z"));
    const active = {
      ...reference, expires_at: "2026-12-30T12:01:00Z",
      query_details: { sql: null, row_limit: 500, sql_unavailable: {
        reason: "size_limit" as const, max_bytes: 16_000,
        download: { id: "fcc7d421-177c-46ba-9d60-2ebe5ffc985f", thread_id: "thread" },
      } },
    };
    stubResultFetch(vi.fn().mockResolvedValue(Response.json({
      ...active, rows: dataset.slice(0, 50), chart_rows: dataset,
    })));
    await act(async () => render(<SavedQueryResult result={active} toolCallId="saved-query" />));
    expect(screen.getByRole("table")).toBeTruthy();
    expect(screen.getByText(/2026/).getAttribute("datetime")).toBe(active.expires_at);
    fireEvent.click(screen.getByText("Query details"));
    const download = screen.getByRole("button", { name: "Download SQL" });
    act(() => vi.advanceTimersByTime(59_999));
    expect(download.hasAttribute("disabled")).toBe(false);
    act(() => vi.advanceTimersByTime(1));
    expect(download.hasAttribute("disabled")).toBe(true);
    expect(screen.getByText("The SQL download has expired.")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByRole("button", { name: "Download CSV" })).toBeNull();
    expect(screen.getByRole("button", { name: "Rerun query" })).toBeTruthy();
  });
});
