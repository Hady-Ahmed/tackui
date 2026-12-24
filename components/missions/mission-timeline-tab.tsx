"use client";

import { memo } from "react";
import type { PublicMissionEvent } from "@/lib/missions/public";
import { formatRelativeTime } from "./mission-display";
import {
  formatEventPayload,
  groupTimeline,
  missionEventLabel,
  missionEventSummary,
  missionEventToneClass,
} from "./mission-event-display";

export type TimelineLoadState = "idle" | "loading" | "ready" | "error";

/**
 * Timeline tab. Rows are newest first and grouped by cycle; payloads are
 * disclosed behind `<details>` after the helper's key redaction and size cap.
 */
export function MissionTimelineTab({
  events,
  state,
  hasOlder,
  loadingOlder = false,
  olderError = false,
  onLoadOlder,
  onRetry,
}: {
  events: PublicMissionEvent[];
  state: TimelineLoadState;
  hasOlder: boolean;
  loadingOlder?: boolean;
  olderError?: boolean;
  onLoadOlder?: () => void;
  onRetry: () => void;
}) {
  if (state === "error" && events.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
        <p className="text-sm text-red-600 dark:text-red-400">
          Couldn&apos;t load the timeline.
        </p>
        <button
          type="button"
          onClick={onRetry}
          className="rounded-lg border border-zinc-300 px-4 py-1.5 text-sm font-medium text-zinc-700 dark:border-zinc-700 dark:text-zinc-200"
        >
          Retry
        </button>
      </div>
    );
  }

  if (state === "idle" || state === "loading" || events.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center text-sm text-zinc-400">
        {state === "idle" || state === "loading"
          ? "Loading timeline…"
          : "No activity recorded yet."}
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
      <div className="space-y-5">
        {groupTimeline(events).map((group, groupIndex) => (
          <section key={`${group.cycleId ?? "mission"}-${groupIndex}`}>
            <h2 className="mb-2 text-[10px] font-semibold uppercase tracking-wide text-zinc-400">
              {group.label}
            </h2>
            <ul className="space-y-1.5">
              {group.entries.map(({ event, calls }) => (
                <TimelineRow key={event.id} event={event} calls={calls} />
              ))}
            </ul>
          </section>
        ))}
      </div>
      <p className="mt-4 text-[11px] text-zinc-400">
        Secrets are redacted and long payloads are truncated.
      </p>
      {hasOlder && onLoadOlder && (
        <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
          {olderError && (
            <p role="alert" className="text-xs text-red-600 dark:text-red-400">
              Couldn&apos;t load older events.
            </p>
          )}
          <button
            type="button"
            onClick={onLoadOlder}
            disabled={loadingOlder}
            className="rounded-lg border border-zinc-300 px-3 py-1.5 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-900"
          >
            {loadingOlder
              ? "Loading older events…"
              : olderError
                ? "Try again"
                : "Load older events"}
          </button>
        </div>
      )}
    </div>
  );
}

const TimelineRow = memo(function TimelineRow({
  event,
  calls,
}: {
  event: PublicMissionEvent;
  calls?: PublicMissionEvent[];
}) {
  const labelEvent = calls?.at(-1) ?? event;
  const isTool = event.type === "tool_call" || event.type === "tool_result";
  const summary = isTool ? null : missionEventSummary(event);
  const expandable = calls !== undefined || Object.keys(event.payload).length > 0;
  const accepted = event.type === "approval_resolved" ? event.payload.accepted : null;
  const approvalTone = accepted === true
    ? { dot: "bg-emerald-500", text: "text-emerald-700 dark:text-emerald-300" }
    : accepted === false
      ? { dot: "bg-red-500", text: "text-red-700 dark:text-red-300" }
      : null;
  const heading = (
    <>
      <span
        className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${approvalTone?.dot ?? missionEventToneClass(event.type)}`}
        aria-hidden="true"
      />
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-baseline gap-x-2">
          <span className={`text-sm font-medium wrap-anywhere ${approvalTone?.text ?? "text-zinc-700 dark:text-zinc-200"}`}>
            {missionEventLabel(labelEvent.type, labelEvent.payload)}
          </span>
          {approvalTone && summary && (
            <span className="text-xs text-zinc-600 wrap-anywhere dark:text-zinc-300">{summary}</span>
          )}
          {calls && (
            <span className="rounded-full bg-sky-50 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 dark:bg-sky-950 dark:text-sky-300">
              Result
            </span>
          )}
          <span className="text-[10px] text-zinc-400">
            {formatRelativeTime(event.createdAt)}
          </span>
        </span>
        {summary && !approvalTone && (
          <span className="mt-0.5 block break-words text-xs text-zinc-500 dark:text-zinc-400">
            {summary}
          </span>
        )}
      </span>
    </>
  );

  if (!expandable) {
    return <li className="flex items-start gap-2">{heading}</li>;
  }

  return (
    <li>
      <details className="group rounded-lg border border-transparent open:border-zinc-200 open:bg-white dark:open:border-zinc-800 dark:open:bg-zinc-900">
        <summary className="flex cursor-pointer list-none items-start gap-2 rounded-lg px-1 py-1 hover:bg-zinc-50 dark:hover:bg-zinc-900">
          {heading}
          <span
            aria-hidden="true"
            className="mt-0.5 text-[10px] text-zinc-400 group-open:rotate-90"
          >
            ▶
          </span>
        </summary>
        {calls?.map((call) => <TimelinePayload key={call.id} event={call} label="Tool call" />)}
        <TimelinePayload event={event} label={calls ? "Tool result" : undefined} />
      </details>
    </li>
  );
});

function TimelinePayload({ event, label }: { event: PublicMissionEvent; label?: string }) {
  return (
    <div className="border-t border-zinc-100 px-3 py-2 dark:border-zinc-800">
      {label && (
        <p className="mb-1 flex flex-wrap items-baseline gap-2 text-xs font-medium text-zinc-600 dark:text-zinc-300">
          {label}
          <time dateTime={event.createdAt} className="text-[10px] font-normal text-zinc-400">
            {formatRelativeTime(event.createdAt)}
          </time>
        </p>
      )}
      <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-zinc-600 dark:text-zinc-300">
        {formatEventPayload(event)}
      </pre>
    </div>
  );
}
