/**
 * Public mission wire shapes.
 *
 * The store's `Mission` carries worker-only columns (lease owner/expiry,
 * notification bookkeeping, the launcher's identity snapshot). Routes expose
 * only what the owner's UI needs; the dossier is detail-only because it can
 * be large and is not needed by the list. The detail also carries the lease
 * heartbeat so the view can tell a live cycle from a dead worker.
 */

import type { MissionSchedule } from "./schemas";

import {
  missionDossierSchema,
  missionPlanSchema,
  missionReportSchema,
} from "./schemas";
import { emptyDossier, sanitizeState } from "./dossier";
import type { PublicMissionBlocker } from "./blockers";
import type {
  Mission,
  MissionBlocker,
  MissionCycle,
  MissionEvent,
  MissionMessage,
  MissionPlanStep,
  MissionDossier,
  MissionStatus,
  PausedReason,
  QuietHours,
  WakeReason,
} from "./types";

export type { PublicMissionBlocker } from "./blockers";

export interface PublicMission {
  id: string;
  agentId: string;
  threadId: string;
  title: string;
  goal: string;
  successCriteria: string | null;
  constraints: string | null;
  status: MissionStatus;
  pausedReason: PausedReason | null;
  approvalMode: Mission["approvalMode"];
  toolPolicy?: Mission["toolPolicy"];
  spendingPolicy?: Mission["spendingPolicy"];
  spendingUsed?: number;
  spendingRequest?: Mission["spendingRequest"];
  maxCycles: number;
  cyclesUsed: number;
  consecutiveFailures: number;
  stallCount: number;
  nextWakeAt: string;
  wakeReason: WakeReason;
  schedule?: MissionSchedule | null;
  nextCheckInAt?: string | null;
  workWakeAt?: string | null;
  lastCheckInAt?: string | null;
  quietHours: QuietHours | null;
  minWakeMinutes: number;
  cycleTimeoutMinutes: number;
  emailNotifications: boolean;
  needsAttention: boolean;
  hasUnreadAlert?: boolean;
  recoveryReview?: Mission["recoveryReview"];
  takeover?: { requestedAt: string; activity: string | null } | null;
  currentActivity: string | null;
  currentActivityAt: string | null;
  lastActivityAt: string | null;
  lastReportAt: string | null;
  plan: MissionPlanStep[];
  createdAt: string;
  updatedAt: string;
}

export interface PublicMissionDetail extends PublicMission {
  dossier: MissionDossier;
  /** Last worker heartbeat while a cycle is claimed; null when unleased. */
  leaseHeartbeatAt: string | null;
}

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

export function toPublicMission(mission: Mission): PublicMission {
  // Plan is a JSONB column the worker writes after schema validation, but a
  // legacy/hand-edited row must degrade to an empty plan rather than 500
  // every list/detail/action response that serializes the mission.
  const plan = missionPlanSchema.safeParse(mission.plan);
  return {
    id: mission.id,
    agentId: mission.agentId,
    threadId: mission.threadId,
    title: mission.title,
    goal: mission.goal,
    successCriteria: mission.successCriteria,
    constraints: mission.constraints,
    status: mission.status,
    pausedReason: mission.pausedReason,
    approvalMode: mission.approvalMode,
    ...(mission.toolPolicy ? { toolPolicy: mission.toolPolicy } : {}),
    ...(mission.spendingPolicy ? {
      spendingPolicy: mission.spendingPolicy,
      spendingUsed: mission.spendingUsed ?? 0,
      spendingRequest: mission.spendingRequest ?? null,
    } : {}),
    maxCycles: mission.maxCycles,
    cyclesUsed: mission.cyclesUsed,
    consecutiveFailures: mission.consecutiveFailures,
    stallCount: mission.stallCount,
    nextWakeAt: mission.nextWakeAt.toISOString(),
    wakeReason: mission.wakeReason,
    schedule: mission.schedule ?? null,
    nextCheckInAt: iso(mission.nextCheckInAt ?? null),
    workWakeAt: iso(mission.workWakeAt ?? null),
    lastCheckInAt: iso(mission.lastCheckInAt ?? null),
    quietHours: mission.quietHours,
    minWakeMinutes: mission.minWakeMinutes,
    cycleTimeoutMinutes: mission.cycleTimeoutMinutes,
    emailNotifications: mission.emailNotifications,
    needsAttention: mission.needsAttention || !!mission.hasUnreadAlert,
    hasUnreadAlert: !!mission.hasUnreadAlert,
    recoveryReview: mission.recoveryReview ?? null,
    takeover: mission.takeover ? {
      requestedAt: mission.takeover.requestedAt.toISOString(),
      activity: mission.takeover.activity,
    } : null,
    currentActivity: mission.currentActivity,
    currentActivityAt: iso(mission.currentActivityAt),
    lastActivityAt: iso(mission.lastActivityAt),
    lastReportAt: iso(mission.lastReportAt),
    plan: plan.success ? plan.data : [],
    createdAt: mission.createdAt.toISOString(),
    updatedAt: mission.updatedAt.toISOString(),
  };
}

export function toPublicMissionDetail(mission: Mission): PublicMissionDetail {
  // The store already sanitizes this column (`parseDossier`), but the detail
  // is the first consumer that indexes `decisions`/`artifacts`; re-validate
  // so a hand-built or legacy row degrades to an empty dossier instead of
  // taking the whole view down.
  const dossier = missionDossierSchema.safeParse(mission.dossier);
  return {
    ...toPublicMission(mission),
    dossier: dossier.success ? dossier.data : emptyDossier(),
    leaseHeartbeatAt: iso(mission.leaseHeartbeatAt),
  };
}

export interface PublicMissionCycle {
  id: string;
  seq: number;
  status: MissionCycle["status"];
  wakeReason: WakeReason;
  startedAt: string;
  endedAt: string | null;
  report: unknown | null;
}

/** The cycle report is written only after `missionReportSchema` validation;
 *  re-parse on read so a corrupted row degrades to `null` rather than
 *  leaking an unvalidated shape into the UI contract. */
export function toPublicCycle(cycle: MissionCycle | null): PublicMissionCycle | null {
  if (!cycle) return null;
  const parsed = cycle.report
    ? missionReportSchema.safeParse(cycle.report)
    : null;
  return {
    id: cycle.id,
    seq: cycle.seq,
    status: cycle.status,
    wakeReason: cycle.wakeReason,
    startedAt: cycle.startedAt.toISOString(),
    endedAt: iso(cycle.endedAt),
    report: parsed?.success ? parsed.data : null,
  };
}

export interface PublicMissionMessage {
  id: string;
  seq: number;
  cycleId: string | null;
  role: MissionMessage["role"];
  kind: MissionMessage["kind"];
  content: string;
  metadata: Record<string, unknown>;
  consumedAt: string | null;
  createdAt: string;
}

export function toPublicMessage(message: MissionMessage): PublicMissionMessage {
  return {
    id: message.id,
    seq: message.seq,
    cycleId: message.cycleId,
    role: message.role,
    kind: message.kind,
    content: message.content,
    metadata: message.metadata,
    consumedAt: iso(message.consumedAt),
    createdAt: message.createdAt.toISOString(),
  };
}

/**
 * The mission's single open blocker for the card. The payload is model- or
 * gate-authored, so it goes through the dossier sanitizer: secret-shaped keys
 * are redacted and depth/width/strings are bounded before the payload reaches
 * the client.
 */
export function toPublicBlocker(
  blocker: MissionBlocker | null,
): PublicMissionBlocker | null {
  if (!blocker || blocker.status !== "open") return null;
  const sanitized = sanitizeState(blocker.payload);
  const payload =
    sanitized && typeof sanitized === "object" && !Array.isArray(sanitized)
      ? (sanitized as Record<string, unknown>)
      : {};
  return {
    id: blocker.id,
    kind: blocker.kind,
    status: "open",
    title: blocker.title,
    detail: blocker.detail,
    payload,
    createdAt: blocker.createdAt.toISOString(),
  };
}

export interface PublicMissionEvent {
  id: number;
  cycleId: string | null;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export function toPublicEvent(event: MissionEvent): PublicMissionEvent {
  return {
    id: event.id,
    cycleId: event.cycleId,
    type: event.type,
    payload: event.payload,
    createdAt: event.createdAt.toISOString(),
  };
}

/**
 * `GET /api/missions/:id` — the combined detail and polling response. The
 * optional `timeline`/`messages` fields are present only when requested via
 * `include`; `messagesCursor` is the message `seq` to send back as
 * `messagesAfter` on the next poll.
 */
export interface MissionDetailResponse {
  mission: PublicMissionDetail;
  latestCycle: PublicMissionCycle | null;
  latestReport: PublicMissionCycle | null;
  /** The single open blocker, when the mission is blocked. */
  blocker?: PublicMissionBlocker | null;
  availableToolNames?: string[];
  timeline?: PublicMissionEvent[];
  messages?: PublicMissionMessage[];
  messagesCursor?: number;
  /** Present on an initial (no cursor) messages page: another page of older
   *  messages exists before this one. */
  messagesHasMore?: boolean;
  /** How long a lease heartbeat may age before the UI warns the worker is
   *  stalled. Derived from the worker's heartbeat/TTL configuration. */
  leaseStaleAfterMs?: number;
}
