"use client";

import { useId, useState } from "react";
import { QUERY_SQL_FILENAME, type QueryDetails, type QueryResult } from "@/lib/tools/query-result";
import { chartButton, downloadQueryFile } from "./query-chart";

const numberFormat = new Intl.NumberFormat();

export function QueryResultSummary({ source, rowCount, truncated, truncation }: Pick<QueryResult, "source" | "truncated" | "truncation"> & {
  rowCount: number;
}) {
  let explanation = "Result truncated.";
  if (truncation?.reason === "row_limit") {
    explanation = `More rows matched than the ${numberFormat.format(truncation.limit)}-row limit.`;
  } else if (truncation?.reason === "size_limit") {
    explanation = `The next row would exceed the ${numberFormat.format(truncation.limit / 1_000)} KB result size limit.`;
  }

  return (
    <>
      <p className="wrap-anywhere text-xs text-zinc-500 dark:text-zinc-400">
        {source} · {numberFormat.format(rowCount)} {rowCount === 1 ? "row" : "rows"}{truncated ? " kept" : ""}
      </p>
      {truncated && <p className="text-xs text-zinc-700 dark:text-zinc-300">{explanation}</p>}
    </>
  );
}

export function QueryResultDetails({ details, downloadExpired = false }: { details: QueryDetails; downloadExpired?: boolean }) {
  const [status, setStatus] = useState("");
  const [downloading, setDownloading] = useState(false);
  const unavailableId = useId();
  const expiredId = useId();
  const unavailable = details.sql === null ? details.sql_unavailable : null;
  const download = unavailable?.reason === "size_limit" ? unavailable.download : undefined;

  async function copySql() {
    if (details.sql === null) return;
    try {
      await navigator.clipboard.writeText(details.sql);
      setStatus("SQL copied.");
    } catch {
      setStatus("Couldn’t copy SQL. You can select and copy it below.");
    }
  }

  async function downloadSql() {
    if (!download || downloadExpired) return;
    setDownloading(true);
    setStatus("");
    try {
      const params = new URLSearchParams({ thread: download.thread_id });
      const response = await fetch(`/api/data-sources/sql/${download.id}?${params}`);
      if (response.status === 404) {
        setStatus("This SQL download is unavailable or has expired.");
      } else if (response.status === 429) {
        setStatus("Too many downloads. Wait a moment and try again.");
      } else if (response.ok) {
        downloadQueryFile(await response.blob(), QUERY_SQL_FILENAME);
      } else {
        setStatus("Couldn’t download SQL. Try again.");
      }
    } catch {
      setStatus("Couldn’t download SQL. Try again.");
    } finally {
      setDownloading(false);
    }
  }

  return (
    <details className="mt-2 rounded-md border border-zinc-200 dark:border-zinc-800">
      <summary className="cursor-pointer rounded-md px-2.5 py-2 text-xs font-medium focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-600 dark:focus-visible:outline-blue-400">
        Query details
      </summary>
      <div className="px-2.5 pb-2.5">
        <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-zinc-700 dark:text-zinc-300">
          <button type="button" className={chartButton} disabled={unavailable !== null}
            aria-describedby={unavailable ? unavailableId : undefined} onClick={() => void copySql()}>
            Copy SQL
          </button>
          {download && (
            <button type="button" className={chartButton} disabled={downloading || downloadExpired}
              aria-describedby={downloadExpired ? expiredId : undefined} onClick={() => void downloadSql()}>
              {downloading ? "Downloading…" : "Download SQL"}
            </button>
          )}
          <span>SQL row limit {numberFormat.format(details.row_limit)}</span>
          {(!unavailable || download) && <span role="status">{status}</span>}
          {download && downloadExpired && <span id={expiredId}>The SQL download has expired.</span>}
        </div>
        {unavailable ? (
          <p id={unavailableId} className="text-xs text-zinc-700 dark:text-zinc-300">
            {unavailable.reason === "size_limit"
              ? `The statement exceeds the ${numberFormat.format(unavailable.max_bytes / 1_000)} KB limit for copying SQL.`
              : "The statement couldn’t be formatted for copying."}
            {unavailable.reason === "size_limit" && unavailable.download_unavailable && " The SQL download couldn’t be saved."}
          </p>
        ) : (
          <pre tabIndex={0} role="region" aria-label="SQL statement" className="max-h-48 overflow-auto rounded-md bg-zinc-50 p-2.5 text-xs dark:bg-zinc-950">
            <code>{details.sql}</code>
          </pre>
        )}
      </div>
    </details>
  );
}
