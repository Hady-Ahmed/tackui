"use client";

import type { PublicMissionEvent } from "@/lib/missions/public";
import { formatRelativeTime } from "./mission-display";
import {
  formatEventPayload,
  groupTimeline,
  missionEventLabel,
  missionEventSummary,
  missionEventToneClass,
  timelineToolName,
  timelineToolRecords,
  timelineToolResult,
  type TimelineTool,
} from "./mission-event-display";

export type TimelineLoadState = "idle" | "loading" | "ready" | "error";

/**
 * Timeline shows the latest cycle first and the sequence within each cycle
 * in journal order. Technical details preserve the redacted source records.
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
      <div className="mx-auto max-w-3xl space-y-6">
        {groupTimeline(events).map((group) => (
          <section key={group.cycleId ?? group.entries[0]?.event.id ?? group.technical[0]?.id} className="space-y-2">
            <h2 className="text-sm font-semibold text-zinc-800 dark:text-zinc-100">
              {group.label}
            </h2>
            {group.entries.length > 0 && (
              <ol className="ml-1 space-y-3 border-l border-zinc-200 pl-4 dark:border-zinc-800">
                {group.entries.map(({ event, tool }) => tool
                  ? <ToolRow key={event.id} event={event} tool={tool} />
                  : <TimelineRow key={event.id} event={event} />)}
              </ol>
            )}
            {group.technical.length > 0 && (
              <div className="pl-5">
                <TechnicalDetails events={group.technical} label="Technical details for this session" />
              </div>
            )}
          </section>
        ))}
        <p className="text-xs text-zinc-500 dark:text-zinc-400">
          Secrets are redacted and long payloads are truncated.
        </p>
      </div>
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

function TimelineRow({ event }: { event: PublicMissionEvent }) {
  const accepted = event.type === "approval_resolved" ? event.payload.accepted : null;
  const outcome = approvalOutcome(accepted);
  const summary = event.type === "tool_result" ? timelineToolResult(event) : missionEventSummary(event);
  return (
    <li className="relative">
      <TimelineDot tone={outcome?.dot ?? missionEventToneClass(event.type)} />
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className={`text-sm font-medium wrap-anywhere ${outcome?.text ?? "text-zinc-800 dark:text-zinc-200"}`}>
          {missionEventLabel(event.type, event.payload)}
        </span>
        {outcome && summary && (
          <span className="text-xs text-zinc-600 wrap-anywhere dark:text-zinc-300">{summary}</span>
        )}
        <TimelineTime event={event} />
      </div>
      {summary && !outcome && (
        <p className="mt-0.5 text-xs text-zinc-600 wrap-anywhere dark:text-zinc-300">{summary}</p>
      )}
      {Object.keys(event.payload).length > 0 && <TechnicalDetails events={[event]} />}
    </li>
  );
}

function ToolRow({ event, tool }: { event: PublicMissionEvent; tool: TimelineTool }) {
  const decision = tool.approvals.findLast((entry) => entry.type === "approval_resolved");
  const approval = approvalOutcome(decision?.payload.accepted);
  const result = tool.result && (timelineToolResult(tool.result) ?? "Result recorded");
  return (
    <li className="relative">
      <TimelineDot tone={approval?.dot ?? "bg-sky-500"} />
      <div className="space-y-1 rounded-lg border border-zinc-200 bg-white px-3 py-2.5 dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="text-sm font-medium text-zinc-800 wrap-anywhere dark:text-zinc-200">
            {timelineToolName(event)}
          </span>
          {(approval || tool.approvals.length > 0) && (
            <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${approval?.pill ?? "bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-300"}`}>
              {approval?.label ?? "Approval requested"}
            </span>
          )}
          <TimelineTime event={event} />
        </div>
        {result && <p className="text-sm text-zinc-600 wrap-anywhere dark:text-zinc-300">{result}</p>}
        <TechnicalDetails events={timelineToolRecords(tool)} />
      </div>
    </li>
  );
}

function approvalOutcome(accepted: unknown) {
  if (accepted === true) {
    return {
      label: "Approved", dot: "bg-emerald-500", text: "text-emerald-700 dark:text-emerald-300",
      pill: "bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
    };
  }
  if (accepted === false) {
    return {
      label: "Denied", dot: "bg-red-500", text: "text-red-700 dark:text-red-300",
      pill: "bg-red-50 text-red-800 dark:bg-red-950 dark:text-red-300",
    };
  }
  return null;
}

function TimelineDot({ tone }: { tone: string }) {
  return <span aria-hidden="true" className={`absolute top-2 -left-5 h-2 w-2 rounded-full ring-2 ring-zinc-50 dark:ring-black ${tone}`} />;
}

function TimelineTime({ event }: { event: PublicMissionEvent }) {
  return (
    <time dateTime={event.createdAt} className="text-xs text-zinc-500 dark:text-zinc-400">
      {formatRelativeTime(event.createdAt)}
    </time>
  );
}

function TechnicalDetails({ events, label = "Technical details" }: {
  events: PublicMissionEvent[];
  label?: string;
}) {
  return (
    <details className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">
      <summary className="w-fit cursor-pointer rounded px-1 py-1 hover:bg-zinc-100 dark:hover:bg-zinc-800">
        {label}
      </summary>
      <ol className="mt-1 divide-y divide-zinc-200 rounded-md bg-zinc-50 px-2 dark:divide-zinc-800 dark:bg-zinc-950">
        {events.map((event) => (
          <li key={event.id} className="space-y-1 py-2">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <span className="font-mono text-[10px] wrap-anywhere">{event.type}</span>
              <TimelineTime event={event} />
            </div>
            <pre className="max-h-80 overflow-auto font-mono text-[11px] whitespace-pre-wrap wrap-anywhere">
              {formatEventPayload(event)}
            </pre>
          </li>
        ))}
      </ol>
    </details>
  );
}
