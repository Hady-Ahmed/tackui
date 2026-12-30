"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { z } from "zod";
import {
  queryColumnLabels, savedResultPage, SAVED_QUERY_PAGE_SIZE, type QueryResult, type savedResultReference,
} from "@/lib/tools/query-result";
import { chartButton, downloadQueryFile, QueryChart } from "./query-chart";
import { QueryResultTable } from "./query-chart-result";

type Reference = z.infer<typeof savedResultReference>;
type Rows = QueryResult["rows"];

function loadError(status: number) {
  if (status === 404) return "This query result has expired or is unavailable. Run the query again to get a fresh result.";
  if (status === 429) return "Too many result requests. Wait a moment and try again.";
  return "Could not load the query result. Try again.";
}

export function SavedQueryResult({ result }: { result: Reference }) {
  const { result_id, thread_id, source, columns, chart, chart_error, row_count, truncated } = result;
  const target = useRef<HTMLElement>(null);
  const [inView, setInView] = useState(() => typeof IntersectionObserver === "undefined");
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState<Record<number, Rows>>({});
  const [chartRows, setChartRows] = useState<Rows>();
  const [error, setError] = useState("");
  const [downloadError, setDownloadError] = useState("");
  const [downloading, setDownloading] = useState(false);
  const labels = useMemo(() => queryColumnLabels(columns), [columns]);
  const url = `/api/data-sources/results/${result_id}?thread=${encodeURIComponent(thread_id)}`;
  const rows = pages[page];
  const pageCount = Math.max(1, Math.ceil(row_count / SAVED_QUERY_PAGE_SIZE));

  useEffect(() => {
    if (inView || !target.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      setInView(true);
      observer.disconnect();
    }, { rootMargin: "160px" });
    observer.observe(target.current);
    return () => observer.disconnect();
  }, [inView]);

  useEffect(() => {
    if (!inView || rows || error) return;
    const controller = new AbortController();
    const includeChart = chart && !chartRows;
    void (async () => {
      try {
        const response = await fetch(`${url}&page=${page}${includeChart ? "&chart=1" : ""}`, { signal: controller.signal });
        if (!response.ok) {
          if (!controller.signal.aborted) setError(loadError(response.status));
          return;
        }
        const data = savedResultPage.safeParse(await response.json());
        if (!data.success || (includeChart && data.data.chart_rows?.length !== row_count)) {
          throw new Error(loadError(502));
        }
        if (controller.signal.aborted) return;
        setPages((current) => ({ ...current, [page]: data.data.rows }));
        if (data.data.chart_rows) setChartRows(data.data.chart_rows);
      } catch {
        if (!controller.signal.aborted) setError(loadError(502));
      }
    })();
    return () => controller.abort();
  }, [inView, rows, error, page, chart, chartRows, row_count, url]);

  function changePage(next: number) {
    setError("");
    setPage(next);
  }

  async function downloadCsv() {
    setDownloading(true);
    setDownloadError("");
    try {
      const response = await fetch(`${url}&download=1`);
      if (!response.ok) {
        setDownloadError(loadError(response.status));
        return;
      }
      downloadQueryFile(await response.blob(), "query-results.csv");
    } catch {
      setDownloadError("Could not download the query result. Try again.");
    } finally {
      setDownloading(false);
    }
  }

  return (
    <section ref={target} aria-label="Data source result" className="my-2 w-full min-w-0 rounded-lg border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900">
      {chart && chartRows && <QueryChart chart={chart} rows={chartRows} labels={labels} />}
      {chart_error && <p className="mb-2 text-sm text-zinc-700 dark:text-zinc-300">{chart_error}</p>}
      <div className={`flex flex-wrap items-center justify-between gap-2 ${chart && chartRows ? "mt-4 border-t border-zinc-200 pt-3 dark:border-zinc-800" : ""}`}>
        <div className="min-w-0">
          <p className="text-sm font-semibold">Query results</p>
          <p className="wrap-anywhere text-xs text-zinc-500 dark:text-zinc-400">
            {source} · {row_count} {row_count === 1 ? "row" : "rows"}{truncated ? " · Result truncated" : ""}
          </p>
        </div>
        <button type="button" className={chartButton} disabled={downloading} onClick={() => void downloadCsv()}>
          {downloading ? "Downloading…" : "Download CSV"}
        </button>
      </div>
      {downloadError && <p role="alert" className="mt-2 text-sm text-red-700 dark:text-red-300">{downloadError}</p>}
      {rows && <QueryResultTable source={source} columns={columns} rows={rows} labels={labels} />}
      {error ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-red-700 dark:text-red-300">{error}</p>
          <button type="button" className={chartButton} onClick={() => setError("")}>Retry</button>
        </div>
      ) : !rows && <p role="status" className="mt-2 text-sm text-zinc-500 dark:text-zinc-400">Loading query result…</p>}
      {pageCount > 1 && (
        <nav aria-label="Query result pages" className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <p aria-live="polite" className="text-xs text-zinc-500 dark:text-zinc-400">
            Page {page} of {pageCount}{rows && ` · Rows ${(page - 1) * SAVED_QUERY_PAGE_SIZE + 1}–${(page - 1) * SAVED_QUERY_PAGE_SIZE + rows.length}`}
          </p>
          <div className="flex gap-1.5">
            <button type="button" className={chartButton} disabled={page === 1} onClick={() => changePage(page - 1)}>Previous</button>
            <button type="button" className={chartButton} disabled={page === pageCount} onClick={() => changePage(page + 1)}>Next</button>
          </div>
        </nav>
      )}
    </section>
  );
}
