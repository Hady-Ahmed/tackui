"use client";

import { Fragment, createContext, memo, useContext, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { z } from "zod";
import { CopilotChatToolCallsView, useRenderTool, type CopilotChatToolCallGroupProps, type CopilotChatToolCallsViewProps } from "@copilotkit/react-core/v2";
import {
  argPreview,
  humanizeToolName,
  isArrayOfObjects,
  looksLikeMarkdown,
  normalizeResultString,
  prettyJson,
  toKeyValueRows,
} from "@/lib/tools/format";
import { DATA_QUERY_TOOL, parseChartResult, SAVED_QUERY_TOOL, savedResultReference } from "@/lib/tools/query-result";
import { QueryChartResult } from "./query-chart-result";
import { SavedQueryResult } from "./saved-query-result";

interface ToolRendersProps {
  agentId: string;
}

const dataQueryParameters = z.unknown();

export function ToolRenders({ agentId }: ToolRendersProps) {
  useRenderTool(
    {
      name: "*",
      group: true,
      render: ({ name, status, parameters, result }) => {
        const isRunning = status === "inProgress" || status === "executing";

        return (
          <ToolCallRow
            name={name}
            running={isRunning}
            parameters={parameters}
            rawResult={status === "complete" ? result : undefined}
          />
        );
      },
    },
    [agentId],
  );
  useRenderTool(
    {
      name: SAVED_QUERY_TOOL,
      parameters: dataQueryParameters,
      group: false,
      render: ({ name, status, parameters, result, toolCallId }) => (
        <SavedDataQueryToolResult
          name={name}
          toolCallId={toolCallId}
          running={status === "inProgress" || status === "executing"}
          parameters={parameters}
          rawResult={status === "complete" ? result : undefined}
        />
      ),
    },
    [agentId],
  );
  useRenderTool(
    {
      name: DATA_QUERY_TOOL,
      parameters: dataQueryParameters,
      group: false,
      render: ({ name, status, parameters, result }) => (
        <DataQueryToolResult
          name={name}
          running={status === "inProgress" || status === "executing"}
          parameters={parameters}
          rawResult={status === "complete" ? result : undefined}
        />
      ),
    },
    [agentId],
  );

  return null;
}

const InToolGroup = createContext(false);

export function ChatToolCallsView(props: CopilotChatToolCallsViewProps) {
  return <CopilotChatToolCallsView {...props} group={ToolCallGroup} />;
}

function ToolCallGroup({ calls, renderCall, isActive }: CopilotChatToolCallGroupProps) {
  const rows = calls.map((call) => <Fragment key={call.toolCall.id}>{renderCall(call)}</Fragment>);
  if (calls.length < 3) return <>{rows}</>;

  const failed = calls.filter(({ toolMessage }) => (
    toolMessage?.error || (typeof toolMessage?.content === "string" && isErrorResult(toolMessage.content, tryParse(toolMessage.content)))
  )).length;

  return (
    <details className={`group/tool my-1.5 min-w-0 ${toolSurface}`}>
      <summary className="flex min-h-10 cursor-pointer list-none items-center gap-2 rounded-lg px-3 py-1.5 text-sm font-medium text-zinc-800 hover:bg-zinc-100 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-600 sm:min-h-9 dark:text-zinc-100 dark:hover:bg-zinc-800 dark:focus-visible:outline-blue-400 [&::-webkit-details-marker]:hidden">
        <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className="size-3.5 shrink-0 text-zinc-600 dark:text-zinc-400">
          <path d="M3 4.5h10m-10 3.5h10m-10 3.5h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
        <span className="flex-1">{calls.length} tool calls</span>
        {isActive && <span className="text-xs text-blue-700 dark:text-blue-300">Running</span>}
        {failed > 0 && <span className="text-xs text-red-700 dark:text-red-300">{failed} failed</span>}
        <ChevronIcon className="group-open/tool:rotate-180" />
      </summary>
      <div className="divide-y divide-zinc-200 border-t border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
        <InToolGroup.Provider value={true}>{rows}</InToolGroup.Provider>
      </div>
    </details>
  );
}

const toolSurface = "rounded-lg border border-zinc-200 bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900";

function tryParse(value: unknown): unknown {
  if (value == null) return null;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function DataQueryToolResult(props: Parameters<typeof ToolCallRow>[0]) {
  const { rawResult } = props;
  const result = useMemo(() => parseChartResult(tryParse(rawResult)), [rawResult]);
  return result ? <QueryChartResult key={rawResult} result={result} /> : <ToolCallRow {...props} />;
}

function SavedDataQueryToolResult(props: Parameters<typeof ToolCallRow>[0] & { toolCallId: string }) {
  const result = useMemo(() => savedResultReference.safeParse(tryParse(props.rawResult)), [props.rawResult]);
  return result.success
    ? <SavedQueryResult key={result.data.result_id} result={result.data} toolCallId={props.toolCallId} />
    : <ToolCallRow {...props} />;
}

function isErrorResult(
  rawResult: string | undefined,
  parsed: unknown,
): boolean {
  if (!rawResult) return false;
  if (parsed && typeof parsed === "object" && parsed !== null) {
    return "error" in parsed || "exception" in parsed;
  }
  const lower = rawResult.toLowerCase();
  return (
    lower.startsWith("error") ||
    lower.startsWith("exception") ||
    lower.includes("traceback")
  );
}

function ToolCallRow({
  name,
  running,
  parameters,
  rawResult,
}: {
  name: string;
  running: boolean;
  parameters: unknown;
  rawResult?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const inGroup = useContext(InToolGroup);
  const detailsId = useId();

  // Memoized so the memoized ResultBody (and arg rows) never re-parse on
  // expand/copy re-renders — big results parse once on mount.
  const parsedResult = useMemo(
    () => (rawResult != null ? tryParse(rawResult) : null),
    [rawResult],
  );
  const error = useMemo(
    () => rawResult != null && isErrorResult(rawResult, parsedResult),
    [rawResult, parsedResult],
  );
  const paramsObj = useMemo(() => tryParse(parameters), [parameters]);
  const preview = useMemo(() => argPreview(parameters), [parameters]);
  const { argRows, argsJson, hasArgs } = useMemo(() => {
    const rows = toKeyValueRows(paramsObj);
    const json = rows === null ? prettyJson(paramsObj) : null;
    return {
      argRows: rows,
      argsJson: json,
      hasArgs: (rows !== null && rows.length > 0) || json !== null,
    };
  }, [paramsObj]);
  const hasResult = rawResult != null && rawResult !== "";
  const hasDetails = hasArgs || hasResult;
  const toolName = humanizeToolName(name);

  const handleCopy = async () => {
    if (!rawResult) return;
    try {
      await navigator.clipboard.writeText(rawResult);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard not available
    }
  };

  return (
    <div className={`min-w-0 ${inGroup ? "" : `my-1.5 ${toolSurface}`}`}>
      <button
        type="button"
        disabled={!hasDetails}
        onClick={() => setExpanded((e) => !e)}
        aria-expanded={hasDetails ? expanded : undefined}
        aria-controls={expanded && hasDetails ? detailsId : undefined}
        className={`flex min-h-10 w-full items-center gap-2 rounded-lg px-3 py-1.5 text-start focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-600 enabled:cursor-pointer enabled:hover:bg-zinc-100 sm:min-h-9 dark:focus-visible:outline-blue-400 dark:enabled:hover:bg-zinc-800 ${expanded ? "rounded-b-none" : ""}`}
      >
        <StatusIcon running={running} error={error} />
        <span className="flex min-w-0 flex-1 items-baseline gap-2">
          <span
            title={toolName}
            className={`min-w-0 text-sm font-medium ${expanded ? "wrap-anywhere" : "truncate"} ${
              error ? "text-red-700 dark:text-red-300" : "text-zinc-800 dark:text-zinc-100"
            }`}
          >
            {toolName}
          </span>
          {preview && !expanded && (
            <span dir="auto" className="hidden min-w-0 flex-1 truncate text-xs text-zinc-600 sm:block dark:text-zinc-400">
              {preview}
            </span>
          )}
        </span>
        {running && (
          <span className="shrink-0 text-xs font-medium text-blue-700 dark:text-blue-300">
            Running
          </span>
        )}
        {error && (
          <span className="shrink-0 text-xs font-medium text-red-700 dark:text-red-300">
            Failed
          </span>
        )}
        {!running && !error && hasResult && <span className="sr-only">Completed</span>}
        {hasDetails && <ChevronIcon open={expanded} />}
      </button>

      {expanded && hasDetails && (
        <div id={detailsId} className="space-y-3 border-t border-zinc-200 px-3 pt-2 pb-3 dark:border-zinc-800">
          {hasArgs && (
            <div>
              <p className="mb-1 text-xs font-medium text-zinc-700 dark:text-zinc-300">
                Arguments
              </p>
              <ToolDetailsPreview label="arguments">
                {argRows && argRows.length > 0 ? (
                  <dl className="space-y-1">
                    {argRows.map(([key, value]) => (
                      <div
                        key={key}
                        className="grid grid-cols-[minmax(80px,auto)_1fr] gap-x-3 text-xs"
                      >
                        <dt className="min-w-0 wrap-anywhere font-medium text-zinc-600 dark:text-zinc-400">
                          {key}
                        </dt>
                        <dd className="min-w-0 wrap-anywhere whitespace-pre-wrap font-mono text-zinc-600 dark:text-zinc-300">
                          {value}
                        </dd>
                      </div>
                    ))}
                  </dl>
                ) : (
                  <pre className="overflow-x-auto rounded bg-white p-2 font-mono text-xs text-zinc-600 ring-1 ring-zinc-200/60 dark:bg-zinc-900 dark:text-zinc-300 dark:ring-zinc-700/60">
                    {argsJson}
                  </pre>
                )}
              </ToolDetailsPreview>
            </div>
          )}

          {hasResult && (
            <div>
              <div className="mb-1 flex items-center justify-between">
                <p className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                  Result
                </p>
                <button
                  type="button"
                  onClick={handleCopy}
                  className="rounded p-1 text-zinc-600 hover:bg-zinc-200 focus-visible:outline-2 focus-visible:outline-blue-600 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:focus-visible:outline-blue-400"
                  title={copied ? "Copied result" : "Copy result"}
                  aria-label={copied ? "Copied result" : "Copy result"}
                >
                  {copied ? <CopiedIcon /> : <CopyIcon />}
                </button>
              </div>
              <MemoizedResultBody
                rawResult={rawResult}
                parsedResult={parsedResult}
                error={error}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

type ResultRender =
  | { kind: "error"; text: string }
  | { kind: "code"; text: string }
  | { kind: "table"; keys: string[]; rows: Record<string, unknown>[] }
  | { kind: "markdown"; text: string }
  | { kind: "json"; text: string }
  | { kind: "text"; text: string };

function decideResultRender(
  raw: string,
  parsed: unknown,
  error: boolean,
): ResultRender {
  // Some backends send JSON-escaped results (literal \n, no real newlines)
  // — decode before deciding how to render.
  const text = normalizeResultString(raw);
  if (error) return { kind: "error", text };
  if (parsed != null && typeof parsed === "object") {
    if (isArrayOfObjects(parsed)) {
      const rows = parsed as Record<string, unknown>[];
      const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))];
      if (keys.length > 0) return { kind: "table", keys, rows };
    }
    const json = prettyJson(parsed);
    if (json) return { kind: "json", text: json };
    return { kind: "code", text };
  }
  if (looksLikeMarkdown(text)) return { kind: "markdown", text };
  return { kind: "text", text };
}

function ResultBody({
  rawResult,
  parsedResult,
  error,
}: {
  rawResult: string;
  parsedResult: unknown;
  error: boolean;
}) {
  const render = decideResultRender(rawResult, parsedResult, error);
  return <ToolDetailsPreview label="result">{renderResultContent(render)}</ToolDetailsPreview>;
}

function ToolDetailsPreview({ label, children }: { label: "arguments" | "result"; children: ReactNode }) {
  const [showAll, setShowAll] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentsRef = useRef<HTMLDivElement>(null);
  const contentId = useId();

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const contents = contentsRef.current;
    if (!viewport || !contents || showAll) return;

    const measure = () => setOverflowing(viewport.scrollHeight > viewport.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    observer.observe(contents);
    return () => observer.disconnect();
  }, [showAll]);

  return (
    <>
      <div
        id={contentId}
        ref={viewportRef}
        className={showAll ? undefined : "relative max-h-60 overflow-clip"}
        onFocus={(event) => {
          if (overflowing && event.target.getBoundingClientRect().bottom > event.currentTarget.getBoundingClientRect().bottom) {
            setShowAll(true);
          }
        }}
      >
        <div ref={contentsRef} className="flow-root">{children}</div>
        {!showAll && overflowing && (
          <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-9 bg-linear-to-t from-zinc-50 dark:from-zinc-900" />
        )}
      </div>
      {overflowing && (
        <button
          type="button"
          aria-controls={contentId}
          aria-expanded={showAll}
          onClick={() => setShowAll((s) => !s)}
          className="mt-1 rounded px-1 py-1.5 text-xs font-medium text-blue-700 hover:underline focus-visible:outline-2 focus-visible:outline-blue-600 dark:text-blue-300 dark:focus-visible:outline-blue-400"
        >
          {showAll ? "Show less" : `Show full ${label}`}
        </button>
      )}
    </>
  );
}

// Props are referentially stable (memoized in ToolCallRow), so expand/copy
// clicks skip re-rendering the markdown/table subtree entirely.
const MemoizedResultBody = memo(ResultBody);

function renderResultContent(render: ResultRender) {
  switch (render.kind) {
    case "error":
      return (
        <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded bg-red-50 p-2 font-mono text-xs text-red-600 dark:bg-red-950/50 dark:text-red-400">
          {render.text}
        </pre>
      );
    case "code":
      return (
        <pre className="overflow-x-auto rounded bg-white p-2 font-mono text-xs text-zinc-600 ring-1 ring-zinc-200/60 dark:bg-zinc-900 dark:text-zinc-300 dark:ring-zinc-700/60">
          {render.text}
        </pre>
      );
    case "table":
      return <ResultTable keys={render.keys} rows={render.rows} />;
    case "markdown":
      return (
        <div className="min-w-0 overflow-x-auto wrap-anywhere text-sm leading-relaxed text-zinc-700 dark:text-zinc-300 [&_a]:text-blue-600 [&_a]:underline dark:[&_a]:text-blue-400 [&_code]:rounded [&_code]:bg-zinc-200/70 [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.8em] dark:[&_code]:bg-zinc-700/60 [&_h1]:mb-1 [&_h1]:mt-2 [&_h1]:text-base [&_h1]:font-semibold [&_h2]:mb-1 [&_h2]:mt-2 [&_h2]:text-sm [&_h2]:font-semibold [&_h3]:mb-1 [&_h3]:mt-1.5 [&_h3]:text-sm [&_h3]:font-medium [&_li]:my-0.5 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-1 [&_pre]:overflow-x-auto [&_pre]:rounded [&_pre]:bg-white [&_pre]:p-2 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:ring-1 [&_pre]:ring-zinc-200/60 dark:[&_pre]:bg-zinc-900 dark:[&_pre]:ring-zinc-700/60 [&_table]:w-full [&_table]:border-collapse [&_table]:text-left [&_table]:text-xs [&_td]:border-b [&_td]:border-zinc-100 [&_td]:px-2 [&_td]:py-1 [&_td]:align-top dark:[&_td]:border-zinc-800 [&_th]:border-b [&_th]:border-zinc-200 [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_th]:font-semibold dark:[&_th]:border-zinc-700 [&_ul]:list-disc [&_ul]:pl-5">
          <ReactMarkdown remarkPlugins={[remarkGfm]}>
            {render.text}
          </ReactMarkdown>
        </div>
      );
    case "json":
      return (
        <pre className="overflow-x-auto rounded bg-white p-2 font-mono text-xs text-zinc-600 ring-1 ring-zinc-200/60 dark:bg-zinc-900 dark:text-zinc-300 dark:ring-zinc-700/60">
          {render.text}
        </pre>
      );
    case "text":
      return (
        <div className="wrap-anywhere whitespace-pre-wrap font-mono text-xs text-zinc-600 dark:text-zinc-300">
          {render.text}
        </div>
      );
  }
}

function ResultTable({
  keys,
  rows,
}: {
  keys: string[];
  rows: Record<string, unknown>[];
}) {
  return (
    <div className="overflow-x-auto rounded bg-white ring-1 ring-zinc-200/60 dark:bg-zinc-900 dark:ring-zinc-700/60">
      <table className="w-full border-collapse text-left text-xs">
        <thead>
          <tr className="border-b border-zinc-200 dark:border-zinc-700">
            {keys.map((key) => (
              <th
                key={key}
                className="max-w-64 wrap-anywhere px-2.5 py-1.5 font-semibold text-zinc-600 dark:text-zinc-400"
              >
                {key}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr
              key={i}
              className="border-b border-zinc-100 last:border-0 dark:border-zinc-800"
            >
              {keys.map((key) => (
                <td
                  key={key}
                  className="min-w-16 max-w-64 wrap-anywhere px-2.5 py-1.5 align-top whitespace-pre-wrap text-zinc-600 sm:min-w-24 dark:text-zinc-300"
                >
                  {formatCell(row[key])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function formatCell(value: unknown): string {
  if (value == null) return "—";
  return prettyJson(value) ?? String(value);
}

function StatusIcon({ running, error }: { running: boolean; error: boolean }) {
  if (running) {
    return (
      <svg
        className="size-3.5 shrink-0 text-blue-700 motion-safe:animate-spin dark:text-blue-300"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
      >
        <circle
          cx="8"
          cy="8"
          r="6.5"
          stroke="currentColor"
          strokeWidth="2"
          className="opacity-20"
        />
        <path
          d="M8 1.5A6.5 6.5 0 0 1 14.5 8"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (error) {
    return (
      <svg
        className="size-3.5 shrink-0 text-red-700 dark:text-red-300"
        viewBox="0 0 16 16"
        fill="currentColor"
        aria-hidden="true"
      >
        <path
          fillRule="evenodd"
          d="M5.28 4.22a.75.75 0 0 0-1.06 1.06L6.94 8l-2.72 2.72a.75.75 0 1 0 1.06 1.06L8 9.06l2.72 2.72a.75.75 0 1 0 1.06-1.06L9.06 8l2.72-2.72a.75.75 0 0 0-1.06-1.06L8 6.94 5.28 4.22Z"
          clipRule="evenodd"
        />
      </svg>
    );
  }
  return (
    <svg
      className="size-3.5 shrink-0 text-green-700 dark:text-green-400"
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
    >
      <path
        fillRule="evenodd"
        d="M13.78 4.22a.75.75 0 0 1 0 1.06l-7.5 7.5a.75.75 0 0 1-1.06 0L2.22 10.78a.75.75 0 1 1 1.06-1.06L6 12.19l6.72-6.72a.75.75 0 0 1 1.06 0Z"
        clipRule="evenodd"
      />
    </svg>
  );
}

function ChevronIcon({ open, className = "" }: { open?: boolean; className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 16 16"
      fill="currentColor"
      className={`size-3.5 shrink-0 text-zinc-600 motion-safe:transition-transform dark:text-zinc-400 ${
        open ? "rotate-180" : ""
      } ${className}`}
      aria-hidden="true"
    >
      <path
        fillRule="evenodd"
        d="M4.22 6.22a.75.75 0 0 1 1.06 0L8 8.94l2.72-2.72a.75.75 0 1 1 1.06 1.06l-3.25 3.25a.75.75 0 0 1-1.06 0L4.22 7.28a.75.75 0 0 1 0-1.06Z"
        clipRule="evenodd"
      />
    </svg>
  );
}

function CopyIcon() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 16 16"
      fill="currentColor"
      className="h-3.5 w-3.5"
      aria-hidden="true"
    >
      <path d="M5.75 1a.75.75 0 0 0-.75.75V3H4a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2v-1h.25a.75.75 0 0 0 .75-.75v-7.5A.75.75 0 0 0 12.25 3H11V1.75a.75.75 0 0 0-.75-.75h-4.5ZM10 3H7V1.5h3V3ZM4 4.5h6a.5.5 0 0 1 .5.5v8a.5.5 0 0 1-.5.5H4a.5.5 0 0 1-.5-.5V5a.5.5 0 0 1 .5-.5Z" />
    </svg>
  );
}

function CopiedIcon() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 16 16"
      fill="currentColor"
      className="h-3.5 w-3.5 text-green-500"
      aria-hidden="true"
    >
      <path
        fillRule="evenodd"
        d="M13.78 4.22a.75.75 0 0 1 0 1.06l-7.5 7.5a.75.75 0 0 1-1.06 0L2.22 10.78a.75.75 0 1 1 1.06-1.06L6 12.19l6.72-6.72a.75.75 0 0 1 1.06 0Z"
        clipRule="evenodd"
      />
    </svg>
  );
}
