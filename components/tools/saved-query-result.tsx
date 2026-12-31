"use client";

import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { z } from "zod";
import {
  queryColumnLabels, savedResultRead, SAVED_QUERY_PAGE_SIZE, savedResultReference, type ExpiredSavedResult, type QueryResult,
} from "@/lib/tools/query-result";
import { chartButton, downloadQueryFile, QueryChart } from "./query-chart";
import { QueryResultTable } from "./query-chart-result";
import { QueryResultDetails, QueryResultSummary } from "./query-result-details";

type Reference = z.infer<typeof savedResultReference>;
type Rows = QueryResult["rows"];

export const ConversationRunPendingContext = createContext(false);

function loadError(status: number) {
  if (status === 429) return "Too many result requests. Wait a moment and try again.";
  return "Could not load the query result. Try again.";
}

const resultTimeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });
const rerunError = z.object({ error: z.string() });

export function SavedQueryResult({ result, toolCallId }: { result: Reference; toolCallId: string }) {
  const { result_id, thread_id, run_id } = result;
  const conversationRunPending = useContext(ConversationRunPendingContext);
  const rerunStatusId = useId();
  const target = useRef<HTMLElement>(null);
  const heading = useRef<HTMLParagraphElement>(null);
  const [snapshot, setSnapshot] = useState(result);
  const [inView, setInView] = useState(() => typeof IntersectionObserver === "undefined");
  const [initialLoaded, setInitialLoaded] = useState(false);
  const [expired, setExpired] = useState(false);
  const [expiredTimestamps, setExpiredTimestamps] = useState<ExpiredSavedResult>();
  const [rerunAvailability, setRerunAvailability] = useState<"checking" | "ready" | "unavailable">("checking");
  const [rerunning, setRerunning] = useState(false);
  const [rerunFailure, setRerunFailure] = useState("");
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState<Record<number, Rows>>({});
  const [chartRows, setChartRows] = useState<Rows>();
  const [error, setError] = useState("");
  const [downloadError, setDownloadError] = useState("");
  const [downloading, setDownloading] = useState(false);
  const { source, columns, chart, chart_error, row_count, truncated, truncation, query_details, expires_at } = snapshot;
  const { queried_at, expires_at: displayedExpiry } = expiredTimestamps ?? (!expired || initialLoaded ? snapshot : {});
  const labels = useMemo(() => queryColumnLabels(columns), [columns]);
  const path = `/api/data-sources/results/${result_id}`;
  const url = `${path}?thread=${encodeURIComponent(thread_id)}`;
  const version = initialLoaded && expires_at ? `&expiresAt=${encodeURIComponent(expires_at)}` : "";
  const rows = pages[page];
  const pageCount = Math.max(1, Math.ceil(row_count / SAVED_QUERY_PAGE_SIZE));
  const rerunStatus = rerunAvailability !== "ready" && (initialLoaded || expired);

  const reloadLatest = useCallback(() => {
    setPages({});
    setPage(1);
    setChartRows(undefined);
    setError("");
    setDownloadError("");
    setInitialLoaded(false);
    setExpired(false);
    setExpiredTimestamps(undefined);
  }, []);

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
    if (!initialLoaded || !expires_at || expired) return;
    const remaining = Date.parse(expires_at) - Date.now();
    const timer = window.setTimeout(() => setExpired(true), Math.min(2_147_483_647, Math.max(0, remaining)));
    return () => window.clearTimeout(timer);
  }, [expired, expires_at, initialLoaded]);

  useEffect(() => {
    if (!inView || conversationRunPending || rerunAvailability !== "checking") return;
    const controller = new AbortController();
    const params = new URLSearchParams({ thread: thread_id, toolCallId, ...(run_id && { runId: run_id }) });
    void (async () => {
      try {
        const response = await fetch(`${path}/rerun?${params}`, { signal: controller.signal });
        if (!controller.signal.aborted) setRerunAvailability(response.status === 204 ? "ready" : "unavailable");
      } catch {
        if (!controller.signal.aborted) setRerunAvailability("unavailable");
      }
    })();
    return () => controller.abort();
  }, [inView, conversationRunPending, rerunAvailability, path, thread_id, toolCallId, run_id]);

  useEffect(() => {
    if (!inView || rows || error || expired) return;
    const controller = new AbortController();
    const includeChart = !initialLoaded;
    void (async () => {
      try {
        const response = await fetch(`${url}&page=${page}${includeChart ? "&chart=1" : version}`, { signal: controller.signal });
        if (!response.ok) {
          if (!controller.signal.aborted) {
            if (response.status === 404) setExpired(true);
            else if (response.status === 409) reloadLatest();
            else setError(loadError(response.status));
          }
          return;
        }
        const parsed = savedResultRead.safeParse(await response.json());
        if (!parsed.success) throw new Error(loadError(502));
        if (controller.signal.aborted) return;
        const data = parsed.data;
        if ("status" in data) {
          setExpiredTimestamps(data);
          setExpired(true);
          return;
        }
        if (includeChart && data.chart && data.chart_rows?.length !== data.row_count) throw new Error(loadError(502));
        const { rows: pageRows, chart_rows: points, ...metadata } = data;
        setPages((current) => ({ ...current, [page]: pageRows }));
        if (includeChart) {
          setSnapshot({ ...metadata, result_id, thread_id });
          setChartRows(points);
          setInitialLoaded(true);
        }
      } catch {
        if (!controller.signal.aborted) setError(loadError(502));
      }
    })();
    return () => controller.abort();
  }, [inView, rows, error, expired, page, initialLoaded, result_id, thread_id, url, version, reloadLatest]);

  function changePage(next: number) {
    setError("");
    setPage(next);
  }

  async function downloadCsv() {
    setDownloading(true);
    setDownloadError("");
    try {
      const response = await fetch(`${url}&download=1${version}`);
      if (!response.ok) {
        if (response.status === 404) setExpired(true);
        else if (response.status === 409) {
          reloadLatest();
          setDownloadError("This result was refreshed. Download the updated CSV when it loads.");
        }
        else setDownloadError(loadError(response.status));
        return;
      }
      downloadQueryFile(await response.blob(), "query-results.csv");
    } catch {
      setDownloadError("Could not download the query result. Try again.");
    } finally {
      setDownloading(false);
    }
  }

  async function rerun() {
    setRerunning(true);
    setRerunFailure("");
    try {
      const response = await fetch(`${path}/rerun`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ thread: thread_id, toolCallId, runId: run_id, expiresAt: displayedExpiry ?? expires_at }),
      });
      const data: unknown = await response.json();
      if (!response.ok) {
        const message = rerunError.safeParse(data);
        setRerunFailure(message.success ? message.data.error : "Could not rerun the query. Try again.");
        return;
      }
      const renewed = savedResultReference.parse(data);
      setSnapshot(renewed);
      reloadLatest();
      heading.current?.focus();
    } catch {
      setRerunFailure("Could not rerun the query. Try again.");
    } finally {
      setRerunning(false);
    }
  }

  return (
    <section ref={target} aria-label="Data source result" className="my-2 w-full min-w-0 rounded-lg border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900">
      {!expired && chart && chartRows && <QueryChart chart={chart} rows={chartRows} labels={labels} />}
      {!expired && chart_error && <p className="mb-2 text-sm text-zinc-700 dark:text-zinc-300">{chart_error}</p>}
      <div className={`flex flex-wrap items-center justify-between gap-2 ${!expired && chart && chartRows ? "mt-4 border-t border-zinc-200 pt-3 dark:border-zinc-800" : ""}`}>
        <div className="min-w-0">
          <p ref={heading} tabIndex={-1} className="text-sm font-semibold">Query results</p>
          <QueryResultSummary source={source} rowCount={row_count} truncated={truncated} truncation={truncation} />
          {(queried_at || displayedExpiry) && (
            <p className="flex flex-wrap gap-x-3 text-xs text-zinc-500 dark:text-zinc-400">
              {queried_at && <span>Last run <time dateTime={queried_at}>{resultTimeFormat.format(new Date(queried_at))}</time></span>}
              {displayedExpiry && (
                <span>{expired ? "Expired " : "Expires "}<time dateTime={displayedExpiry}>{resultTimeFormat.format(new Date(displayedExpiry))}</time></span>
              )}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button" className={chartButton}
            disabled={rerunAvailability !== "ready" || rerunning || downloading || (!expired && !initialLoaded)}
            aria-describedby={rerunStatus ? rerunStatusId : undefined}
            onClick={() => void rerun()}
          >
            {rerunning ? "Running query…" : "Rerun query"}
          </button>
          {!expired && (
            <button type="button" className={chartButton} disabled={downloading || rerunning || !initialLoaded} onClick={() => void downloadCsv()}>
              {downloading ? "Downloading…" : "Download CSV"}
            </button>
          )}
        </div>
      </div>
      {rerunStatus && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
          <p id={rerunStatusId} role="status">
            {rerunAvailability === "checking" ? "Rerun will be available after the original query is saved." : "Could not verify that the original query was saved."}
          </p>
          {rerunAvailability === "unavailable" && (
            <button type="button" className={chartButton} onClick={() => setRerunAvailability("checking")}>Check again</button>
          )}
        </div>
      )}
      {query_details && <QueryResultDetails key={expires_at} details={query_details} downloadExpired={expired} />}
      {expired ? (
        <p role={rerunFailure ? "alert" : "status"} className="mt-2 text-sm text-zinc-700 dark:text-zinc-300">
          {rerunFailure || "The saved rows are unavailable. Rerun the query to load fresh data."}
        </p>
      ) : (
        <>
          {rerunFailure && <p role="alert" className="mt-2 text-sm text-red-700 dark:text-red-300">{rerunFailure}</p>}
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
        </>
      )}
    </section>
  );
}
