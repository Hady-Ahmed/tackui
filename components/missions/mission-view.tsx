"use client";

import type { MissionSetupDraft } from "./mission-setup";
import { useCallback, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type {
  MissionDetailResponse,
  PublicMission,
  PublicMissionBlocker,
  PublicMissionEvent,
  PublicMissionMessage,
} from "@/lib/missions/public";
import { TERMINAL_MISSION_STATUSES } from "@/lib/missions/types";
import { MISSION_LIFETIME_BUDGET_CAP } from "@/lib/missions/limits";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { BudgetTopUpDialog } from "./budget-top-up-dialog";
import { MissionBlockerCard } from "./blocker-card";
import { mergeEvents, mergeMessages } from "./mission-merge";
import { MissionArtifactsTab } from "./mission-artifacts-tab";
import type { MissionSchedule } from "@/lib/missions/schemas";
import { formatMissionScheduleTime } from "@/lib/missions/wake";
import { MissionPlanTab } from "./mission-plan-tab";
import {
  MissionTimelineTab,
  type TimelineLoadState,
} from "./mission-timeline-tab";
import {
  missionEventLabel,
  missionEventSummary,
  missionEventToneClass,
} from "./mission-event-display";
import {
  formatNextWake,
  formatRelativeTime,
  missionActivity,
  missionMessageLabel,
  missionStatusDotClass,
  missionStatusLabel,
  missionStatusPillClass,
  missionTaskCounts,
  pausedBannerText,
  shouldOfferBudgetTopUp,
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
/** 3× the worker's 30 s lease heartbeat. */
const HEARTBEAT_STALE_MS = 90_000;
const TIMELINE_PAGE_SIZE = 200;
const MESSAGES_PAGE_SIZE = 50;
const REQUEST_TIMEOUT_MS = 15_000;
const TRANSPORT_ERROR = "Couldn't reach the server — please try again.";

const MESSAGE_MARKDOWN_CLASS =
  "break-words [&_a]:underline [&_code]:rounded [&_code]:bg-black/10 [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.85em] [&_h1]:mb-1 [&_h1]:mt-2 [&_h1]:text-base [&_h1]:font-semibold [&_h2]:mb-1 [&_h2]:mt-2 [&_h2]:text-sm [&_h2]:font-semibold [&_h3]:mb-1 [&_h3]:mt-1.5 [&_h3]:text-sm [&_h3]:font-medium [&_li]:my-0.5 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-1 first:[&_p]:mt-0 last:[&_p]:mb-0 [&_pre]:overflow-x-auto [&_pre]:rounded [&_pre]:bg-black/5 [&_pre]:p-2 [&_pre]:font-mono [&_pre]:text-xs [&_table]:w-full [&_table]:border-collapse [&_table]:text-left [&_table]:text-xs [&_td]:border-b [&_td]:border-zinc-200 [&_td]:px-2 [&_td]:py-1 [&_th]:border-b [&_th]:border-zinc-300 [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_th]:font-semibold [&_ul]:list-disc [&_ul]:pl-5";
const MESSAGE_MARKDOWN_CLASS_DARK =
  "dark:[&_code]:bg-white/15 dark:[&_pre]:bg-white/10 dark:[&_td]:border-zinc-700 dark:[&_th]:border-zinc-600";

type MissionTab = "chat" | "plan" | "artifacts" | "timeline";

const TABS: Array<{ id: MissionTab; label: string }> = [
  { id: "chat", label: "Chat" },
  { id: "plan", label: "Plan" },
  { id: "artifacts", label: "Artifacts" },
  { id: "timeline", label: "Timeline" },
];

function pollTimeoutSignal(): AbortSignal | undefined {
  return typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(POLL_TIMEOUT_MS)
    : undefined;
}

function requestTimeoutSignal(): AbortSignal | undefined {
  return typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    : undefined;
}

function serverError(body: unknown, fallback: string): string {
  if (body && typeof body === "object" && "error" in body) {
    const message = String((body as { error: unknown }).error);
    if (message) return message;
  }
  return fallback;
}

function detailError(status: number): string {
  if (status === 401) return "Your session expired — reload the page.";
  if (status === 404) return "Mission not found.";
  if (status === 503) return "Missions aren't configured on this deployment.";
  return "Couldn't load the mission.";
}

/** Artifact ids the latest report linked to its cycle (display only). */
function reportArtifactIds(
  cycle: MissionDetailResponse["latestReport"],
): string[] {
  const report = cycle?.report;
  if (!report || typeof report !== "object") return [];
  const value = (report as Record<string, unknown>).artifacts;
  if (!Array.isArray(value)) return [];
  return value.filter((id): id is string => typeof id === "string" && !!id);
}

/**
 * A mission's live view. One combined poll drives the header and the chat
 * tab: `GET /api/missions/:id?include=messages&messagesAfter=<seq>` every
 * two seconds while the mission is active. Messages are merged by id and the
 * cursor only moves forward, so a slow response can never duplicate or
 * rewind the thread; the worker's settlement message carries the report
 * summary into the chat thread. Timeline events join this poll when the
 * Timeline tab is open.
 */
export function MissionView({
  missionId,
  onMissionChanged,
  onMissionDeleted,
}: {
  missionId: string;
  onMissionChanged: (mission: PublicMission) => void;
  onMissionDeleted?: (missionId: string) => void;
}) {
  const [detail, setDetail] = useState<MissionDetailResponse | null>(null);
  const [messages, setMessages] = useState<PublicMissionMessage[]>([]);
  const [timeline, setTimeline] = useState<PublicMissionEvent[]>([]);
  const [timelineState, setTimelineState] =
    useState<TimelineLoadState>("idle");
  const [timelineSeeded, setTimelineSeeded] = useState(false);
  const [timelineHasOlder, setTimelineHasOlder] = useState(false);
  const [timelineLoadingOlder, setTimelineLoadingOlder] = useState(false);
  const [timelineOlderError, setTimelineOlderError] = useState(false);
  const [messagesHasMore, setMessagesHasMore] = useState(false);
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  const [olderMessagesError, setOlderMessagesError] = useState(false);
  const [tab, setTab] = useState<MissionTab>("chat");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // A running mission's pause/stop is a queued command, not an immediate
  // transition. Keep the control in a pending label until the worker applies
  // it (or the mission leaves running) so repeat clicks can't enqueue
  // duplicate commands.
  const [pendingControl, setPendingControl] = useState<"pause" | "stop" | null>(
    null,
  );
  const [sending, setSending] = useState(false);
  const [draft, setDraft] = useState("");
  const [interrupt, setInterrupt] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [budgetOpen, setBudgetOpen] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [deleteOpen, setDeleteOpen] = useState(false);
  // Clock sampled when a poll/action lands (never during render — the
  // heartbeat comparison must stay pure). Only used for worker liveness.
  const [pollClock, setPollClock] = useState(0);

  const messageCursor = useRef(0);
  const eventCursor = useRef(0);
  const pollInFlight = useRef(false);
  const timelineInFlight = useRef(false);
  const seenInFlight = useRef(false);
  const mountedRef = useRef(true);
  const lastSyncedMissionRef = useRef<{
    id: string;
    updatedAt: number;
  } | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const messagesScrollRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /** Forward a mission change to the sidebar, ignoring out-of-order
   *  responses (stale polls can arrive after a control action). */
  const syncMission = useCallback(
    (mission: PublicMission) => {
      const next = Date.parse(mission.updatedAt);
      const previous = lastSyncedMissionRef.current;
      if (
        previous &&
        previous.id === mission.id &&
        !Number.isNaN(next) &&
        next < previous.updatedAt
      ) {
        return;
      }
      lastSyncedMissionRef.current = {
        id: mission.id,
        updatedAt: Number.isNaN(next) ? Date.now() : next,
      };
      onMissionChanged(mission);
    },
    [onMissionChanged],
  );

  /**
   * Opening the mission is the "seen" action; use the explicit call (not the
   * detail GET) so polling can never clear the badge for a mission the user
   * isn't looking at. Called on initial load AND when a poll delivers a new
   * needs-attention state while the mission is already open — a mission can
   * block or finish while the user is watching it.
   */
  const markSeen = useCallback(async () => {
    if (seenInFlight.current) return;
    if (typeof document !== "undefined" && document.hidden) return;
    seenInFlight.current = true;
    try {
      const res = await fetch(`/api/missions/${missionId}/seen`, {
        method: "POST",
        signal: requestTimeoutSignal(),
      });
      if (!res.ok) return;
      const body = (await res.json()) as { mission?: PublicMission };
      if (!body.mission || !mountedRef.current) return;
      if (body.mission.id !== missionId) return;
      setDetail((previous) => {
        if (!previous) return previous;
        const previousAt = Date.parse(previous.mission.updatedAt);
        const incomingAt = Date.parse(body.mission!.updatedAt);
        if (
          !Number.isNaN(previousAt) &&
          !Number.isNaN(incomingAt) &&
          incomingAt < previousAt
        ) {
          return previous;
        }
        return {
          ...previous,
          mission: { ...previous.mission, ...body.mission },
        };
      });
      syncMission(body.mission);
    } catch {
      // Clearing attention is best-effort; the next poll retries.
    } finally {
      seenInFlight.current = false;
    }
  }, [missionId, syncMission]);

  // A background tab opened directly on an attention-worthy mission skips
  // the initial /seen call (markSeen refuses while hidden). Clear it as soon
  // as the user actually views the tab.
  useEffect(() => {
    if (!detail?.mission.needsAttention) return;
    const onVisibility = () => {
      if (!document.hidden) void markSeen();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [detail?.mission.needsAttention, markSeen]);

  const applyPoll = useCallback(
    (payload: MissionDetailResponse) => {
      setPollClock(Date.now());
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
      if (payload.mission.status !== "running") setPendingControl(null);
      syncMission(payload.mission);
      if (payload.messages) {
        setMessages((previous) =>
          mergeMessages(previous, payload.messages ?? []),
        );
        if (payload.messagesCursor !== undefined) {
          messageCursor.current = Math.max(
            messageCursor.current,
            payload.messagesCursor,
          );
        }
        if (payload.messagesHasMore !== undefined) {
          setMessagesHasMore(payload.messagesHasMore);
        }
      }
      if (payload.timeline) {
        if (payload.timeline.length > 0) {
          setTimeline((previous) =>
            mergeEvents(previous, payload.timeline ?? []),
          );
          for (const event of payload.timeline) {
            if (event.id > eventCursor.current) eventCursor.current = event.id;
          }
        }
        setTimelineState("ready");
      }
    },
    [syncMission],
  );

  const refreshDetail = useCallback(async () => {
    try {
      const res = await fetch(
        `/api/missions/${missionId}?include=messages&messagesAfter=${messageCursor.current}`,
        { signal: requestTimeoutSignal() },
      );
      if (!res.ok) return;
      const body = (await res.json()) as MissionDetailResponse;
      applyPoll(body);
    } catch {
      // A refresh failure is transient — the poll retries.
    }
  }, [applyPoll, missionId]);

  // Seed the Timeline tab with the newest page (descending) so opening it
  // never replays the oldest 200 events. Live updates then continue forward
  // from the newest id through the combined poll.
  const loadTimeline = useCallback(async () => {
    if (timelineInFlight.current) return;
    timelineInFlight.current = true;
    setTimelineState("loading");
    try {
      const res = await fetch(
        `/api/missions/${missionId}/timeline?order=desc`,
        { signal: pollTimeoutSignal() },
      );
      if (!res.ok) {
        setTimelineState("error");
        return;
      }
      const body = (await res.json()) as { events?: PublicMissionEvent[] };
      const events = body.events ?? [];
      setTimelineHasOlder(events.length >= TIMELINE_PAGE_SIZE);
      if (events.length > 0) {
        setTimeline((previous) => mergeEvents(previous, events));
        for (const event of events) {
          if (event.id > eventCursor.current) eventCursor.current = event.id;
        }
      }
      setTimelineSeeded(true);
      setTimelineState("ready");
    } catch {
      setTimelineState("error");
    } finally {
      timelineInFlight.current = false;
    }
  }, [missionId]);

  const loadOlderTimeline = useCallback(async () => {
    if (timelineInFlight.current) return;
    const oldest = timeline[0]?.id;
    if (oldest === undefined) return;
    timelineInFlight.current = true;
    setTimelineLoadingOlder(true);
    setTimelineOlderError(false);
    try {
      const res = await fetch(
        `/api/missions/${missionId}/timeline?order=desc&before=${oldest}`,
        { signal: pollTimeoutSignal() },
      );
      if (!res.ok) {
        setTimelineOlderError(true);
        return;
      }
      const body = (await res.json()) as { events?: PublicMissionEvent[] };
      const events = body.events ?? [];
      setTimelineHasOlder(events.length >= TIMELINE_PAGE_SIZE);
      if (events.length > 0) {
        setTimeline((previous) => mergeEvents(previous, events));
      }
    } catch {
      setTimelineOlderError(true);
    } finally {
      timelineInFlight.current = false;
      setTimelineLoadingOlder(false);
    }
  }, [missionId, timeline]);

  const loadOlderMessages = useCallback(async () => {
    if (loadingOlderMessages) return;
    const oldest = messages[0]?.id;
    if (!oldest) return;
    setLoadingOlderMessages(true);
    setOlderMessagesError(false);
    const scroll = messagesScrollRef.current;
    const previousHeight = scroll?.scrollHeight ?? 0;
    const previousTop = scroll?.scrollTop ?? 0;
    try {
      const res = await fetch(
        `/api/missions/${missionId}/messages?before=${encodeURIComponent(oldest)}&limit=${MESSAGES_PAGE_SIZE}`,
        { signal: requestTimeoutSignal() },
      );
      if (!res.ok) {
        setOlderMessagesError(true);
        return;
      }
      const body = (await res.json()) as {
        messages?: PublicMissionMessage[];
        hasMore?: boolean;
      };
      const older = body.messages ?? [];
      setMessagesHasMore(body.hasMore === true);
      if (older.length > 0) {
        setMessages((previous) => mergeMessages(previous, older));
        // Keep the reader's place: the prepended rows must not scroll the
        // message they were reading out from under them.
        requestAnimationFrame(() => {
          const el = messagesScrollRef.current;
          if (!el) return;
          el.scrollTop = el.scrollHeight - previousHeight + previousTop;
        });
      }
    } catch {
      setOlderMessagesError(true);
    } finally {
      setLoadingOlderMessages(false);
    }
  }, [loadingOlderMessages, messages, missionId]);

  const handleBlockerResolved = useCallback(
    (resolved: PublicMission, blocker: PublicMissionBlocker | null) => {
      setDetail((previous) =>
        previous
          ? {
              ...previous,
              mission: { ...previous.mission, ...resolved },
              blocker,
            }
          : previous,
      );
      setPollClock(Date.now());
      if (resolved.status !== "running") setPendingControl(null);
      syncMission(resolved);
    },
    [syncMission],
  );

  // Initial load. The combined response carries the newest page of messages,
  // so the first render needs no second request.
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      setLoadError(null);
      try {
        const res = await fetch(`/api/missions/${missionId}?include=messages`, {
          signal: requestTimeoutSignal(),
        });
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
        if (payload.mission.needsAttention) void markSeen();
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
  }, [applyPoll, markSeen, missionId, reloadKey]);

  const status = detail?.mission.status ?? null;
  // Keep polling while blocked too: a blocker can be resolved outside this
  // view (OAuth callback auto-resolve, another tab, an inbound grant), and a
  // steer sent while blocked is stored for the next cycle. Stopping the timer
  // made those updates appear only after leaving and reopening the mission.
  const ownerHeld = status === "paused" && !!(detail?.mission.takeover || detail?.mission.recoveryReview);
  const polling =
    ownerHeld ||
    status === "queued" ||
    status === "running" ||
    status === "waiting" ||
    status === "blocked";

  // A single seed path avoids a second request if the user opens Timeline
  // while the initial Chat activity request is settling. Only Retry can
  // restart a failed seed. Inactive missions load on first tab open.
  const needsTimeline = polling || tab === "timeline";
  useEffect(() => {
    if (!needsTimeline) return;
    if (timelineSeeded || timelineState !== "idle") return;
    // Defer one microtask so the seed does not synchronously setState inside
    // the effect body (loadTimeline flips to "loading" before fetching).
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) void loadTimeline();
    });
    return () => {
      cancelled = true;
    };
  }, [loadTimeline, needsTimeline, timelineSeeded, timelineState]);

  const waitingUntil = status === "waiting" ? detail?.mission.nextWakeAt : undefined;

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
        const include = timelineSeeded ? "timeline,messages" : "messages";
        const after = timelineSeeded ? `&after=${eventCursor.current}` : "";
        const res = await fetch(
          `/api/missions/${missionId}?include=${include}${after}&messagesAfter=${messageCursor.current}`,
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
        if (!cancelled) {
          applyPoll(body);
          if (body.mission.needsAttention) void markSeen();
        }
      } catch {
        // Transient network failure: the next tick retries.
      } finally {
        pollInFlight.current = false;
      }
    };
    // A week-long sleep needs no live activity feed. Switch back to fast
    // polling as the scheduled check-in approaches, even after a failed poll.
    let timer: number;
    const schedulePoll = () => {
      const remaining = waitingUntil ? Date.parse(waitingUntil) - Date.now() : 0;
      timer = window.setTimeout(() => {
        void run();
        schedulePoll();
      }, ownerHeld ? 15_000 : remaining > 30_000 ? Math.min(30_000, remaining - 10_000) : POLL_MS);
    };
    schedulePoll();
    const onVisibility = () => {
      if (!document.hidden) void run();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      pollInFlight.current = false;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [applyPoll, markSeen, missionId, ownerHeld, polling, timelineSeeded, waitingUntil]);

  // Only follow the bottom when the reader is already there. Loading older
  // history or scrolling up to read must not yank the viewport on the next
  // poll.
  useEffect(() => {
    if (tab !== "chat" || !nearBottomRef.current) return;
    if (typeof bottomRef.current?.scrollIntoView === "function") {
      bottomRef.current.scrollIntoView({ block: "end" });
    }
  }, [messages.length, tab]);

  const control = useCallback(
    async (action: string, input?: { note: string; requestedAt: string } | { note: string; reviewId: string }): Promise<boolean> => {
      if (busy) return false;
      setBusy(action);
      setActionError(null);
      try {
        const res = await fetch(`/api/missions/${missionId}/${action}`, {
          method: "POST",
          signal: requestTimeoutSignal(),
          ...(input ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) } : {}),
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
          return false;
        }
        const mission =
          body && typeof body === "object" && "mission" in body
            ? (body as { mission?: PublicMission }).mission
            : undefined;
        if (mission) {
          if (action === "pause" || action === "stop") {
            setPendingControl(mission.status === "running" ? action : null);
          } else {
            setPendingControl(null);
          }
          if (action.startsWith("takeover") || action === "recovery") {
            setDetail((previous) => previous ? { ...previous, mission: { ...previous.mission, ...mission } } : previous);
          }
          syncMission(mission);
        }
        await refreshDetail();
        return true;
      } catch {
        setActionError(TRANSPORT_ERROR);
        return false;
      } finally {
        setBusy(null);
      }
    },
    [busy, missionId, refreshDetail, syncMission],
  );

  const saveSettings = useCallback(async (
    patch: { emailNotifications: boolean } | { schedule: MissionSchedule | null } |
      { constraints: string | null } | MissionSetupDraft,
  ) => {
    if (busy) return false;
    setBusy("emailNotifications" in patch ? "email" : "settings");
    setActionError(null);
    try {
      const res = await fetch(`/api/missions/${missionId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
        signal: requestTimeoutSignal(),
      });
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        setActionError(
          serverError(
            body,
            res.status === 429
              ? "Too many changes — wait a moment and try again."
              : "Couldn't save mission settings.",
          ),
        );
        return false;
      }
      const mission =
        body && typeof body === "object" && "mission" in body
          ? (body as { mission?: PublicMission }).mission
          : undefined;
      if (mission) syncMission(mission);
      await refreshDetail();
      return true;
    } catch {
      setActionError(TRANSPORT_ERROR);
      return false;
    } finally {
      setBusy(null);
    }
  }, [busy, missionId, refreshDetail, syncMission]);

  const renameMission = useCallback(async () => {
    if (busy || !detail) return;
    const title = titleDraft.trim();
    if (!title) return;
    setBusy("rename");
    setActionError(null);
    try {
      const res = await fetch(`/api/missions/${missionId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
        signal: requestTimeoutSignal(),
      });
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        setActionError(
          serverError(
            body,
            res.status === 429
              ? "Too many changes — wait a moment and try again."
              : "Couldn't rename the mission.",
          ),
        );
        return;
      }
      const updated =
        body && typeof body === "object" && "mission" in body
          ? (body as { mission?: PublicMission }).mission
          : undefined;
      if (updated) {
        syncMission(updated);
        setDetail((previous) =>
          previous
            ? { ...previous, mission: { ...previous.mission, ...updated } }
            : previous,
        );
        setEditingTitle(false);
        setTitleDraft("");
      }
    } catch {
      setActionError(TRANSPORT_ERROR);
    } finally {
      setBusy(null);
    }
  }, [busy, detail, missionId, syncMission, titleDraft]);

  const deleteMissionAction = useCallback(async () => {
    if (busy) return;
    setBusy("delete");
    setActionError(null);
    try {
      const res = await fetch(`/api/missions/${missionId}`, {
        method: "DELETE",
        signal: requestTimeoutSignal(),
      });
      if (!res.ok) {
        const body: unknown = await res.json().catch(() => null);
        setActionError(
          serverError(
            body,
            res.status === 429
              ? "Too many changes — wait a moment and try again."
              : res.status === 409
                ? "Stop the mission first — a worker is still running it."
                : "Couldn't delete the mission.",
          ),
        );
        setDeleteOpen(false);
        return;
      }
      setDeleteOpen(false);
      onMissionDeleted?.(missionId);
    } catch {
      setActionError(TRANSPORT_ERROR);
      setDeleteOpen(false);
    } finally {
      setBusy(null);
    }
  }, [busy, missionId, onMissionDeleted]);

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
          signal: requestTimeoutSignal(),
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
      if (mission) syncMission(mission);
      await refreshDetail();
    } catch {
      setActionError(TRANSPORT_ERROR);
    } finally {
      setSending(false);
    }
  }, [detail, draft, interrupt, missionId, refreshDetail, sending, syncMission]);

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
          onClick={() => setReloadKey((key) => key + 1)}
          className="rounded-lg border border-zinc-300 px-4 py-1.5 text-sm font-medium text-zinc-700 dark:border-zinc-700 dark:text-zinc-200"
        >
          Try again
        </button>
      </div>
    );
  }

  const mission = detail.mission;
  const now = pollClock || Date.parse(mission.updatedAt);
  const latestCycle = detail.latestCycle;
  const retryCycleId = mission.status === "queued" && mission.wakeReason === "wake" &&
    (latestCycle?.status === "failed" || latestCycle?.status === "timed_out")
    ? latestCycle.id : null;
  const artifactIds = reportArtifactIds(detail.latestReport);
  const active = !TERMINAL_MISSION_STATUSES.includes(mission.status);
  const canPause = !mission.takeover && ["queued", "running", "waiting", "blocked"].includes(mission.status);
  // The server refuses Resume without headroom; a budget pause is resumed by
  // the top-up itself, so offering Resume there would only produce a 409.
  // Gate on headroom, not on the pause reason: a budget pause that already
  // has headroom (e.g. a top-up whose resume transition lost a race) is
  // resumable, and a budget-exhausted pause never is.
  const hasBudgetHeadroom = mission.cyclesUsed < mission.maxCycles;
  const canResume = !mission.takeover && !mission.recoveryReview && mission.status === "paused" && hasBudgetHeadroom;
  const showBlocker = detail.blocker &&
    (!(mission.takeover || mission.recoveryReview) || typeof detail.blocker.payload.toolCallId !== "string");
  const lifetimeBudgetExhausted =
    mission.maxCycles >= MISSION_LIFETIME_BUDGET_CAP && !hasBudgetHeadroom;
  const offerTopUp = shouldOfferBudgetTopUp(mission);
  const canStop = active;
  const canReopen = mission.status === "completed";
  const canRetry = mission.status === "failed";
  const blockingBlocker =
    mission.status === "blocked" ? (detail.blocker ?? null) : null;
  const requestTask = detail.blocker?.payload.taskId;
  const blockedByBlocker = blockingBlocker !== null;
  const composerDisabled =
    sending ||
    mission.status === "failed" ||
    mission.status === "cancelled" ||
    blockedByBlocker;
  const sendDisabled =
    composerDisabled ||
    (mission.status === "completed" ? false : draft.trim().length === 0);
  const heartbeatAt = mission.leaseHeartbeatAt
    ? Date.parse(mission.leaseHeartbeatAt)
    : Number.NaN;
  const heartbeatStaleAfterMs =
    detail.leaseStaleAfterMs ?? HEARTBEAT_STALE_MS;
  const workerStalled =
    mission.status === "running" &&
    pollClock > 0 &&
    Number.isFinite(heartbeatAt) &&
    pollClock - heartbeatAt > heartbeatStaleAfterMs;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="shrink-0 border-b border-zinc-200 bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-950">
        <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              {editingTitle ? (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    void renameMission();
                  }}
                  className="flex min-w-0 flex-wrap items-center gap-1.5"
                >
                  <input
                    value={titleDraft}
                    onChange={(event) => setTitleDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key !== "Escape") return;
                      event.preventDefault();
                      if (busy !== "rename") {
                        setEditingTitle(false);
                        setTitleDraft("");
                      }
                    }}
                    maxLength={120}
                    aria-label="Mission title"
                    autoFocus
                    disabled={busy === "rename"}
                    className="min-w-0 flex-1 rounded-md border border-zinc-300 bg-white px-2 py-1 text-sm font-semibold text-zinc-900 outline-none focus:border-blue-500 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-50"
                  />
                  <button
                    type="submit"
                    disabled={busy === "rename" || !titleDraft.trim()}
                    className="rounded-md bg-blue-600 px-2 py-1 text-xs font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
                  >
                    {busy === "rename" ? "Saving…" : "Save"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingTitle(false);
                      setTitleDraft("");
                    }}
                    disabled={busy === "rename"}
                    className="rounded-md border border-zinc-300 px-2 py-1 text-xs font-medium text-zinc-600 transition-colors hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-900"
                  >
                    Cancel
                  </button>
                </form>
              ) : (
                <>
                  <h1 className="truncate text-base font-semibold text-zinc-900 dark:text-zinc-50">
                    {mission.title}
                  </h1>
                  <button
                    type="button"
                    onClick={() => {
                      setTitleDraft(mission.title);
                      setEditingTitle(true);
                    }}
                    disabled={busy !== null}
                    title="Rename mission"
                    aria-label={`Rename mission ${mission.title}`}
                    className="rounded p-1 text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 disabled:opacity-50 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                  >
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      viewBox="0 0 16 16"
                      fill="currentColor"
                      className="h-3.5 w-3.5"
                      aria-hidden="true"
                    >
                      <path d="M11.06.94a1.5 1.5 0 0 0-2.12 0l-7.5 7.5a1.5 1.5 0 0 0-.44 1.06v2.5a.75.75 0 0 0 .75.75h2.5a1.5 1.5 0 0 0 1.06-.44l7.5-7.5a1.5 1.5 0 0 0 0-2.12l-1.75-1.75ZM3.75 12L9 6.75 10.25 8 5 13.25H3.75V12Z" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    onClick={() => setDeleteOpen(true)}
                    disabled={busy !== null}
                    title="Delete mission"
                    aria-label={`Delete mission ${mission.title}`}
                    className="rounded p-1 text-zinc-400 transition-colors hover:bg-red-50 hover:text-red-600 disabled:opacity-50 dark:hover:bg-red-950 dark:hover:text-red-400"
                  >
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      viewBox="0 0 16 16"
                      fill="currentColor"
                      className="h-3.5 w-3.5"
                      aria-hidden="true"
                    >
                      <path
                        fillRule="evenodd"
                        d="M5 2.5A.5.5 0 0 1 5.5 2H10.5a.5.5 0 0 1 .5.5V4h2.5a.5.5 0 0 1 0 1H13v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5h-.5a.5.5 0 0 1 0-1H5V2.5Zm1 1V4h4V3.5H6ZM5 6.5a.5.5 0 0 1 1 0v5a.5.5 0 0 1-1 0v-5Zm3 0a.5.5 0 0 1 1 0v5a.5.5 0 0 1-1 0v-5Zm3 0a.5.5 0 0 1 1 0v5a.5.5 0 0 1-1 0v-5Z"
                        clipRule="evenodd"
                      />
                    </svg>
                  </button>
                </>
              )}
              <span
                className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${missionStatusPillClass(mission.status)}`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${missionStatusDotClass(mission.status)}`}
                  aria-hidden="true"
                />
                {mission.takeover
                  ? mission.status === "running" ? "Taking over" : "Owner control"
                  : retryCycleId ? "Retry scheduled" : missionStatusLabel(mission.status)}
              </span>
            </div>
            <p
              aria-live="polite"
              className="mt-0.5 flex min-w-0 items-center gap-1.5 text-sm text-zinc-500 dark:text-zinc-400"
            >
              {mission.status === "running" && (
                <ChatSpinner className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
              )}
              <span className="truncate">
                {mission.model.id}
                {!retryCycleId && (
                  <>
                    <span className="mx-1.5 text-zinc-300 dark:text-zinc-600">·</span>
                    {missionActivity(mission, now)}
                  </>
                )}
              </span>
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {active && !mission.takeover && (
              <button
                type="button"
                onClick={() => { setTab("chat"); void control("takeover"); }}
                disabled={busy !== null || pendingControl !== null}
                className="rounded-lg border border-blue-300 px-2.5 py-1 text-xs font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-50 dark:border-blue-800 dark:text-blue-300 dark:hover:bg-blue-950"
              >
                {busy === "takeover" ? "Taking over…" : "Take over"}
              </button>
            )}
            {(mission.takeover || mission.recoveryReview) && tab !== "chat" && (
              <button type="button" onClick={() => setTab("chat")}
                className="rounded-lg border border-blue-300 px-2.5 py-1 text-xs font-medium text-blue-700 dark:border-blue-800 dark:text-blue-300">
                {mission.recoveryReview ? "Review recovery" : "Open handoff"}
              </button>
            )}
            {canPause && (
              <button
                type="button"
                onClick={() => void control("pause")}
                disabled={busy !== null || pendingControl !== null}
                className="rounded-lg border border-zinc-300 px-2.5 py-1 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-900"
              >
                {busy === "pause" || pendingControl === "pause"
                  ? "Pausing…"
                  : "Pause"}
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
                disabled={busy !== null || pendingControl === "stop"}
                className="rounded-lg border border-red-200 px-2.5 py-1 text-xs font-medium text-red-600 transition-colors hover:bg-red-50 disabled:opacity-50 dark:border-red-900 dark:text-red-400 dark:hover:bg-red-950"
              >
                {busy === "stop" || pendingControl === "stop"
                  ? "Stopping…"
                  : "Stop"}
              </button>
            )}
          </div>
        </div>

        <dl className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-zinc-500 dark:text-zinc-400">
          {offerTopUp && (
            <div className="flex items-center gap-1">
              <dt>Cycles used</dt>
              <dd className="font-medium text-zinc-700 dark:text-zinc-200">
                {mission.cyclesUsed} / {mission.maxCycles}
              </dd>
              <dd>
                <button
                  type="button"
                  onClick={() => setBudgetOpen(true)}
                  className="rounded border border-zinc-300 px-1.5 py-0.5 text-[10px] font-medium text-zinc-600 transition-colors hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-900"
                >
                  Top up
                </button>
              </dd>
            </div>
          )}
          <div className="flex gap-1">
            <dt>Last update</dt>
            <dd>{formatRelativeTime(mission.lastActivityAt)}</dd>
          </div>
          <div className="flex items-center gap-1">
            <dt className="sr-only">Email updates</dt>
            <dd>
              <button
                type="button"
                aria-pressed={mission.emailNotifications}
                onClick={() => void saveSettings({ emailNotifications: !mission.emailNotifications })}
                disabled={busy !== null}
                className="rounded border border-zinc-300 px-1.5 py-0.5 text-[10px] font-medium text-zinc-600 transition-colors hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-900"
              >
                {busy === "email"
                  ? "Saving…"
                  : mission.emailNotifications
                    ? "Email updates on"
                    : "Email updates off"}
              </button>
            </dd>
          </div>
          {mission.schedule ? mission.lastCheckInAt && (
            <div className="flex gap-1">
              <dt>Last check-in</dt>
              <dd>{formatRelativeTime(mission.lastCheckInAt)}</dd>
            </div>
          ) : mission.lastReportAt && (
            <div className="flex gap-1">
              <dt>Last report</dt>
              <dd>{formatRelativeTime(mission.lastReportAt)}</dd>
            </div>
          )}
          {artifactIds.length > 0 && (
            <div className="flex items-center gap-1">
              <dt className="sr-only">Artifacts</dt>
              <dd>
                <button
                  type="button"
                  onClick={() => setTab("artifacts")}
                  className="rounded border border-zinc-300 px-1.5 py-0.5 text-[10px] font-medium text-zinc-600 transition-colors hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-900"
                >
                  View {artifactIds.length} artifact
                  {artifactIds.length === 1 ? "" : "s"}
                </button>
              </dd>
            </div>
          )}
        </dl>

        {(mission.status === "blocked" || detail.blocker) && (
          <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
            <p>
              {mission.status === "blocked"
                ? "This mission is waiting on you. Open Chat to review and resolve the blocker."
                : mission.status === "paused"
                  ? "Your request is still open in Chat. Answering will keep the mission paused."
                  : typeof requestTask === "number"
                    ? `Task #${requestTask} needs your input. Other work can continue. Review the request in Chat.`
                    : "An open request needs your attention in Chat."}
            </p>
            {tab !== "chat" && (
              <button
                type="button"
                onClick={() => setTab("chat")}
                className="mt-1 rounded border border-amber-300 px-2 py-0.5 text-[11px] font-medium text-amber-800 transition-colors hover:bg-amber-100 dark:border-amber-800 dark:text-amber-200 dark:hover:bg-amber-900"
              >
                Open chat
              </button>
            )}
          </div>
        )}
        {mission.status === "paused" && !mission.takeover && !mission.recoveryReview && (
          <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
            {pausedBannerText(
              mission.pausedReason,
              lifetimeBudgetExhausted,
              hasBudgetHeadroom,
            )}
          </div>
        )}
        {mission.status === "failed" && (
          <div className="mt-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
            The mission stopped after an error. Retry when ready.
          </div>
        )}
        {workerStalled && (
          <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
            {mission.takeover
              ? "The worker is temporarily unavailable. Wait for control to be confirmed."
              : "The worker is temporarily unavailable. The mission will retry automatically."}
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

      <nav
        aria-label="Mission views"
        role="tablist"
        className="flex shrink-0 gap-1 overflow-x-auto border-b border-zinc-200 bg-white px-2 dark:border-zinc-800 dark:bg-zinc-950"
      >
        {TABS.map((item) => {
          const selected = tab === item.id;
          return (
            <button
              key={item.id}
              id={`mission-tab-${item.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`mission-panel-${item.id}`}
              onClick={() => setTab(item.id)}
              className={`shrink-0 border-b-2 px-3 py-2 text-sm font-medium transition-colors ${
                selected
                  ? "border-blue-600 text-blue-700 dark:border-blue-400 dark:text-blue-300"
                  : "border-transparent text-zinc-500 hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200"
              }`}
            >
              {item.label}
            </button>
          );
        })}
      </nav>

      <div className="flex min-h-0 flex-1 flex-col">
      <div
        id="mission-panel-chat"
        role="tabpanel"
        aria-labelledby="mission-tab-chat"
        hidden={tab !== "chat"}
        className={tab === "chat" ? "flex min-h-0 flex-1 flex-col" : "hidden"}
      >
          <MissionChatProgress mission={mission} now={now} onPlan={() => setTab("plan")} />
          {showBlocker && detail.blocker && (
            <div className="max-h-[45dvh] shrink-0 overflow-y-auto border-b border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-black">
              <div className="mx-auto w-full max-w-3xl">
                <MissionBlockerCard
                  key={detail.blocker.id}
                  missionId={missionId}
                  blocker={detail.blocker}
                  onResolved={handleBlockerResolved}
                  onRefresh={() => void refreshDetail()}
                />
              </div>
            </div>
          )}
          <div
            ref={messagesScrollRef}
            onScroll={(event) => {
              const el = event.currentTarget;
              nearBottomRef.current =
                el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            }}
            className="min-h-0 flex-1 overflow-y-auto bg-zinc-50 px-4 py-3 dark:bg-black"
          >
            <div className="mx-auto w-full max-w-3xl space-y-2">
              {(messagesHasMore || loadingOlderMessages || olderMessagesError) && (
                <div className="flex justify-center pb-1">
                  <button
                    type="button"
                    onClick={() => void loadOlderMessages()}
                    disabled={loadingOlderMessages}
                    className="rounded-lg border border-zinc-300 px-3 py-1 text-xs font-medium text-zinc-600 transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-900"
                  >
                    {loadingOlderMessages
                      ? "Loading earlier messages…"
                      : olderMessagesError
                        ? "Couldn't load earlier messages. Try again"
                        : "Load earlier messages"}
                  </button>
                </div>
              )}
              {messages.length === 0 ? (
                <p className="py-8 text-center text-sm text-zinc-400">
                  No messages yet. The agent will write here when its first
                  cycle runs.
                </p>
              ) : (
                messages.map((message) => (
                  <MissionMessageBubble key={message.id} message={message} retryCycleId={retryCycleId} />
                ))
              )}
              {mission.recoveryReview && (
                <MissionRecoveryPanel
                  key={mission.recoveryReview.id}
                  review={mission.recoveryReview}
                  busy={busy !== null}
                  onTimeline={() => setTab("timeline")}
                  onReview={(note) => control("recovery", { reviewId: mission.recoveryReview!.id, note })}
                />
              )}
              {mission.takeover && (
                <MissionTakeoverPanel
                  key={mission.takeover.requestedAt}
                  mission={mission}
                  interrupted={detail.latestCycle?.status === "interrupted"}
                  parkedApproval={!!detail.blocker && !showBlocker}
                  busy={busy !== null}
                  returnHold={mission.recoveryReview ? "Complete the recovery review before handing back control."
                    : !hasBudgetHeadroom ? "Review the mission’s budget before handing back control." : null}
                  onTimeline={() => setTab("timeline")}
                  onHandBack={(note) => control("takeover/return", { note, requestedAt: mission.takeover!.requestedAt })}
                />
              )}
              <MissionChatActivity
                mission={mission}
                events={timeline}
                hasRequest={!!detail.blocker}
                retrying={retryCycleId !== null}
                now={now}
                onTimeline={() => setTab("timeline")}
              />
              <div ref={bottomRef} />
            </div>
          </div>

          <div className="shrink-0 border-t border-zinc-200 bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-950">
            {mission.status === "failed" || mission.status === "cancelled" ? (
              <p className="mx-auto w-full max-w-3xl text-xs text-zinc-500 dark:text-zinc-400">
                {mission.status === "failed"
                  ? "Retry from the header to continue."
                  : "This mission was stopped. Start a new one to keep working."}
              </p>
            ) : blockedByBlocker ? (
              <div
                role="status"
                className="mx-auto flex w-full max-w-3xl items-start gap-2.5 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-100"
              >
                <span
                  aria-hidden="true"
                  className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-amber-500 text-[10px] font-bold text-white"
                >
                  !
                </span>
                <div className="min-w-0">
                  <p className="font-semibold">This mission is waiting for you.</p>
                  <p className="mt-0.5 leading-relaxed text-amber-900/80 dark:text-amber-100/80">
                    {BLOCKER_COMPOSER_HINTS[blockingBlocker.kind]} Messages typed
                    here won&apos;t resolve the blocker, so the chat composer is
                    paused until you do.
                  </p>
                </div>
              </div>
            ) : (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void send();
                }}
                className="mx-auto w-full max-w-3xl"
              >
                <div className="flex items-center gap-2 rounded-[28px] bg-white px-2 py-1 shadow-[0_4px_4px_0_#0000000a,0_0_1px_0_#0000009e] dark:bg-[#303030]">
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
                          : mission.takeover ? "Leave a note for the agent…" : "Steer the mission — sent with its next cycle…"
                    }
                    aria-label="Message the mission"
                    className="max-h-40 min-h-[48px] flex-1 resize-none bg-transparent px-3 py-3 text-[16px] leading-6 text-zinc-900 outline-none placeholder:text-zinc-500 dark:text-zinc-100 dark:placeholder:text-white/60"
                  />
                  <button
                    type="submit"
                    disabled={sendDisabled}
                    aria-label={
                      sending
                        ? "Sending…"
                        : mission.status === "completed"
                          ? draft.trim()
                            ? "Send & reopen"
                            : "Reopen"
                          : "Send"
                    }
                    title={
                      sending
                        ? "Sending…"
                        : mission.status === "completed"
                          ? draft.trim()
                            ? "Send & reopen"
                            : "Reopen"
                          : "Send"
                    }
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-black text-white transition-colors hover:opacity-70 disabled:cursor-not-allowed disabled:bg-black/10 disabled:text-zinc-900 dark:bg-white dark:text-black dark:disabled:bg-[#454545] dark:disabled:text-white"
                  >
                    {sending ? (
                      <span className="text-xs" aria-hidden="true">
                        …
                      </span>
                    ) : (
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className="h-[18px] w-[18px]"
                        aria-hidden="true"
                      >
                        <path d="M12 19V5" />
                        <path d="m5 12 7-7 7 7" />
                      </svg>
                    )}
                  </button>
                </div>
                <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 px-2 text-[11px] text-zinc-400">
                  <span>
                    {mission.status === "running"
                      ? "Queued for the next cycle. Interrupt to apply it now."
                      : mission.status === "completed"
                        ? "Sending a reply reopens the mission and queues it for a new cycle."
                        : mission.status === "blocked"
                          ? "Resolve the blocker above to continue — this message is saved for the next cycle."
                          : "Messages are picked up at the next cycle."}
                  </span>
                  {mission.status === "running" && !mission.takeover && (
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
      {tab === "plan" && (
        <div
          id="mission-panel-plan"
          role="tabpanel"
          aria-labelledby="mission-tab-plan"
          className="flex min-h-0 flex-1 flex-col bg-zinc-50 dark:bg-black"
        >
          <MissionPlanTab
            mission={mission}
            showEventTriggers
            busy={!!busy}
            onScheduleSave={(schedule) => saveSettings({ schedule })}
            onConstraintsSave={(constraints) => saveSettings({ constraints })}
            onSetupSave={saveSettings}
            unavailableTools={detail.unavailableTools}
          />
        </div>
      )}
      {tab === "artifacts" && (
        <div
          id="mission-panel-artifacts"
          role="tabpanel"
          aria-labelledby="mission-tab-artifacts"
          className="flex min-h-0 flex-1 flex-col bg-zinc-50 dark:bg-black"
        >
          <MissionArtifactsTab mission={mission} />
        </div>
      )}
      {tab === "timeline" && (
        <div
          id="mission-panel-timeline"
          role="tabpanel"
          aria-labelledby="mission-tab-timeline"
          className="flex min-h-0 flex-1 flex-col bg-zinc-50 dark:bg-black"
        >
          <MissionTimelineTab
            events={timeline}
            state={timelineState}
            hasOlder={timelineHasOlder}
            loadingOlder={timelineLoadingOlder}
            olderError={timelineOlderError}
            onLoadOlder={() => void loadOlderTimeline()}
            onRetry={() => void loadTimeline()}
          />
        </div>
      )}
      {(["plan", "artifacts", "timeline"] as const)
        .filter((panel) => panel !== tab)
        .map((panel) => (
          <div
            key={panel}
            id={`mission-panel-${panel}`}
            role="tabpanel"
            aria-labelledby={`mission-tab-${panel}`}
            hidden
          />
        ))}
      </div>

      {deleteOpen && (
        <ConfirmDialog
          label={`Delete mission "${mission.title}"`}
          message="Delete this mission? This removes its chat history, artifacts, and timeline. This cannot be undone."
          confirmLabel="Delete mission"
          confirmingLabel="Deleting…"
          busy={busy === "delete"}
          onConfirm={() => void deleteMissionAction()}
          onCancel={() => {
            if (busy !== "delete") setDeleteOpen(false);
          }}
        />
      )}

      {confirmStop && (
        <ConfirmDialog
          label={`Stop mission "${mission.title}"`}
          message={
            mission.status === "running"
              ? "Stop this mission? The agent is asked to stop at the next safe point and the mission cannot be resumed. This cannot be undone."
              : "Stop this mission? It cannot be resumed. This cannot be undone."
          }
          confirmLabel="Stop mission"
          confirmingLabel="Stopping…"
          busy={busy === "stop"}
          onConfirm={() => {
            void control("stop").finally(() => setConfirmStop(false));
          }}
          onCancel={() => setConfirmStop(false)}
        />
      )}

      <BudgetTopUpDialog
        open={budgetOpen}
        mission={mission}
        onClose={() => setBudgetOpen(false)}
        onUpdated={(updated) => {
          syncMission(updated);
          setDetail((previous) =>
            previous
              ? { ...previous, mission: { ...previous.mission, ...updated } }
              : previous,
          );
          void refreshDetail();
        }}
      />
    </div>
  );
}

function MissionRecoveryPanel({ review, busy, onTimeline, onReview }: {
  review: NonNullable<PublicMission["recoveryReview"]>;
  busy: boolean;
  onTimeline: () => void;
  onReview: (note: string) => Promise<boolean>;
}) {
  const [note, setNote] = useState("");
  return (
    <section className="space-y-3 rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
      <h2 className="font-semibold">Mission needs a recovery review</h2>
      <p className="text-xs leading-relaxed">
        {review.reason === "tool_effects"
          ? "A tool may have changed an external record before the run stopped. Check the connected app and tell the agent what completed and what still needs work."
          : review.reason === "stalled"
            ? "The agent repeated the same plan without making progress. Tell it what to change or where to continue."
            : "The automatic retries ran out. Tell the agent what you fixed or how you want it to proceed."}
      </p>
      {review.tools.length > 0 && (
        <p className="break-words text-xs"><strong>Tools attempted</strong> · {review.tools.join(", ")}</p>
      )}
      <button type="button" onClick={onTimeline} className="text-xs font-medium underline">Review Timeline</button>
      <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); void onReview(note.trim()); }}>
        <label className="block font-medium">
          Recovery notes
          <textarea
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="What you verified and what the agent should do next"
            rows={3}
            maxLength={4000}
            className="mt-1 block w-full rounded-lg border border-amber-300 bg-white p-2 text-base font-normal text-zinc-900 dark:border-amber-800 dark:bg-zinc-950 dark:text-zinc-100"
          />
        </label>
        <button type="submit" disabled={busy || !note.trim()}
          className="rounded-lg bg-amber-900 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50 dark:bg-amber-200 dark:text-amber-950">
          Confirm recovery review
        </button>
      </form>
    </section>
  );
}

function MissionTakeoverPanel({ mission, interrupted, parkedApproval, busy, returnHold, onTimeline, onHandBack }: {
  mission: MissionDetailResponse["mission"];
  interrupted: boolean;
  parkedApproval: boolean;
  busy: boolean;
  returnHold: string | null;
  onTimeline: () => void;
  onHandBack: (note: string) => Promise<boolean>;
}) {
  const [note, setNote] = useState("");
  const held = mission.status === "paused";
  const report = mission.dossier.lastReport;
  return (
    <section className="space-y-3 rounded-xl border border-blue-200 bg-white p-4 text-sm text-zinc-800 dark:border-blue-900 dark:bg-zinc-900 dark:text-zinc-100">
      <div>
        <h2 className="font-semibold">{held ? "You’re in control" : "Stopping the agent…"}</h2>
        <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">
          {held
            ? "Make changes in your connected apps and record what the agent should pick up."
            : "Wait for the mission to confirm you have control before making changes."}
        </p>
      </div>
      {mission.takeover?.activity && (
        <p className="break-words text-xs"><strong>Activity when requested</strong> · {mission.takeover.activity}</p>
      )}
      {interrupted && (
        <p className="rounded-lg bg-amber-50 p-2 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-200">
          The run was interrupted. Verify the outcome of any in-flight action before repeating it.
        </p>
      )}
      {parkedApproval && (
        <p className="text-xs text-zinc-600 dark:text-zinc-400">
          The agent will need fresh approval if the pending tool action is still needed after handoff.
        </p>
      )}
      {(report || mission.dossier.notes) && (
        <details open className="space-y-1">
          <summary className="cursor-pointer font-medium">Last saved checkpoint</summary>
          {report && <p className="whitespace-pre-wrap break-words text-xs">{report.summary}</p>}
          {report?.nextStep && <p className="break-words text-xs"><strong>Next step</strong> · {report.nextStep}</p>}
          {mission.dossier.notes && <p className="whitespace-pre-wrap break-words text-xs">{mission.dossier.notes}</p>}
        </details>
      )}
      <button type="button" onClick={onTimeline} className="text-xs font-medium text-blue-700 underline dark:text-blue-300">
        Review recent activity
      </button>
      {held && (
        <form className="space-y-2" onSubmit={(event) => {
          event.preventDefault();
          void onHandBack(note);
        }}>
          <label className="block font-medium">
            Handoff notes
            <textarea
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="What changed, what’s finished, and what to do next"
              maxLength={4000}
              rows={3}
              className="mt-1 block w-full rounded-lg border border-zinc-300 bg-white p-2 text-base font-normal dark:border-zinc-700 dark:bg-zinc-950"
            />
          </label>
          <button type="submit" disabled={busy || !!returnHold}
            className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50">
            Hand back to agent
          </button>
          {returnHold && <p className="text-xs text-amber-700 dark:text-amber-300">{returnHold}</p>}
        </form>
      )}
    </section>
  );
}

function MissionChatProgress({ mission, now, onPlan }: {
  mission: PublicMission;
  now: number;
  onPlan: () => void;
}) {
  const { done, total } = missionTaskCounts(mission.plan);
  const checkIn = mission.schedule && ["queued", "running", "waiting"].includes(mission.status)
    ? mission.nextCheckInAt : null;
  if (total === 0 && !checkIn) return null;

  return (
    <section aria-label="Mission progress" className="shrink-0 border-b border-zinc-200 bg-white px-4 py-2.5 dark:border-zinc-800 dark:bg-zinc-950">
      <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-x-4 gap-y-2 text-xs">
        <dl className="flex flex-wrap items-center gap-x-5 gap-y-1">
          {total > 0 && (
            <div className="flex items-baseline gap-1.5">
              <dt className="text-zinc-500 dark:text-zinc-400">Tasks</dt>
              <dd className="font-medium tabular-nums">{done} of {total} done</dd>
            </div>
          )}
          {checkIn && mission.schedule && (
            <div className="flex flex-wrap items-baseline gap-x-1.5">
              <dt className="text-zinc-500 dark:text-zinc-400">
                {Date.parse(checkIn) <= now ? "Check-in due" : "Next check-in"}
              </dt>
              <dd className="font-medium">
                <time dateTime={checkIn}>
                  {formatMissionScheduleTime(new Date(checkIn), mission.schedule.tz, {
                    month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
                  })}
                </time>
              </dd>
            </div>
          )}
        </dl>
        {total > 0 && (
          <button type="button" onClick={onPlan} className="rounded px-2 py-1 font-medium text-blue-700 hover:bg-blue-50 dark:text-blue-300 dark:hover:bg-blue-950">
            View plan
          </button>
        )}
      </div>
    </section>
  );
}

function MissionMessageBubble({ message, retryCycleId }: {
  message: PublicMissionMessage;
  retryCycleId: string | null;
}) {
  const label = message.metadata.recovery === true ? "Recovery notes"
    : message.metadata.handoff === true ? "Owner handoff" : missionMessageLabel(message.kind);
  if (message.role === "system") {
    const failurePrefix = "Cycle failed: ";
    if (message.kind === "system" && message.cycleId && message.content.startsWith(failurePrefix)) {
      if (message.cycleId === retryCycleId) return null;
      return (
        <details className="mx-auto w-fit max-w-[90%] rounded-lg bg-zinc-200/70 px-3 py-1 text-xs text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400">
          <summary className="cursor-pointer">Run failed</summary>
          <p dir="auto" className="mt-1 whitespace-pre-wrap break-words">{message.content.slice(failurePrefix.length)}</p>
        </details>
      );
    }
    return (
      <div className="flex justify-center">
        <p
          dir="auto"
          className="max-w-[90%] rounded-full bg-zinc-200/70 px-3 py-1 text-center text-[11px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400"
        >
          {message.content}
        </p>
      </div>
    );
  }
  const mine = message.role === "user";
  return (
    <div className={`flex ${mine ? "justify-end" : "justify-start"}`}>
      <div
        dir="auto"
        className={`max-w-[85%] rounded-2xl px-3 py-2 text-sm ${
          mine
            ? "rounded-br-sm bg-blue-600 text-white"
            : message.kind === "alert"
              ? "rounded-bl-sm border border-amber-300 bg-amber-50 text-amber-950 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100"
              : "rounded-bl-sm border border-zinc-200 bg-white text-zinc-800 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100"
        }`}
      >
        {label && (
          <p
            className={`mb-0.5 text-[10px] font-medium uppercase tracking-wide ${
              mine ? "text-blue-100" : message.kind === "alert"
                ? "text-amber-800 dark:text-amber-300" : message.kind === "check_in"
                ? "text-blue-600 dark:text-blue-400" : "text-zinc-400"
            }`}
          >
            {label}
            {message.kind === "check_in" && (
              <time dateTime={message.createdAt}> · {new Date(message.createdAt).toLocaleDateString()}</time>
            )}
          </p>
        )}
        {message.kind === "alert" ? (
          <p className="whitespace-pre-wrap break-words">{message.content}</p>
        ) : (
          <div className={`${MESSAGE_MARKDOWN_CLASS} ${MESSAGE_MARKDOWN_CLASS_DARK}`}>
            <ReactMarkdown remarkPlugins={[remarkGfm]}>
              {message.content}
            </ReactMarkdown>
          </div>
        )}
      </div>
    </div>
  );
}

const BLOCKER_COMPOSER_HINTS: Record<PublicMissionBlocker["kind"], string> = {
  input: "Answer the questions in the card above to start the next cycle.",
  secret: "Save the credential in the card above to continue.",
  connection: "Connect the account in the card above to continue.",
  tool: "Retry or fix the tool in the card above to continue.",
  approval: "Approve or deny the action in the card above to continue.",
};

const CHAT_ACTIVITY_EVENT_TYPES = new Set([
  "tool_call",
  "tool_result",
  "artifact_saved",
  "report_received",
  "approval_requested",
  "blocker_opened",
]);

function chatActivityEvents(events: PublicMissionEvent[]): PublicMissionEvent[] {
  return [...events]
    .filter((event) => CHAT_ACTIVITY_EVENT_TYPES.has(event.type))
    .sort((a, b) => a.id - b.id)
    .slice(-4);
}

/**
 * Streaming-style live state at the bottom of the Chat thread: the worker's
 * current activity while a cycle runs, the scheduled wait when queued, and the
 * latest tool/artifact events from the journal. It reuses the timeline's
 * redacted summaries so Chat can never expose a raw credential payload.
 */
function MissionChatActivity({
  mission,
  hasRequest,
  events,
  retrying,
  now,
  onTimeline,
}: {
  mission: PublicMission;
  events: PublicMissionEvent[];
  hasRequest: boolean;
  retrying: boolean;
  now: number;
  onTimeline: () => void;
}) {
  const status = mission.status;
  const running = status === "running";
  const waiting = status === "queued" || status === "waiting";
  const blocked = status === "blocked";
  if (!running && !waiting && !blocked) return null;

  const dueAt = Date.parse(mission.nextWakeAt);
  const wakeDue = !Number.isNaN(dueAt) && dueAt <= now;
  const wake = Number.isNaN(dueAt) ? "soon" : formatNextWake(mission, now);

  if (retrying) {
    const retry = wakeDue ? "Waiting to retry." : `Retrying ${wake}.`;
    return (
      <div role="status" aria-label="Mission activity" className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-100">
        <p className="font-medium">Last run failed. {retry}</p>
        <button type="button" onClick={onTimeline} className="rounded px-1 py-1 text-xs font-medium underline underline-offset-2">
          View timeline
        </button>
      </div>
    );
  }

  const recent = chatActivityEvents(events);

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label="Mission activity"
      className="flex justify-start"
    >
      <div className="w-full max-w-[85%] rounded-2xl rounded-bl-sm border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-800 shadow-sm dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100">
        {running && (
          <div className="flex items-center gap-2">
            <ChatSpinner className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
            <span className="min-w-0 flex-1 font-medium">
              {mission.currentActivity?.trim() || "Working…"}
            </span>
            {mission.currentActivityAt && (
              <span className="shrink-0 text-[10px] text-zinc-400">
                {formatRelativeTime(mission.currentActivityAt)}
              </span>
            )}
          </div>
        )}
        {waiting && (
          <div className="flex items-start gap-2">
            {wakeDue ? (
              <ChatSpinner className="mt-0.5 h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
            ) : (
              <ClockIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
            )}
            <div className="min-w-0">
              <p className="font-medium">
                {wakeDue
                  ? "Queued — starting as soon as a worker is free"
                  : mission.schedule && mission.nextWakeAt === mission.nextCheckInAt
                    ? `Scheduled update ${wake}`
                    : mission.schedule && mission.nextWakeAt === mission.workWakeAt
                      ? `Agent plans to work ${wake}`
                      : `Next cycle ${wake}`}
              </p>
              <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                {hasRequest
                  ? "You can answer the open request while the agent works on other tasks."
                  : wakeDue
                  ? "The worker picks this up automatically. No action needed."
                  : "The mission wakes on its own — you can close this tab."}
              </p>
            </div>
          </div>
        )}
        {blocked && (
          <div className="flex items-start gap-2">
            <span
              aria-hidden="true"
              className="mt-1 h-2 w-2 shrink-0 rounded-full bg-amber-500"
            />
            <div className="min-w-0">
              <p className="font-medium">
                Waiting for you — use the card above to continue.
              </p>
              <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                The agent resumes as soon as you answer.
              </p>
            </div>
          </div>
        )}
        {recent.length > 0 && (
          <div
            className={`${
              running || waiting || blocked
                ? "mt-2 border-t border-zinc-100 pt-2 dark:border-zinc-800"
                : ""
            } space-y-1`}
          >
            <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
              {running ? "Recent activity" : "Last activity"}
            </p>
            <ul className="space-y-1">
              {recent.map((event) => {
                const summary = missionEventSummary(event);
                return (
                  <li key={event.id} className="flex items-start gap-2 text-xs">
                    <span
                      aria-hidden="true"
                      className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${missionEventToneClass(event.type)}`}
                    />
                    <span className="min-w-0 flex-1 break-words">
                      <span className="font-medium text-zinc-700 dark:text-zinc-200">
                        {missionEventLabel(event.type, event.payload)}
                      </span>
                      {summary && (
                        <span className="text-zinc-500 dark:text-zinc-400">
                          {" "}
                          — {summary}
                        </span>
                      )}
                    </span>
                    <span className="shrink-0 text-[10px] text-zinc-400">
                      {formatRelativeTime(event.createdAt)}
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

function ChatSpinner({ className = "" }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={`shrink-0 animate-spin ${className}`}
    >
      <circle
        cx="12"
        cy="12"
        r="9"
        stroke="currentColor"
        strokeOpacity="0.25"
        strokeWidth="3"
      />
      <path
        d="M21 12a9 9 0 0 0-9-9"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
      />
    </svg>
  );
}

function ClockIcon({ className = "" }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      aria-hidden="true"
      className={`shrink-0 ${className}`}
    >
      <circle cx="8" cy="8" r="6" />
      <path d="M8 4.5V8l2.25 1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
