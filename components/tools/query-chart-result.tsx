"use client";

import { queryCellText, queryColumnLabels, queryResultCsv, type QueryResult } from "@/lib/tools/query-result";
import { chartButton, downloadQueryFile, QueryChart } from "./query-chart";
import { QueryResultDetails, QueryResultSummary } from "./query-result-details";

export function QueryChartResult({ result }: { result: QueryResult }) {
  const { chart, chart_error, columns, rows, source, truncated, truncation, query_details } = result;
  const labels = queryColumnLabels(columns);

  return (
    <section aria-label="Data source result" className="my-2 w-full min-w-0 rounded-lg border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900">
      {chart && <QueryChart chart={chart} rows={rows} labels={labels} />}
      {chart_error && <p className="mb-2 text-sm text-zinc-700 dark:text-zinc-300">{chart_error}</p>}
      <div className={`flex flex-wrap items-center justify-between gap-2 ${chart ? "mt-4 border-t border-zinc-200 pt-3 dark:border-zinc-800" : ""}`}>
        <div className="min-w-0">
          <p className="text-sm font-semibold">Query results</p>
          <QueryResultSummary source={source} rowCount={rows.length} truncated={truncated} truncation={truncation} />
        </div>
        <button
          type="button"
          className={chartButton}
          onClick={() => downloadQueryFile(new Blob([queryResultCsv(result)], { type: "text/csv;charset=utf-8" }), "query-results.csv")}
        >
          Download CSV
        </button>
      </div>
      {query_details && <QueryResultDetails details={query_details} />}
      <QueryResultTable source={source} columns={columns} rows={rows} labels={labels} />
    </section>
  );
}

export function QueryResultTable({ source, columns, rows, labels }: Pick<QueryResult, "source" | "columns" | "rows"> & {
  labels: Map<string, string>;
}) {
  return (
    <div role="region" aria-label="Query result table" tabIndex={0} className="mt-2 max-h-52 overflow-auto rounded-md border border-zinc-200 dark:border-zinc-800">
      <table className="w-full text-start text-xs">
        <caption className="sr-only">Query results from {source}</caption>
        <thead className="sticky top-0 bg-zinc-100 dark:bg-zinc-800">
          <tr>
            {columns.map((column) => (
              <th key={column} scope="col" title={column} className="px-2.5 py-1.5 text-start font-semibold">{labels.get(column)}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
          {rows.map((row, index) => (
            <tr key={index}>
              {columns.map((column) => (
                <td key={column} className="max-w-72 min-w-14 wrap-anywhere whitespace-pre-wrap px-2.5 py-1.5 align-top">
                  {row[column] === null ? <span className="text-zinc-500 dark:text-zinc-400">NULL</span> : queryCellText(row[column])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
