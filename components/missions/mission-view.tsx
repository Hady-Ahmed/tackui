"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { PublicAgent } from "@/lib/agents/agents.config";
import type {
  MissionDetailResponse,
  PublicMission,
  PublicMissionMessage,
} from "@/lib/missions/public";
import { TERMINAL_MISSION_STATUSES } from "@/lib/missions/types";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
  formatNextWake,
  formatRelativeTime,
  missionActivity,
  missionAgent,
  missionMessageLabel,
  missionStatusDotClass,
  missionStatusLabel,
  missionStatusPillClass,
} from "./mission-display";
import {
  hasCoarsePointer,
  isMobileNewlineEnter,
} from "@/lib/ui/pointer";

const POLL_MS = 2000;
/** A stalled request must not hold the in-flight guard forever (mobile
 *  network handoff, hung socket). Aborting rejects the fetch, the `finally`
 *  clears the guard, and the next tick retries. */
const POLL_TIMEOUT_MS = 10_000;
const TRANSPORT_ERROR = "Couldn't reach the server — please try again.";

function pollTimeoutSignal(): AbortSignal | undefined {
  return typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(POLL_TIMEOUT_MS)
    : undefined;
}

function serverError(body: unknown, fallback: string): string {
  if (body && typeof body === "object" && "error" in body) {
    const message = String((body as { error: unknown }).error);
    if (message) return message;
  }
  return fallback;
}

function mergeMessages(
  previous: PublicMissionMessage[],
  incoming: PublicMissionMessage[],
): PublicMissionMessage[] {
  const byId = new Map(previous.map((message) => [message.id, message]));
  for (const message of incoming) byId.set(message.id, message);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

function detailError(status: number): string {
  if (status === 401) return "Your session expired — reload the page.";
  if (status === 404) return "Mission not found.";
  if (status === 503) return "Missions aren't configured on this deployment.";
  return "Couldn't load the mission.";
}

function reportSummary(
  cycle: MissionDetailResponse["latestReport"],
): { summary: string; nextStep: string | null } | null {
  const report = cycle?.report;
  if (!report || typeof report !== "object") return null;
  const value = report as Record<string, unknown>;
  if (typeof value.summary !== "string" || !value.summary.trim()) return null;
  return {
    summary: value.summary,
    nextStep:
      typeof value.next_step === "string" && value.next_step.trim()
        ? value.next_step
        : null,
  };
}

/**
 * A mission's live view. One combined poll drives the header and the chat
 * tab: `GET /api/missions/:id?include=messages&messagesAfter=<seq>` every
 * two seconds while the mission is active. Messages are merged by id and the
 * cursor only moves forward, so a slow response can never duplicate or
 * rewind the thread; the worker's report is reflected in the header's
 * latest-report card without opening the message list. Timeline events join
 * this poll when the Timeline tab lands (PR 5).
 */
export function MissionView({
  missionId,
  agents,
  onMissionChanged,
}: {
  missionId: string;
  agents: PublicAgent[];
  onMissionChanged: (mission: PublicMission) => void;
}) {
  const [detail, setDetail] = useState<MissionDetailResponse | null>(null);
  const [messages, setMessages] = useState<PublicMissionMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [draft, setDraft] = useState("");
  const [interrupt, setInterrupt] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);

  const messageCursor = useRef(0);
  const pollInFlight = useRef(false);
  const bottomRef = useRef<HTMLDivElement>(null);

  const applyPoll = useCallback((payload: MissionDetailResponse) => {
    setDetail((previous) => {
      if (!previous) return payload;
      // A response that started before a control action can land after the
      // action's newer state. `updatedAt` is the server's ordering key, so a
      // stale poll must never rewind the header (e.g. completed → running).
      const previousAt = Date.parse(previous.mission.updatedAt);
      const incomingAt = Date.parse(payload.mission.updatedAt);
      if (
        !Number.isNaN(previousAt) &&
        !Number.isNaN(incomingAt) &&
        incomingAt < previousAt
      ) {
        return previous;
      }
      return {
        ...previous,
        ...payload,
        // A poll without `include` intentionally omits these; never let it
        // erase the history the tab already has.
        messages: payload.messages ?? previous.messages,
        messagesCursor: payload.messagesCursor ?? previous.messagesCursor,
      };
    });
    if (payload.messages) {
      setMessages((previous) => mergeMessages(previous, payload.messages ?? []));
      if (payload.messagesCursor !== undefined) {
        messageCursor.current = Math.max(
          messageCursor.current,
          payload.messagesCursor,
        );
      }
    }
  }, []);

  const refreshDetail = useCallback(async () => {
    try {
      const res = await fetch(`/api/missions/${missionId}`);
      if (!res.ok) return;
      const body = (await res.json()) as MissionDetailResponse;
      applyPoll(body);
      onMissionChanged(body.mission);
    } catch {
      // A refresh failure is transient — the poll retries.
    }
  }, [applyPoll, missionId, onMissionChanged]);

  // Initial load. The combined response carries the newest page of messages,
  // so the first render needs no second request.
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      setLoadError(null);
      try {
        const res = await fetch(`/api/missions/${missionId}?include=messages`);
        const body: unknown = await res.json().catch(() => null);
        if (!res.ok) {
          if (cancelled) return;
          setLoadError(serverError(body, detailError(res.status)));
          return;
        }
        if (cancelled) return;
        const payload = body as MissionDetailResponse;
        messageCursor.current = 0;
        applyPoll(payload);
        if (payload.mission.needsAttention) {
          // Opening the mission is the "seen" action; use the explicit call
          // (not the detail GET) so polling can never clear the badge.
          void fetch(`/api/missions/${missionId}/seen`, { method: "POST" })
            .then(async (seen) => {
              if (!seen.ok) return null;
              return (await seen.json()) as { mission?: PublicMission };
            })
            .then((seen) => {
              if (cancelled || !seen?.mission) return;
              setDetail((previous) =>
                previous
                  ? {
                      ...previous,
                      mission: { ...previous.mission, ...seen.mission },
                    }
                  : previous,
              );
              onMissionChanged(seen.mission);
            })
            .catch(() => {});
        }
      } catch {
        if (!cancelled) setLoadError(TRANSPORT_ERROR);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [applyPoll, missionId, onMissionChanged]);

  const status = detail?.mission.status ?? null;
  const polling =
    status === "queued" || status === "running" || status === "waiting";

  // One poll for the whole screen. `document.hidden` pauses the timer (a
  // background tab is not a reader); becoming visible polls immediately so
  // the user never lands on stale state.
  useEffect(() => {
    if (!polling) return;
    let cancelled = false;
    const run = async () => {
      if (document.hidden || pollInFlight.current) return;
      pollInFlight.current = true;
      try {
        const res = await fetch(
          `/api/missions/${missionId}?include=messages&messagesAfter=${messageCursor.current}`,
          { signal: pollTimeoutSignal() },
        );
        if (cancelled) return;
        if (!res.ok) {
          // A mission deleted or revoked in another tab must stop the timer
          // instead of spinning behind a stale header forever.
          if (
            res.status === 401 ||
            res.status === 404 ||
            res.status === 503
          ) {
            const body: unknown = await res.json().catch(() => null);
            if (cancelled) return;
            setLoadError(serverError(body, detailError(res.status)));
            setDetail(null);
          }
          return;
        }
        const body = (await res.json()) as MissionDetailResponse;
        if (!cancelled) applyPoll(body);
      } catch {
        // Transient network failure: the next tick retries.
      } finally {
        pollInFlight.current = false;
      }
    };
    const timer = window.setInterval(() => void run(), POLL_MS);
    const onVisibility = () => {
      if (!document.hidden) void run();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      pollInFlight.current = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [applyPoll, missionId, polling]);

  useEffect(() => {
    if (typeof bottomRef.current?.scrollIntoView === "function") {
      bottomRef.current.scrollIntoView({ block: "end" });
    }
  }, [messages.length]);

  const control = useCallback(
    async (action: string) => {
      if (busy) return;
      setBusy(action);
      setActionError(null);
      try {
        const res = await fetch(`/api/missions/${missionId}/${action}`, {
          method: "POST",
        });
        const body: unknown = await res.json().catch(() => null);
        if (!res.ok) {
          setActionError(
            serverError(
              body,
              res.status === 429
                ? "Too many changes — wait a moment and try again."
                : "Couldn't update the mission.",
            ),
          );
          return;
        }
        const mission =
          body && typeof body === "object" && "mission" in body
            ? (body as { mission?: PublicMission }).mission
            : undefined;
        if (mission) onMissionChanged(mission);
        await refreshDetail();
      } catch {
        setActionError(TRANSPORT_ERROR);
      } finally {
        setBusy(null);
      }
    },
    [busy, missionId, onMissionChanged, refreshDetail],
  );

  const send = useCallback(async () => {
    if (sending || !detail) return;
    const statusNow = detail.mission.status;
    const message = draft.trim();
    if (statusNow === "failed" || statusNow === "cancelled") return;
    const reopening = statusNow === "completed";
    if (!reopening && !message) return;

    setSending(true);
    setActionError(null);
    try {
      const res = await fetch(
        `/api/missions/${missionId}/${reopening ? "reopen" : "steer"}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            reopening
              ? message
                ? { message }
                : {}
              : { message, interrupt },
          ),
        },
      );
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        setActionError(
          serverError(
            body,
            res.status === 429
              ? "Too many messages — wait a moment and try again."
              : "Couldn't send the message.",
          ),
        );
        return;
      }
      const mission =
        body && typeof body === "object" && "mission" in body
          ? (body as { mission?: PublicMission }).mission
          : undefined;
      setDraft("");
      setInterrupt(false);
      if (mission) onMissionChanged(mission);
      await refreshDetail();
    } catch {
      setActionError(TRANSPORT_ERROR);
    } finally {
      setSending(false);
    }
  }, [detail, draft, interrupt, missionId, onMissionChanged, refreshDetail, sending]);

  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-zinc-400">
        Loading mission…
      </div>
    );
  }

  if (loadError || !detail) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {loadError ?? "Couldn't load the mission."}
        </p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="rounded-lg border border-zinc-300 px-4 py-1.5 text-sm font-medium text-zinc-700 dark:border-zinc-700 dark:text-zinc-200"
        >
          Reload
        </button>
      </div>
    );
  }

  const mission = detail.mission;
  const agent = missionAgent(agents, mission.agentId);
  const report = reportSummary(detail.latestReport);
  const active = !TERMINAL_MISSION_STATUSES.includes(mission.status);
  const canPause =
    mission.status === "queued" ||
    mission.status === "running" ||
    mission.status === "waiting" ||
    mission.status === "blocked";
  const canResume = mission.status === "paused";
  const canStop = active;
  const canReopen = mission.status === "completed";
  const canRetry = mission.status === "failed";
  const composerDisabled =
    sending || mission.status === "failed" || mission.status === "cancelled";
  const sendDisabled =
    composerDisabled ||
    (mission.status === "completed" ? false : draft.trim().length === 0);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="shrink-0 border-b border-zinc-200 bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-950">
        <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="truncate text-base font-semibold text-zinc-900 dark:text-zinc-50">
                {mission.title}
              </h1>
              <span
                className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${missionStatusPillClass(mission.status)}`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${missionStatusDotClass(mission.status)}`}
                  aria-hidden="true"
                />
                {missionStatusLabel(mission.status)}
              </span>
            </div>
            <p className="mt-0.5 truncate text-sm text-zinc-500 dark:text-zinc-400">
              {agent ? agent.name : "Unknown agent"}
              <span className="mx-1.5 text-zinc-300 dark:text-zinc-600">·</span>
              {missionActivity(mission)}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {canPause && (
              <button
                type="button"
                onClick={() => void control("pause")}
                disabled={busy !== null}
                className="rounded-lg border border-zinc-300 px-2.5 py-1 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-900"
              >
                {busy === "pause" ? "Pausing…" : "Pause"}
              </button>
            )}
            {canResume && (
              <button
                type="button"
                onClick={() => void control("resume")}
                disabled={busy !== null}
                className="rounded-lg bg-blue-600 px-2.5 py-1 text-xs font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
              >
                {busy === "resume" ? "Resuming…" : "Resume"}
              </button>
            )}
            {canReopen && (
              <button
                type="button"
                onClick={() => void control("reopen")}
                disabled={busy !== null}
                className="rounded-lg bg-blue-600 px-2.5 py-1 text-xs font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
              >
                {busy === "reopen" ? "Reopening…" : "Reopen"}
              </button>
            )}
            {canRetry && (
              <button
                type="button"
                onClick={() => void control("retry")}
                disabled={busy !== null}
                className="rounded-lg bg-blue-600 px-2.5 py-1 text-xs font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
              >
                {busy === "retry" ? "Retrying…" : "Retry"}
              </button>
            )}
            {canStop && (
              <button
                type="button"
                onClick={() => setConfirmStop(true)}
                disabled={busy !== null}
                className="rounded-lg border border-red-200 px-2.5 py-1 text-xs font-medium text-red-600 transition-colors hover:bg-red-50 disabled:opacity-50 dark:border-red-900 dark:text-red-400 dark:hover:bg-red-950"
              >
                {busy === "stop" ? "Stopping…" : "Stop"}
              </button>
            )}
          </div>
        </div>

        <dl className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-zinc-500 dark:text-zinc-400">
          <div className="flex gap-1">
            <dt>Budget</dt>
            <dd className="font-medium text-zinc-700 dark:text-zinc-200">
              {mission.cyclesUsed} / {mission.maxCycles}
            </dd>
          </div>
          <div className="flex gap-1">
            <dt>Next wake</dt>
            <dd className="font-medium text-zinc-700 dark:text-zinc-200">
              {formatNextWake(mission)}
            </dd>
          </div>
          <div className="flex gap-1">
            <dt>Last update</dt>
            <dd>{formatRelativeTime(mission.lastActivityAt)}</dd>
          </div>
          {mission.lastReportAt && (
            <div className="flex gap-1">
              <dt>Last report</dt>
              <dd>{formatRelativeTime(mission.lastReportAt)}</dd>
            </div>
          )}
        </dl>

        {report && (
          <div className="mt-2 rounded-lg bg-zinc-50 px-3 py-2 text-xs text-zinc-600 dark:bg-zinc-900 dark:text-zinc-300">
            <p className="font-medium text-zinc-700 dark:text-zinc-200">
              Latest report
            </p>
            <p className="mt-0.5 whitespace-pre-wrap">{report.summary}</p>
            {report.nextStep && (
              <p className="mt-0.5 text-zinc-500 dark:text-zinc-400">
                Next: {report.nextStep}
              </p>
            )}
          </div>
        )}

        {mission.status === "blocked" && (
          <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
            This mission is waiting on you. The agent&apos;s question is in the
            chat below.
          </div>
        )}
        {actionError && (
          <p
            role="alert"
            className="mt-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600 dark:bg-red-950 dark:text-red-400"
          >
            {actionError}
          </p>
        )}
      </header>

      <div className="flex min-h-0 flex-1 flex-col bg-zinc-50 dark:bg-black">
        <div className="flex-1 space-y-2 overflow-y-auto px-4 py-3">
          {messages.length === 0 ? (
            <p className="py-8 text-center text-sm text-zinc-400">
              No messages yet. The agent will write here when its first cycle
              runs.
            </p>
          ) : (
            messages.map((message) => (
              <MissionMessageBubble key={message.id} message={message} />
            ))
          )}
          <div ref={bottomRef} />
        </div>

        <div className="shrink-0 border-t border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-950">
          {mission.status === "failed" || mission.status === "cancelled" ? (
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              {mission.status === "failed"
                ? "This mission stopped after an error. Retry it to keep working."
                : "This mission was stopped. Start a new one to keep working."}
            </p>
          ) : (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void send();
              }}
            >
              <div className="flex items-end gap-2">
                <textarea
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" || event.shiftKey) return;
                    if (
                      event.nativeEvent.isComposing ||
                      event.keyCode === 229
                    ) {
                      return;
                    }
                    // Same pointer contract as the chat composer: on a
                    // coarse pointer Enter writes a newline, on a fine
                    // pointer it sends.
                    if (!isMobileNewlineEnter(event, hasCoarsePointer())) {
                      event.preventDefault();
                      void send();
                    }
                  }}
                  rows={1}
                  maxLength={20_000}
                  placeholder={
                    mission.status === "completed"
                      ? "Reply to reopen this mission…"
                      : mission.status === "blocked"
                        ? "Add context for the agent…"
                        : "Steer the mission — sent with its next cycle…"
                  }
                  aria-label="Message the mission"
                  className="max-h-40 min-h-[38px] flex-1 resize-y rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                />
                <button
                  type="submit"
                  disabled={sendDisabled}
                  className="rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
                >
                  {sending
                    ? "Sending…"
                    : mission.status === "completed"
                      ? draft.trim()
                        ? "Send & reopen"
                        : "Reopen"
                      : "Send"}
                </button>
              </div>
              <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-400">
                <span>
                  {mission.status === "running"
                    ? "Queued for the next cycle. Interrupt to apply it now."
                    : mission.status === "completed"
                      ? "Sending a reply reopens the mission and queues it for a new cycle."
                      : "Messages are picked up at the next cycle."}
                </span>
                {mission.status === "running" && (
                  <label className="flex items-center gap-1.5 text-zinc-500 dark:text-zinc-400">
                    <input
                      type="checkbox"
                      checked={interrupt}
                      onChange={(event) => setInterrupt(event.target.checked)}
                    />
                    Interrupt now
                  </label>
                )}
              </div>
            </form>
          )}
        </div>
      </div>

      {confirmStop && (
        <ConfirmDialog
          label={`Stop mission "${mission.title}"`}
          message="Stop this mission? The agent stops working immediately and the mission cannot be resumed. This cannot be undone."
          confirmLabel="Stop mission"
          confirmingLabel="Stopping…"
          busy={busy === "stop"}
          onConfirm={() => {
            setConfirmStop(false);
            void control("stop");
          }}
          onCancel={() => setConfirmStop(false)}
        />
      )}
    </div>
  );
}

function MissionMessageBubble({ message }: { message: PublicMissionMessage }) {
  const label = missionMessageLabel(message.kind);
  if (message.role === "system") {
    return (
      <div className="flex justify-center">
        <p className="max-w-[90%] rounded-full bg-zinc-200/70 px-3 py-1 text-center text-[11px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400">
          {message.content}
        </p>
      </div>
    );
  }
  const mine = message.role === "user";
  return (
    <div className={`flex ${mine ? "justify-end" : "justify-start"}`}>
      <div
        className={`max-w-[85%] rounded-2xl px-3 py-2 text-sm ${
          mine
            ? "rounded-br-sm bg-blue-600 text-white"
            : "rounded-bl-sm border border-zinc-200 bg-white text-zinc-800 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100"
        }`}
      >
        {label && (
          <p
            className={`mb-0.5 text-[10px] font-medium uppercase tracking-wide ${
              mine ? "text-blue-100" : "text-zinc-400"
            }`}
          >
            {label}
          </p>
        )}
        <p className="whitespace-pre-wrap break-words">{message.content}</p>
      </div>
    </div>
  );
}
