import type { MissionSpendingPolicy, SpendingRequest } from "./spending-policy";
import type { MissionToolPolicy } from "./tool-policy";
/**
 * Mission domain types — the vocabulary shared by the store, the state
 * machine, the worker, and the API routes.
 *
 * The DB tables are documented in lib/db/migrations/0022_missions.sql. The
 * zod schemas in ./schemas.ts validate every write/read boundary; this module
 * carries only non-runtime shapes (const tuples + interfaces) so it can be
 * imported from client components without pulling zod or pg.
 */

import type { MissionSchedule } from "./schemas";

export const MISSION_STATUSES = [
  "queued",
  "running",
  "waiting",
  "blocked",
  "paused",
  "completed",
  "failed",
  "cancelled",
] as const;
export type MissionStatus = (typeof MISSION_STATUSES)[number];

/** `paused_reason` — why a paused mission stopped. */
export const PAUSED_REASONS = [
  "user",
  "budget",
  "spending",
  "failures",
  "stalled",
  "quota",
  "agent_config",
  "owner_unavailable",
  "error",
] as const;
export type PausedReason = (typeof PAUSED_REASONS)[number];

/**
 * Why a mission is due. The transition that queues the mission sets this;
 * the worker copies it onto the new cycle and resets the mission's to
 * "wake".
 */
export const WAKE_REASONS = [
  "create",
  "wake",
  "steer",
  "blocker_resolved",
  "event",
  "approval_resolved",
  "reopen",
  "retry",
] as const;
export type WakeReason = (typeof WAKE_REASONS)[number];

/**
 * Blocker kinds — short DB/wire forms. The UI/prose aliases are needs_input,
 * needs_secret, needs_connection, needs_tool (approval has no alias).
 */
export const BLOCKER_KINDS = [
  "input",
  "secret",
  "connection",
  "tool",
  "approval",
] as const;
export type BlockerKind = (typeof BLOCKER_KINDS)[number];

export const BLOCKER_STATUSES = ["open", "resolved", "cancelled"] as const;
export type BlockerStatus = (typeof BLOCKER_STATUSES)[number];

export const MISSION_CYCLE_STATUSES = [
  "running",
  "completed",
  "failed",
  "timed_out",
  "interrupted",
  "waiting_approval",
] as const;
export type MissionCycleStatus = (typeof MISSION_CYCLE_STATUSES)[number];

export const MISSION_MESSAGE_ROLES = ["user", "assistant", "system"] as const;
export type MissionMessageRole = (typeof MISSION_MESSAGE_ROLES)[number];

/**
 * Curated chat message kinds. Not a DB CHECK (the column is free-form so a
 * future kind does not need a migration), but the store's writers use these.
 */
export const MISSION_MESSAGE_KINDS = [
  "message",
  "user_goal",
  "steer",
  "summary",
  "check_in",
  "alert",
  "result",
  "blocker",
  "approval",
  "system",
] as const;
export type MissionMessageKind = (typeof MISSION_MESSAGE_KINDS)[number];

/**
 * Command types. Only pause/stop/interrupt/steer are worker-executed; the
 * rest are synchronous idle-state transitions recorded as applied audit rows
 * (see the plan §6.3). `budget` carries the absolute new max_cycles, not a
 * delta, so replay is idempotent.
 */
export const MISSION_COMMAND_TYPES = [
  "pause",
  "resume",
  "stop",
  "interrupt",
  "steer",
  "approve",
  "resolve",
  "budget",
  "retry",
  "reopen",
] as const;
export type MissionCommandType = (typeof MISSION_COMMAND_TYPES)[number];

export const MISSION_COMMAND_STATUSES = [
  "pending",
  "applied",
  "superseded",
] as const;
export type MissionCommandStatus = (typeof MISSION_COMMAND_STATUSES)[number];

export const APPROVAL_MODES = ["auto", "ask_before_risky"] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];

export interface QuietHours {
  /** Local wall-clock "HH:MM" (24h). */
  start: string;
  /** Local wall-clock "HH:MM" (24h); the window is half-open [start, end). */
  end: string;
  /** IANA timezone, e.g. "Europe/London". */
  tz: string;
}

export interface MissionPlanStep {
  step: string;
  status: "todo" | "doing" | "done" | "blocked" | "cancelled";
  /** Pre-task snapshots only had step and status. */
  id?: number;
  priority?: "high" | "medium" | "low";
  depends_on?: number[];
  due_at?: string;
  note?: string;
}

export interface MissionDecision {
  /** ISO timestamp. */
  at: string;
  text: string;
}

export interface MissionArtifactRef {
  id: string;
  name: string;
}

export interface MissionLastReport {
  status: string;
  summary: string;
  nextStep?: string;
}

/**
 * The persistent mission dossier rendered into every cycle prompt. This is
 * the contract that makes cycles resumable and restartable — the agent's own
 * session history is short by design. It carries no secrets: the worker
 * renders it through a redaction/size pass (lib/missions/dossier.ts).
 */
export interface MissionDossier {
  /** Agent-authored durable state. Never merged into the user-authored goal. */
  state: Record<string, unknown>;
  decisions: MissionDecision[];
  notes?: string;
  artifacts: MissionArtifactRef[];
  draftIds: string[];
  lastReport?: MissionLastReport;
  recentMessages: string[];
}

export interface MissionRecoveryReview {
  id: string;
  cycleId: string;
  reason: "tool_effects" | "retry_limit" | "stalled";
  tools: string[];
}

export interface Mission {
  id: string;
  orgId: string;
  userId: string;
  userName: string;
  userEmail: string | null;
  userRole: string;
  agentId: string;
  threadId: string;
  title: string;
  goal: string;
  successCriteria: string | null;
  constraints: string | null;
  status: MissionStatus;
  pausedReason: PausedReason | null;
  approvalMode: ApprovalMode;
  toolPolicy?: MissionToolPolicy | null;
  spendingPolicy?: MissionSpendingPolicy | null;
  spendingUsed?: number;
  spendingRequest?: SpendingRequest | null;
  maxCycles: number;
  cyclesUsed: number;
  consecutiveFailures: number;
  stallCount: number;
  nextWakeAt: Date;
  wakeReason: WakeReason;
  schedule?: MissionSchedule | null;
  nextCheckInAt?: Date | null;
  workWakeAt?: Date | null;
  lastCheckInAt?: Date | null;
  quietHours: QuietHours | null;
  minWakeMinutes: number;
  cycleTimeoutMinutes: number;
  emailNotifications: boolean;
  needsAttention: boolean;
  hasUnreadAlert?: boolean;
  recoveryReview?: MissionRecoveryReview | null;
  takeover?: { requestedAt: Date; activity: string | null } | null;
  currentActivity: string | null;
  currentActivityAt: Date | null;
  lastActivityAt: Date | null;
  lastCycleStart: Date | null;
  lastReportAt: Date | null;
  lastNotifiedStatus: string | null;
  lastNotifiedAt: Date | null;
  dossier: MissionDossier;
  plan: MissionPlanStep[];
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  leaseHeartbeatAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface MissionCycle {
  id: string;
  missionId: string;
  seq: number;
  runId: string | null;
  status: MissionCycleStatus;
  wakeReason: WakeReason;
  platformKeyRun: boolean;
  pendingTaskId?: number | null;
  resumedFrom?: string | null;
  report: unknown | null;
  error: string | null;
  uncertain: boolean;
  recoveryTools?: string[];
  recoveryResolvedAt?: Date | null;
  startedAt: Date;
  endedAt: Date | null;
}

export interface MissionEvent {
  id: number;
  missionId: string;
  cycleId: string | null;
  type: string;
  payload: Record<string, unknown>;
  createdAt: Date;
}

export interface MissionMessage {
  id: string;
  /** Monotonic per-mission sequence — the message pagination cursor. */
  seq: number;
  missionId: string;
  cycleId: string | null;
  role: MissionMessageRole;
  kind: MissionMessageKind;
  content: string;
  metadata: Record<string, unknown>;
  consumedAt: Date | null;
  createdAt: Date;
}

export interface MissionBlocker {
  id: string;
  missionId: string;
  cycleId: string | null;
  kind: BlockerKind;
  status: BlockerStatus;
  title: string;
  detail: string;
  payload: Record<string, unknown>;
  resolution: Record<string, unknown> | null;
  resolvedBy: string | null;
  resolvedAt: Date | null;
  createdAt: Date;
}

export interface MissionCommand {
  id: number;
  missionId: string;
  type: MissionCommandType;
  payload: Record<string, unknown>;
  status: MissionCommandStatus;
  error: string | null;
  createdAt: Date;
  appliedAt: Date | null;
}

/** Statuses that occupy a mission slot ("active" for the per-user cap). */
export const ACTIVE_MISSION_STATUSES: readonly MissionStatus[] = [
  "queued",
  "running",
  "waiting",
  "blocked",
  "paused",
];

/** The worker may only claim these. */
export const CLAIMABLE_MISSION_STATUSES: readonly MissionStatus[] = [
  "queued",
  "waiting",
];

export const TERMINAL_MISSION_STATUSES: readonly MissionStatus[] = [
  "completed",
  "failed",
  "cancelled",
];

/** Idle states apply control actions synchronously (no worker lease). */
export const IDLE_MISSION_STATUSES: readonly MissionStatus[] = [
  "queued",
  "waiting",
  "blocked",
  "paused",
  "completed",
  "failed",
  "cancelled",
];

export function isTerminalStatus(status: MissionStatus): boolean {
  return TERMINAL_MISSION_STATUSES.includes(status);
}

export function isActiveStatus(status: MissionStatus): boolean {
  return ACTIVE_MISSION_STATUSES.includes(status);
}
