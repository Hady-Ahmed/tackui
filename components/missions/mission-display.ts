import type { PublicMission } from "@/lib/missions/public";
import { MISSION_LIFETIME_BUDGET_CAP } from "@/lib/missions/limits";
import type {
  MissionMessageKind,
  MissionPlanStep,
  MissionStatus,
  PausedReason,
} from "@/lib/missions/types";

export function missionTaskCounts(plan: MissionPlanStep[]) {
  return {
    done: plan.filter((step) => step.status === "done").length,
    total: plan.filter((step) => step.status !== "cancelled").length,
  };
}

/**
 * Display helpers for the missions surfaces. Pure functions so the sorting,
 * status copy, and relative-time rules are testable without a DOM — the
 * sidebar and `MissionView` both read from here, so the row and the header
 * can never drift.
 */

const STATUS_LABELS: Record<MissionStatus, string> = {
  queued: "Queued",
  running: "Running",
  waiting: "Waiting",
  blocked: "Needs you",
  paused: "Paused",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Stopped",
};

export function missionStatusLabel(status: MissionStatus): string {
  return STATUS_LABELS[status];
}

/** Collapsed-rail avatar initial. Auto-generated titles all start with the
 *  same "Mission: " prefix, so the raw first character would collapse every
 *  tile to "M". Strip that prefix and fall back to "M" when empty. */
export function missionInitial(title: string): string {
  const body = title.replace(/^Mission:\s*/i, "").trim();
  return (body.charAt(0) || "M").toUpperCase();
}

/** Status dot fill — the per-row and per-header state signal. */
export function missionStatusDotClass(status: MissionStatus): string {
  switch (status) {
    case "running":
      return "bg-emerald-500";
    case "waiting":
      return "bg-sky-500";
    case "blocked":
      return "bg-amber-500";
    case "paused":
      return "bg-amber-400";
    case "completed":
      return "bg-blue-500";
    case "failed":
      return "bg-red-500";
    case "cancelled":
      return "bg-zinc-400";
    case "queued":
      return "bg-zinc-400";
  }
}

/** Pill chrome for the mission header; keeps “Needs you” visually distinct. */
export function missionStatusPillClass(status: MissionStatus): string {
  switch (status) {
    case "running":
      return "bg-emerald-50 text-emerald-700 ring-emerald-600/20 dark:bg-emerald-950 dark:text-emerald-300 dark:ring-emerald-400/20";
    case "waiting":
      return "bg-sky-50 text-sky-700 ring-sky-600/20 dark:bg-sky-950 dark:text-sky-300 dark:ring-sky-400/20";
    case "blocked":
    case "paused":
      return "bg-amber-50 text-amber-700 ring-amber-600/20 dark:bg-amber-950 dark:text-amber-300 dark:ring-amber-400/20";
    case "completed":
      return "bg-blue-50 text-blue-700 ring-blue-600/20 dark:bg-blue-950 dark:text-blue-300 dark:ring-blue-400/20";
    case "failed":
      return "bg-red-50 text-red-700 ring-red-600/20 dark:bg-red-950 dark:text-red-300 dark:ring-red-400/20";
    case "cancelled":
    case "queued":
      return "bg-zinc-100 text-zinc-600 ring-zinc-500/20 dark:bg-zinc-900 dark:text-zinc-300 dark:ring-zinc-400/20";
  }
}

const PAUSED_REASON_LABELS: Record<PausedReason, string> = {
  user: "Paused by you",
  budget: "Paused — cycle budget reached",
  failures: "Paused after repeated failures",
  stalled: "Paused — no progress",
  quota: "Paused — run quota reached",
  free_model_limit: "Paused — free model rate limit reached",
  credential_rejected: "Paused — the model provider rejected the saved key",
  mission_config: "Paused — check the Mission setup",
  owner_unavailable: "Paused — the owner is unavailable",
  error: "Paused — an unexpected error",
};

export function pausedReasonLabel(reason: PausedReason | null): string {
  return reason ? PAUSED_REASON_LABELS[reason] : "Paused";
}

/**
 * Whether the header should offer a top-up. The button appears when the remaining cycles are nearly gone or
 * already gone. That includes terminal missions: a completed/failed mission
 * at 0 remaining can still be reopened/retried after a top-up, and hiding the
 * control there stranded the user with a button that always failed.
 */
export function shouldOfferBudgetTopUp(
  mission: Pick<
    PublicMission,
    "status" | "maxCycles" | "cyclesUsed" | "pausedReason"
  >,
): boolean {
  if (mission.maxCycles >= MISSION_LIFETIME_BUDGET_CAP) return false;
  const remaining = Math.max(0, mission.maxCycles - mission.cyclesUsed);
  return remaining <= Math.max(2, Math.ceil(mission.maxCycles * 0.1));
}

/** One-line explanation + next step for the paused banner. */
export function pausedBannerText(
  reason: PausedReason | null,
  lifetimeBudgetExhausted = false,
  hasBudgetHeadroom = false,
): string {
  // At the lifetime cap with no headroom no pause is resumable (the server
  // refuses without headroom), so the cap — not the pause reason — is the
  // actionable fact. A cap with headroom left is just a normal pause.
  if (lifetimeBudgetExhausted) {
    return `The cycle budget is exhausted and this mission has used its ${MISSION_LIFETIME_BUDGET_CAP.toLocaleString()}-cycle lifetime cap. Start a new mission to keep working.`;
  }
  switch (reason) {
    case "budget":
      return hasBudgetHeadroom
        ? "The cycle budget has headroom again. Resume when you’re ready."
        : "The cycle budget is exhausted. Top up the budget to continue.";
    case "user":
      return "Paused by you. Resume when you’re ready.";
    case "failures":
      return "The last cycles failed repeatedly. Review the chat, then resume.";
    case "stalled":
      return "The agent stopped making progress. Review the plan, then resume.";
    case "quota":
      return "The run quota was reached. Resume when your quota resets or your plan changes.";
    case "free_model_limit":
      return "The free model rate limit was reached. Resume later or change the model in Plan and resume.";
    case "credential_rejected":
      return "The model provider rejected your saved API key. Check or replace it in API keys & tokens, then resume the mission.";
    case "mission_config":
      return "Review the model and tools in Plan, then resume.";
    case "owner_unavailable":
      return "The mission’s owner is no longer available.";
    case "error":
      return "An unexpected error stopped the mission. Resume to retry.";
    default:
      return "The mission is paused.";
  }
}

/**
 * Whether the sidebar should mark a mission as needing the user. Opening a
 * mission clears `needsAttention`, but an open `blocked` mission still has an
 * unanswered question — keep its badge/row state until it is actually
 * resolved rather than letting the indicator vanish on click.
 */
export function missionNeedsYou(
  mission: Pick<PublicMission, "status" | "needsAttention" | "recoveryReview">,
): boolean {
  return mission.needsAttention || mission.status === "blocked" || !!mission.recoveryReview;
}

/** Sort rank: needs-attention first, then the plan's status order. */
export function missionSortRank(mission: PublicMission): number {
  if (missionNeedsYou(mission)) return 0;
  switch (mission.status) {
    case "running":
      return 1;
    case "queued":
    case "waiting":
      return 2;
    case "paused":
      return 3;
    case "completed":
      return 4;
    case "failed":
    case "cancelled":
      return 5;
    case "blocked":
      return 0;
  }
}

/** Stable ordering for the sidebar list (rank, then most recently updated). */
export function compareMissions(
  a: PublicMission,
  b: PublicMission,
): number {
  const rank = missionSortRank(a) - missionSortRank(b);
  if (rank !== 0) return rank;
  const updated = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  if (updated !== 0) return updated;
  return a.id.localeCompare(b.id);
}

export function sortMissions(missions: PublicMission[]): PublicMission[] {
  return [...missions].sort(compareMissions);
}

/** The sidebar row's second line — what the mission is doing right now. */
export function missionSubtitle(
  mission: PublicMission,
  now = Date.now(),
): string {
  if (mission.recoveryReview) return "Recovery review needed";
  if (mission.takeover) return mission.status === "running" ? "Taking over…" : "Under your control";
  if (mission.hasUnreadAlert && mission.status !== "blocked") return "Important update";
  switch (mission.status) {
    case "running":
      return mission.currentActivity?.trim() || "Working…";
    case "queued":
    case "waiting":
      if (mission.freeModelRetryAt) return "Waiting for free model capacity";
      if (mission.schedule && mission.needsAttention) return "Check-in ready";
      return nextWakeLabel(mission.nextWakeAt, now);
    case "paused":
      return pausedReasonLabel(mission.pausedReason);
    case "blocked":
      return "Needs you";
    case "completed":
      return mission.needsAttention ? "Completed — review" : "Completed";
    case "failed":
      return "Failed — retry";
    case "cancelled":
      return "Stopped";
  }
}

/** Header activity line: live activity, else the state in plain language. */
export function missionActivity(mission: PublicMission, now = Date.now()): string {
  if (mission.status === "running") {
    return mission.currentActivity?.trim() || "Working…";
  }
  if (mission.status === "queued" || mission.status === "waiting") {
    if (mission.freeModelRetryAt) return "Waiting for free model capacity";
    const wake = nextWakeLabel(mission.nextWakeAt, now);
    return wake === "Waiting for a slot" ? wake : `Waiting — ${wake.toLowerCase()}`;
  }
  if (mission.status === "paused") {
    if (mission.recoveryReview?.reason === "tool_effects") return "Waiting for a recovery review";
    return pausedReasonLabel(mission.pausedReason);
  }
  if (mission.status === "blocked") return "Needs your input to continue";
  if (mission.status === "completed") return "Finished — reopen to keep working";
  if (mission.status === "failed") return "Stopped after an error — retry when ready";
  return "Stopped";
}

function plural(value: number, unit: string): string {
  return `${value} ${unit}${value === 1 ? "" : "s"}`;
}

export function formatRelativeTime(
  value: string | null,
  now = Date.now(),
): string {
  if (!value) return "—";
  const then = Date.parse(value);
  if (Number.isNaN(then)) return "—";
  const diff = Math.max(0, now - then);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${plural(minutes, "min")} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${plural(hours, "hour")} ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${plural(days, "day")} ago`;
  return new Date(then).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}

/** "in 5 min" / "Waiting for a slot" (past due, still queued). */
export function nextWakeLabel(value: string, now = Date.now()): string {
  const due = Date.parse(value);
  if (Number.isNaN(due)) return "—";
  const diff = due - now;
  if (diff <= 0) return "Waiting for a slot";
  const minutes = Math.ceil(diff / 60_000);
  if (minutes < 60) return `in ${plural(minutes, "min")}`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `in ${plural(hours, "hour")}`;
  return new Date(due).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function formatNextWake(
  mission: PublicMission,
  now = Date.now(),
): string {
  // Only queued/waiting missions are claimable on a schedule. Paused and
  // blocked missions keep a stale wake timestamp that can never fire until
  // the user acts, so showing a countdown there would be a lie.
  if (mission.status !== "queued" && mission.status !== "waiting") {
    return "—";
  }
  return nextWakeLabel(mission.nextWakeAt, now);
}

const MESSAGE_KIND_LABELS: Partial<Record<MissionMessageKind, string>> = {
  user_goal: "Goal",
  steer: "You",
  summary: "Cycle summary",
  check_in: "Scheduled check-in",
  alert: "Important update",
  result: "Result",
  blocker: "Needs you",
  approval: "Approval",
};

export function missionMessageLabel(kind: MissionMessageKind): string | null {
  return MESSAGE_KIND_LABELS[kind] ?? null;
}
