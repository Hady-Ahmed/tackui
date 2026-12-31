"use client";

import { useId, useState } from "react";
import type { QueryDetails, QueryResult } from "@/lib/tools/query-result";
import { chartButton } from "./query-chart";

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

export function QueryResultDetails({ details }: { details: QueryDetails }) {
  const [copyStatus, setCopyStatus] = useState("");
  const unavailableId = useId();
  const unavailable = details.sql === null ? details.sql_unavailable : null;

  async function copySql() {
    if (details.sql === null) return;
    try {
      await navigator.clipboard.writeText(details.sql);
      setCopyStatus("SQL copied.");
    } catch {
      setCopyStatus("Couldn’t copy SQL. You can select and copy it below.");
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
          <span>SQL row limit {numberFormat.format(details.row_limit)}</span>
          {!unavailable && <span role="status">{copyStatus}</span>}
        </div>
        {unavailable ? (
          <p id={unavailableId} className="text-xs text-zinc-700 dark:text-zinc-300">
            {unavailable.reason === "size_limit"
              ? `The statement exceeds the ${numberFormat.format(unavailable.max_bytes / 1_000)} KB limit for copying SQL.`
              : "The statement couldn’t be formatted for copying."}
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
