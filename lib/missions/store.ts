/**
 * Mission store — the Postgres boundary for the missions subsystem.
 *
 * Design rules (plan §5.1):
 * - Every write is COLUMN-SCOPED. The worker and the API write different
 *   columns of `missions`; a whole-row UPDATE would lose the other side.
 * - Status changes carry `WHERE status IN (expected)` and return null on zero
 *   rows; callers map null to the race-handling rules (a lost claim becomes a
 *   command, not a 409).
 * - Commands are idempotent: apply + `status='applied'` in one transaction;
 *   a crashed apply replays the command, not the effect.
 * - At most one OPEN blocker per mission, enforced by a partial unique index;
 *   the store's open/update path serializes on the mission-adjacent open row.
 * - Queued messages are consumed exactly once at prompt-build time. The claim
 *   is an atomic `UPDATE ... WHERE consumed_at IS NULL ... RETURNING`, which
 *   gives the same exactly-once guarantee as a SELECT ... FOR UPDATE SKIP
 *   LOCKED pair and stays testable on pg-mem. Recovery clears the stamp for
 *   the interrupted cycle so a steer is redelivered (at-least-once beats
 *   losing it).
 */

import { randomUUID } from "node:crypto";
import { getPoolOrTestClient, query, withTransaction, type PgQueryable } from "@/lib/db/pg";
import type {
  ApprovalMode,
  BlockerKind,
  Mission,
  MissionBlocker,
  MissionCommand,
  MissionCommandType,
  MissionCycle,
  MissionCycleStatus,
  MissionDossier,
  MissionEvent,
  MissionMessage,
  MissionMessageKind,
  MissionMessageRole,
  MissionPlanStep,
  MissionStatus,
  PausedReason,
  QuietHours,
  WakeReason,
} from "./types";
import {
  MAX_EVENT_PAYLOAD_BYTES,
  MAX_MESSAGE_CHARS,
  approvalModeSchema,
  blockerKindSchema,
  blockerResolutionSchema,
  blockerStatusSchema,
  missionCommandPayloadSchema,
  missionCommandStatusSchema,
  missionCommandTypeSchema,
  missionCycleStatusSchema,
  missionDossierSchema,
  missionMessageKindSchema,
  missionMessageRoleSchema,
  missionPlanSchema,
  missionReportSchema,
  missionScheduleSchema,
  type MissionSchedule,
  missionStatusSchema,
  pausedReasonSchema,
  quietHoursSchema,
  serializedBytes,
  wakeReasonSchema,
} from "./schemas";
import { missionRecoveryReviewSchema, recoveryToolsSchema } from "./recovery-policy";
import { claimTriggerEventsTx, releaseTriggerEvents, type MissionTriggerEvent } from "./trigger-events";
import { checkInDue, nextCheckIn } from "./wake";
import { parseDossier } from "./dossier";
import {
  missionSpendingSchema, operationAmount, spendingRequestSchema, type MissionSpendingPolicy,
} from "./spending-policy";
import { missionToolPolicySchema, type MissionToolPolicy } from "./tool-policy";
import { assertMissionTransition } from "./state-machine";

/* ---------------------------------------------------------------------- */
/* Errors                                                                 */
/* ---------------------------------------------------------------------- */

export class MissionBudgetExhaustedError extends Error {
  readonly code = "MISSION_BUDGET_EXHAUSTED";
  constructor(message = "The mission's cycle budget is exhausted.") {
    super(message);
    this.name = "MissionBudgetExhaustedError";
  }
}

export class MissionLeaseLostError extends Error {
  readonly code = "MISSION_LEASE_LOST";
  constructor(missionId: string) {
    super(`Mission ${missionId}: the worker no longer owns the lease.`);
    this.name = "MissionLeaseLostError";
  }
}

/** Missions enter `running` only through the claim path (or a cycle start
 *  under a live lease). A generic transition must never fabricate a running
 *  mission with no lease — recovery would count it as a crash. */
export class MissionClaimRequiredError extends Error {
  readonly code = "MISSION_CLAIM_REQUIRED";
  constructor() {
    super("Missions enter running only through the worker claim path.");
    this.name = "MissionClaimRequiredError";
  }
}

export class MissionPauseReasonRequiredError extends Error {
  readonly code = "MISSION_PAUSE_REASON_REQUIRED";
  constructor() {
    super("A transition to paused must name its paused_reason.");
    this.name = "MissionPauseReasonRequiredError";
  }
}

export class MissionTakeoverRequestedError extends Error {
  constructor() {
    super("The mission owner requested control.");
    this.name = "MissionTakeoverRequestedError";
  }
}

/** A mission has at most one cycle in flight. A retry must settle the
 *  existing cycle (or resume a waiting_approval one), never start a second. */
export class MissionCycleInFlightError extends Error {
  readonly code = "MISSION_CYCLE_IN_FLIGHT";
  constructor(missionId: string, cycleId: string) {
    super(`Mission ${missionId} already has cycle ${cycleId} in flight.`);
    this.name = "MissionCycleInFlightError";
  }
}

/* ---------------------------------------------------------------------- */
/* Row mapping                                                            */
/* ---------------------------------------------------------------------- */

export interface MissionRow {
  id: string;
  org_id: string;
  user_id: string;
  user_name: string;
  user_email: string | null;
  user_role: string;
  agent_id: string;
  thread_id: string;
  title: string;
  goal: string;
  success_criteria: string | null;
  constraints: string | null;
  status: string;
  paused_reason: string | null;
  approval_mode: string;
  tool_policy: unknown;
  spending_policy: unknown;
  spending_used: number;
  spending_request: unknown;
  max_cycles: number;
  cycles_used: number;
  consecutive_failures: number;
  stall_count: number;
  next_wake_at: Date | string;
  wake_reason: string;
  schedule: unknown;
  next_check_in_at: Date | string | null;
  work_wake_at: Date | string | null;
  last_check_in_at: Date | string | null;
  quiet_hours: unknown;
  min_wake_minutes: number;
  cycle_timeout_minutes: number;
  email_notifications: boolean;
  needs_attention: boolean;
  has_unread_alert: boolean;
  recovery_review: unknown | null;
  takeover_requested_at: Date | string | null;
  takeover_activity: string | null;
  current_activity: string | null;
  current_activity_at: Date | string | null;
  last_activity_at: Date | string | null;
  last_cycle_start: Date | string | null;
  last_report_at: Date | string | null;
  last_notified_status: string | null;
  last_notified_at: Date | string | null;
  dossier: unknown;
  plan: unknown;
  lease_owner: string | null;
  lease_expires_at: Date | string | null;
  lease_heartbeat_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface CycleRow {
  id: string;
  mission_id: string;
  seq: number;
  run_id: string | null;
  status: string;
  wake_reason: string;
  platform_key_run: boolean;
  pending_task_id: number | null;
  resumed_from: string | null;
  report: unknown;
  error: string | null;
  uncertain: boolean;
  recovery_tools: unknown;
  recovery_resolved_at: Date | string | null;
  started_at: Date | string;
  ended_at: Date | string | null;
}

interface EventRow {
  id: number | string;
  mission_id: string;
  cycle_id: string | null;
  type: string;
  payload: unknown;
  created_at: Date | string;
}

interface MessageRow {
  id: string;
  seq: number | string;
  mission_id: string;
  cycle_id: string | null;
  role: string;
  kind: string;
  content: string;
  metadata: unknown;
  consumed_at: Date | string | null;
  created_at: Date | string;
}

interface BlockerRow {
  id: string;
  mission_id: string;
  cycle_id: string | null;
  kind: string;
  status: string;
  title: string;
  detail: string;
  payload: unknown;
  resolution: unknown;
  resolved_by: string | null;
  resolved_at: Date | string | null;
  created_at: Date | string;
}

interface CommandRow {
  id: number | string;
  mission_id: string;
  type: string;
  payload: unknown;
  status: string;
  error: string | null;
  created_at: Date | string;
  applied_at: Date | string | null;
}

function asDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function asNullableDate(value: Date | string | null): Date | null {
  return value === null ? null : asDate(value);
}

/** JSONB columns arrive parsed from pg; pg-mem has been known to hand back
 *  a string for a few expressions — normalize both. */
function asJsonObject(value: unknown): Record<string, unknown> {
  if (value === null || value === undefined) return {};
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asJsonValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function rowToMission(row: MissionRow): Mission {
  const quiet = quietHoursSchema.safeParse(asJsonValue(row.quiet_hours));
  const quietHours = quiet.success ? quiet.data : null;
  const schedule = missionScheduleSchema.nullish().parse(asJsonValue(row.schedule)) ?? null;
  const lastReportAt = asNullableDate(row.last_report_at);
  const plan = missionPlanSchema.safeParse(asJsonValue(row.plan));
  const pausedReason = row.paused_reason
    ? pausedReasonSchema.safeParse(row.paused_reason)
    : null;
  const approvalMode = approvalModeSchema.safeParse(row.approval_mode);
  return {
    id: row.id,
    orgId: row.org_id,
    userId: row.user_id,
    userName: row.user_name,
    userEmail: row.user_email,
    userRole: row.user_role,
    agentId: row.agent_id,
    threadId: row.thread_id,
    title: row.title,
    goal: row.goal,
    successCriteria: row.success_criteria,
    constraints: row.constraints,
    status: missionStatusSchema.parse(row.status),
    pausedReason: pausedReason?.success ? pausedReason.data : null,
    approvalMode: approvalMode.success ? approvalMode.data : "ask_before_risky",
    toolPolicy: row.tool_policy == null ? null : (
      missionToolPolicySchema.safeParse(asJsonValue(row.tool_policy)).data ?? { default: "deny", rules: [] }
    ),
    spendingPolicy: row.spending_policy == null ? null : (
      missionSpendingSchema.safeParse(asJsonValue(row.spending_policy)).data ?? { limit: 0, modelRequest: 1, tools: [] }
    ),
    spendingUsed: Number(row.spending_used ?? 0),
    spendingRequest: spendingRequestSchema.safeParse(asJsonValue(row.spending_request)).data ?? null,
    maxCycles: Number(row.max_cycles),
    cyclesUsed: Number(row.cycles_used),
    consecutiveFailures: Number(row.consecutive_failures),
    stallCount: Number(row.stall_count),
    nextWakeAt: asDate(row.next_wake_at),
    wakeReason: wakeReasonSchema.parse(row.wake_reason),
    schedule,
    nextCheckInAt: asNullableDate(row.next_check_in_at) ??
      (schedule ? nextCheckIn(schedule, lastReportAt ?? asDate(row.created_at), quietHours) : null),
    workWakeAt: asNullableDate(row.work_wake_at),
    lastCheckInAt: asNullableDate(row.last_check_in_at),
    quietHours,
    minWakeMinutes: Number(row.min_wake_minutes),
    cycleTimeoutMinutes: Number(row.cycle_timeout_minutes),
    emailNotifications: Boolean(row.email_notifications),
    needsAttention: Boolean(row.needs_attention),
    hasUnreadAlert: Boolean(row.has_unread_alert),
    recoveryReview: missionRecoveryReviewSchema.safeParse(asJsonValue(row.recovery_review)).data ?? null,
    takeover: row.takeover_requested_at ? {
      requestedAt: new Date(row.takeover_requested_at),
      activity: row.takeover_activity,
    } : null,
    currentActivity: row.current_activity,
    currentActivityAt: asNullableDate(row.current_activity_at),
    lastActivityAt: asNullableDate(row.last_activity_at),
    lastCycleStart: asNullableDate(row.last_cycle_start),
    lastReportAt,
    lastNotifiedStatus: row.last_notified_status,
    lastNotifiedAt: asNullableDate(row.last_notified_at),
    dossier: parseDossier(asJsonValue(row.dossier)),
    plan: plan.success ? plan.data : [],
    leaseOwner: row.lease_owner,
    leaseExpiresAt: asNullableDate(row.lease_expires_at),
    leaseHeartbeatAt: asNullableDate(row.lease_heartbeat_at),
    createdAt: asDate(row.created_at),
    updatedAt: asDate(row.updated_at),
  };
}

function rowToCycle(row: CycleRow): MissionCycle {
  return {
    id: row.id,
    missionId: row.mission_id,
    seq: Number(row.seq),
    runId: row.run_id,
    status: missionCycleStatusSchema.parse(row.status),
    wakeReason: wakeReasonSchema.parse(row.wake_reason),
    platformKeyRun: Boolean(row.platform_key_run),
    pendingTaskId: row.pending_task_id,
    resumedFrom: row.resumed_from,
    report: asJsonValue(row.report),
    error: row.error,
    uncertain: Boolean(row.uncertain),
    recoveryTools: recoveryToolsSchema.safeParse(asJsonValue(row.recovery_tools)).data ?? [],
    recoveryResolvedAt: asNullableDate(row.recovery_resolved_at),
    startedAt: asDate(row.started_at),
    endedAt: asNullableDate(row.ended_at),
  };
}

function rowToEvent(row: EventRow): MissionEvent {
  return {
    id: Number(row.id),
    missionId: row.mission_id,
    cycleId: row.cycle_id,
    type: row.type,
    payload: asJsonObject(row.payload),
    createdAt: asDate(row.created_at),
  };
}

function rowToMessage(row: MessageRow): MissionMessage {
  const kind = missionMessageKindSchema.safeParse(row.kind);
  return {
    id: row.id,
    seq: Number(row.seq),
    missionId: row.mission_id,
    cycleId: row.cycle_id,
    role: missionMessageRoleSchema.parse(row.role),
    kind: kind.success ? kind.data : "message",
    content: row.content,
    metadata: asJsonObject(row.metadata),
    consumedAt: asNullableDate(row.consumed_at),
    createdAt: asDate(row.created_at),
  };
}

function rowToBlocker(row: BlockerRow): MissionBlocker {
  return {
    id: row.id,
    missionId: row.mission_id,
    cycleId: row.cycle_id,
    kind: blockerKindSchema.parse(row.kind),
    status: blockerStatusSchema.parse(row.status),
    title: row.title,
    detail: row.detail,
    payload: asJsonObject(row.payload),
    resolution:
      row.resolution === null || row.resolution === undefined
        ? null
        : asJsonObject(row.resolution),
    resolvedBy: row.resolved_by,
    resolvedAt: asNullableDate(row.resolved_at),
    createdAt: asDate(row.created_at),
  };
}

function rowToCommand(row: CommandRow): MissionCommand {
  return {
    id: Number(row.id),
    missionId: row.mission_id,
    type: missionCommandTypeSchema.parse(row.type),
    payload: asJsonObject(row.payload),
    status: missionCommandStatusSchema.parse(row.status),
    error: row.error,
    createdAt: asDate(row.created_at),
    appliedAt: asNullableDate(row.applied_at),
  };
}

const MISSION_COLUMNS = `
  id, org_id, user_id, user_name, user_email, user_role, agent_id, thread_id,
  title, goal, success_criteria, constraints, status, paused_reason,
  approval_mode, tool_policy, spending_policy, spending_used, spending_request, max_cycles, cycles_used, consecutive_failures, stall_count,
  next_wake_at, wake_reason, schedule, next_check_in_at, work_wake_at, last_check_in_at,
  quiet_hours, min_wake_minutes,
  cycle_timeout_minutes, email_notifications, needs_attention, has_unread_alert,
  takeover_requested_at, takeover_activity, recovery_review,
  current_activity, current_activity_at, last_activity_at, last_cycle_start,
  last_report_at, last_notified_status, last_notified_at, dossier, plan,
  lease_owner, lease_expires_at, lease_heartbeat_at, created_at, updated_at
`;

/* ---------------------------------------------------------------------- */
/* Create / read / list                                                   */
/* ---------------------------------------------------------------------- */

export interface CreateMissionInput {
  orgId: string;
  userId: string;
  userName: string;
  userEmail: string | null;
  userRole: string;
  agentId: string;
  threadId: string;
  title: string;
  goal: string;
  successCriteria?: string | null;
  constraints?: string | null;
  approvalMode: ApprovalMode;
  toolPolicy?: MissionToolPolicy;
  spendingPolicy?: MissionSpendingPolicy;
  maxCycles: number;
  cycleTimeoutMinutes: number;
  schedule?: MissionSchedule | null;
  startOnSchedule?: boolean;
  quietHours?: QuietHours | null;
  minWakeMinutes: number;
  emailNotifications: boolean;
}

/** Title the route derives from the goal ("Mission: <goal prefix>"). */
export function deriveMissionTitle(goal: string): string {
  const collapsed = goal.replace(/\s+/g, " ").trim();
  const prefix = [...collapsed].slice(0, 80).join("");
  const suffix = [...collapsed].length > 80 ? "…" : "";
  return `Mission: ${prefix}${suffix}`;
}

/**
 * Create the mission, its thread_metadata row (so the runner's
 * threadVisible check works for the worker), the initial `user_goal` chat
 * row (already consumed — the goal lives in the dossier and must not also
 * look like a queued steer), and the creation event, in one transaction.
 */
export async function createMission(input: CreateMissionInput): Promise<Mission> {
  return withTransaction((client) => createMissionTx(client, input));
}

/**
 * Creation inside a caller-owned transaction. The creation route wraps this
 * in `withUserMissionLock` so its count-then-insert cannot race another
 * create (or a worker claim) for the same user.
 */
export async function createMissionTx(
  client: PgQueryable,
  input: CreateMissionInput,
): Promise<Mission> {
  const id = randomUUID();
  const now = new Date();
  const checkIn = input.schedule ? nextCheckIn(input.schedule, now, input.quietHours) : null;
  const firstWake = input.startOnSchedule && checkIn ? checkIn : now;
  const status = firstWake > now ? "waiting" : "queued";
  const inserted = await client.query<MissionRow>(
      `INSERT INTO missions (
         id, org_id, user_id, user_name, user_email, user_role, agent_id,
         thread_id, title, goal, success_criteria, constraints, status,
         paused_reason, approval_mode, max_cycles, cycles_used,
         consecutive_failures, stall_count, next_wake_at, wake_reason,
         quiet_hours, min_wake_minutes, cycle_timeout_minutes,
         email_notifications, needs_attention, dossier, plan, created_at,
         updated_at, schedule, next_check_in_at, tool_policy, spending_policy
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$21,NULL,$13,$14,0,
         0,0,$15,'create',$16,$17,$18,$19,FALSE,'{}'::jsonb,'[]'::jsonb,now(),
         now(),$20::jsonb,$22,$23::jsonb,$24::jsonb
       )
       RETURNING ${MISSION_COLUMNS}`,
      [
        id,
        input.orgId,
        input.userId,
        input.userName,
        input.userEmail,
        input.userRole,
        input.agentId,
        input.threadId,
        input.title,
        input.goal,
        input.successCriteria || null,
        input.constraints || null,
        input.approvalMode,
        input.maxCycles,
        firstWake,
        input.quietHours ? JSON.stringify(input.quietHours) : null,
        input.minWakeMinutes,
        input.cycleTimeoutMinutes,
        input.emailNotifications,
        input.schedule ? JSON.stringify(input.schedule) : null,
        status,
        checkIn,
        input.toolPolicy ? JSON.stringify(missionToolPolicySchema.parse(input.toolPolicy)) : null,
        input.spendingPolicy ? JSON.stringify(missionSpendingSchema.parse(input.spendingPolicy)) : null,
      ],
    );
    const missionRow = inserted.rows[0];

    await client.query(
      `INSERT INTO thread_metadata (thread_id, agent_id, title, updated_at, user_id, org_id)
       VALUES ($1, $2, $3, now(), $4, $5)`,
      [input.threadId, input.agentId, input.title, input.userId, input.orgId],
    );

    await client.query(
      `INSERT INTO mission_messages (
         id, mission_id, cycle_id, role, kind, content, metadata, consumed_at
       ) VALUES ($1,$2,NULL,'user','user_goal',$3,'{}'::jsonb,now())`,
      [randomUUID(), id, input.goal.slice(0, MAX_MESSAGE_CHARS)],
    );

    await appendMissionEventTx(client, id, null, "mission_created", {
      status,
      schedule: input.schedule ?? null,
      agentId: input.agentId,
      approvalMode: input.approvalMode,
      maxCycles: input.maxCycles,
    });

    return rowToMission(missionRow);
}

export interface MissionScope {
  userId?: string;
  orgId?: string;
}

function scopeClauses(
  scope: MissionScope,
  startIndex: number,
): { sql: string; values: unknown[] } {
  const clauses: string[] = [];
  const values: unknown[] = [];
  let index = startIndex;
  if (scope.userId !== undefined) {
    clauses.push(`user_id = $${index++}`);
    values.push(scope.userId);
  }
  if (scope.orgId !== undefined) {
    clauses.push(`org_id = $${index++}`);
    values.push(scope.orgId);
  }
  return { sql: clauses.length ? ` AND ${clauses.join(" AND ")}` : "", values };
}

export async function getMission(
  id: string,
  scope: MissionScope = {},
  lockIn?: PgQueryable,
): Promise<Mission | null> {
  const scoped = scopeClauses(scope, 2);
  const db = lockIn ?? getPoolOrTestClient();
  const result = await db.query<MissionRow>(
    `SELECT ${MISSION_COLUMNS} FROM missions WHERE id = $1${scoped.sql}${lockIn ? " FOR UPDATE" : ""}`,
    [id, ...scoped.values],
  );
  return result.rows[0] ? rowToMission(result.rows[0]) : null;
}

/** Launcher-only lookup used by every mission route. */
export async function getMissionForUser(
  id: string,
  userId: string,
  orgId: string,
): Promise<Mission | null> {
  return getMission(id, { userId, orgId });
}

export async function getMissionByThreadId(
  threadId: string,
  orgId?: string,
): Promise<Mission | null> {
  const result = await query<MissionRow>(
    `SELECT ${MISSION_COLUMNS} FROM missions
     WHERE thread_id = $1${orgId ? " AND org_id = $2" : ""}`,
    orgId ? [threadId, orgId] : [threadId],
  );
  return result.rows[0] ? rowToMission(result.rows[0]) : null;
}

export async function listMissionsForUser(
  userId: string,
  orgId: string,
  limit = 200,
): Promise<Mission[]> {
  const result = await query<MissionRow>(
    `SELECT ${MISSION_COLUMNS} FROM missions
     WHERE user_id = $1 AND org_id = $2
     ORDER BY created_at DESC, id DESC
     LIMIT $3`,
    [userId, orgId, limit],
  );
  return result.rows.map(rowToMission);
}

/** Thread ids owned by missions in this org — the sidebar filters them out of
 *  the normal thread list (client-side, per plan §10.1). */
export async function listMissionThreadIds(orgId: string): Promise<string[]> {
  const result = await query<{ thread_id: string }>(
    `SELECT thread_id FROM missions WHERE org_id = $1`,
    [orgId],
  );
  return result.rows.map((row) => row.thread_id);
}

/** Active mission count for the per-user creation cap. */
export async function countActiveMissions(userId: string): Promise<number> {
  const result = await query<{ count: number | string }>(
    `SELECT count(*)::int AS count FROM missions
     WHERE user_id = $1
       AND status IN ('queued','running','waiting','blocked','paused')`,
    [userId],
  );
  return Number(result.rows[0]?.count ?? 0);
}

/** Count active missions inside a caller-owned transaction (the cap check
 *  that must be atomic with a create/reopen/retry). */
export async function countActiveMissionsTx(
  client: PgQueryable,
  userId: string,
): Promise<number> {
  const result = await client.query<{ count: number | string }>(
    `SELECT count(*)::int AS count FROM missions
     WHERE user_id = $1
       AND status IN ('queued','running','waiting','blocked','paused')`,
    [userId],
  );
  return Number(result.rows[0]?.count ?? 0);
}

/**
 * Run `fn` under the same per-user transaction-scoped advisory lock the
 * worker's claim uses. The creation route calls this around
 * count-then-insert so two concurrent creates cannot both pass the cap; the
 * lock serializes the count with claims for the same user.
 */
export async function withUserMissionLock<T>(
  userId: string,
  fn: (client: PgQueryable) => Promise<T>,
): Promise<T> {
  return withTransaction(async (client) => {
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
      [userId],
    );
    return fn(client);
  });
}

/* ---------------------------------------------------------------------- */
/* Status transitions                                                     */
/* ---------------------------------------------------------------------- */

export interface MissionTransitionPatch {
  pausedReason?: PausedReason | null;
  nextWakeAt?: Date;
  nextCheckInAt?: Date | null;
  workWakeAt?: Date | null;
  lastCheckInAt?: Date | null;
  wakeReason?: WakeReason;
  needsAttention?: boolean;
  recoveryReview?: Mission["recoveryReview"];
  currentActivity?: string | null;
  currentActivityAt?: Date | null;
  lastActivityAt?: Date | null;
  lastReportAt?: Date | null;
  consecutiveFailures?: number;
  stallCount?: number;
  dossier?: MissionDossier;
  plan?: MissionPlanStep[];
}

export interface TransitionMissionInput {
  id: string;
  /** Expected current status(es). Zero rows is a lost race, not a 500. */
  expected: MissionStatus | readonly MissionStatus[];
  to: MissionStatus;
  patch?: MissionTransitionPatch;
  /** Cancel an open blocker in the same transaction (pause/stop/reopen). */
  cancelOpenBlocker?: boolean;
  /** Defaults to true when `to` is terminal (a queued steer must not
   *  surface for a cancelled mission). */
  supersedePendingCommands?: boolean;
  /**
   * Worker-owned transitions only: the write succeeds only while this
   * worker still holds a LIVE lease (`lease_owner = $n AND
   * lease_expires_at > now()`), otherwise zero rows. Without it a stale
   * worker could transition the mission and clear the new owner's lease —
   * every worker transition releases the lease columns. Idle-state actions
   * from the routes omit it: they run on a mission nobody leases.
   */
  leaseOwner?: string;
  /** Journal rows written in the SAME transaction as the transition, so an
   *  idempotency marker (`report_processed`) can never be absent after the
   *  state it guards was committed. */
  events?: readonly {
    type: string;
    payload?: Record<string, unknown>;
    cycleId?: string | null;
  }[];
  /** Report title, mirrored onto the mission and its thread row in the same
   *  transaction (no "processed but untitled" crash window). */
  title?: string;
  /** One chat-facing message appended in the same transaction. */
  message?: Omit<AddMissionMessageInput, "missionId">;
  /** The mission's single open blocker, opened in the same transaction as the
   *  status transition (so a crash or lost lease cannot leave a blocked
   *  mission with no card, or a paused one with an orphan card). */
  blocker?: Omit<OpenBlockerInput, "missionId">;
  /** Park the live tool call atomically with its approval card. */
  parkApprovalCycleId?: string;
}

const NEEDS_ATTENTION_STATUSES: readonly MissionStatus[] = [
  "blocked",
  "failed",
  "completed",
  "paused",
];

export async function transitionMission(
  input: TransitionMissionInput,
): Promise<Mission | null> {
  return withTransaction((client) => transitionMissionTx(client, input));
}

export async function transitionMissionTx(
  client: PgQueryable,
  input: TransitionMissionInput,
): Promise<Mission | null> {
  // The claim path is the only writer allowed to make a mission running: it
  // also takes the lease and participates in the per-user cap. A generic
  // transition that wrote `running` without a lease would be lurched into
  // recovery as a crash (and would be invisible to the cap count).
  if (input.to === "running") {
    throw new MissionClaimRequiredError();
  }
  const expected = Array.isArray(input.expected)
    ? [...input.expected]
    : [input.expected];
  const placeholders = expected.map((_, i) => `$${i + 2}`).join(", ");
  const selectValues: unknown[] = [input.id, ...expected];
  let selectLeaseClause = "";
  if (input.leaseOwner !== undefined) {
    selectValues.push(input.leaseOwner);
    selectLeaseClause = ` AND lease_owner = $${selectValues.length}
       AND lease_expires_at > now()`;
  }
  const locked = await client.query<{ id: string; status: string; takeover_requested_at: Date | null; recovery_review: unknown }>(
    `SELECT id, status, takeover_requested_at, recovery_review FROM missions
     WHERE id = $1 AND status IN (${placeholders})${selectLeaseClause}
     FOR UPDATE`,
    selectValues,
  );
  const current = locked.rows[0];
  if (!current) return null;

  const ownerControl = !!current.takeover_requested_at && input.to !== "cancelled";
  const recoveryHold = (current.recovery_review || input.patch?.recoveryReview) && input.to !== "cancelled";
  if (ownerControl || recoveryHold) {
    input = {
      ...input,
      to: "paused",
      patch: {
        ...input.patch,
        pausedReason: ownerControl ? "user" : input.patch?.pausedReason === "stalled" ? "stalled" : "failures",
        currentActivity: ownerControl ? "You’re in control" : "Waiting for your recovery review",
      },
    };
  }
  if (input.parkApprovalCycleId) {
    const parked = await client.query(
      `UPDATE mission_cycles SET status = 'waiting_approval', report = NULL, report_discarded = TRUE
       WHERE id = $1 AND mission_id = $2 AND status = 'running' RETURNING id`,
      [input.parkApprovalCycleId, input.id],
    );
    if (!parked.rows.length) return null;
  }

  const from = missionStatusSchema.parse(current.status);
  assertMissionTransition(from, input.to);

  const patch = input.patch ?? {};
  if (input.to === "paused" && !patch.pausedReason) {
    // Defaulting to "error" would mislabel budget/failure/stall pauses and
    // make the resume path reset the wrong counter.
    throw new MissionPauseReasonRequiredError();
  }
  const setClauses = ["status = $2", "updated_at = now()"];
  if (input.to === "cancelled") setClauses.push("takeover_requested_at = NULL", "takeover_activity = NULL", "recovery_review = NULL");
  const values: unknown[] = [input.id, input.to];
  let param = 3;

  // A transition out of paused clears the stale reason; pausing carries the
  // required reason validated above.
  setClauses.push(`paused_reason = $${param++}`);
  values.push(
    input.to === "paused"
      ? patch.pausedReason
      : patch.pausedReason === undefined
        ? null
        : patch.pausedReason,
  );

  if (patch.recoveryReview && input.to !== "cancelled") {
    setClauses.push(`recovery_review = $${param++}::jsonb`);
    values.push(JSON.stringify(missionRecoveryReviewSchema.parse(patch.recoveryReview)));
  }
  if (patch.nextWakeAt !== undefined) {
    setClauses.push(`next_wake_at = $${param++}`);
    values.push(patch.nextWakeAt);
  } else if (input.to === "queued") {
    // A queued mission with a stale future wake is invisible to the claim
    // query. Entering queued always means "due now" unless told otherwise.
    setClauses.push(`next_wake_at = $${param++}`);
    values.push(new Date());
  }
  if (patch.nextCheckInAt !== undefined) {
    setClauses.push(`next_check_in_at = $${param++}`);
    values.push(patch.nextCheckInAt);
  }
  if (patch.workWakeAt !== undefined) {
    setClauses.push(`work_wake_at = $${param++}`);
    values.push(patch.workWakeAt);
  }
  if (patch.lastCheckInAt !== undefined) {
    setClauses.push(`last_check_in_at = $${param++}`);
    values.push(patch.lastCheckInAt);
  }
  if (patch.wakeReason !== undefined) {
    setClauses.push(`wake_reason = $${param++}`);
    values.push(patch.wakeReason);
  }
  setClauses.push(`needs_attention = $${param++}`);
  values.push(
    patch.needsAttention ?? NEEDS_ATTENTION_STATUSES.includes(input.to),
  );
  if (patch.currentActivity !== undefined) {
    setClauses.push(`current_activity = $${param++}`);
    values.push(patch.currentActivity);
  }
  if (patch.currentActivityAt !== undefined) {
    setClauses.push(`current_activity_at = $${param++}`);
    values.push(patch.currentActivityAt);
  }
  if (patch.lastActivityAt !== undefined) {
    setClauses.push(`last_activity_at = $${param++}`);
    values.push(patch.lastActivityAt);
  }
  if (patch.lastReportAt !== undefined) {
    setClauses.push(`last_report_at = $${param++}`);
    values.push(patch.lastReportAt);
  }
  if (patch.consecutiveFailures !== undefined) {
    setClauses.push(`consecutive_failures = $${param++}`);
    values.push(patch.consecutiveFailures);
  }
  if (patch.stallCount !== undefined) {
    setClauses.push(`stall_count = $${param++}`);
    values.push(patch.stallCount);
  }
  if (patch.dossier !== undefined) {
    setClauses.push(`dossier = $${param++}::jsonb`);
    values.push(JSON.stringify(missionDossierSchema.parse(patch.dossier)));
  }
  if (patch.plan !== undefined) {
    setClauses.push(`plan = $${param++}::jsonb`);
    values.push(JSON.stringify(missionPlanSchema.parse(patch.plan)));
  }

  // Leaving running always releases the lease: a paused/completed mission
  // must not keep an owner forever (recovery only scans running rows).
  setClauses.push(
    "lease_owner = NULL",
    "lease_expires_at = NULL",
    "lease_heartbeat_at = NULL",
  );

  let leaseClause = "";
  if (input.leaseOwner !== undefined) {
    leaseClause = ` AND lease_owner = $${param} AND lease_expires_at > now()`;
    values.push(input.leaseOwner);
    param += 1;
  }

  const result = await client.query<MissionRow>(
    `UPDATE missions SET ${setClauses.join(", ")}
     WHERE id = $1${leaseClause}
     RETURNING ${MISSION_COLUMNS}`,
    values,
  );
  const updated = result.rows[0];
  if (!updated) return null;

  if (!current.recovery_review && recoveryHold && patch.recoveryReview) {
    await appendMissionEventTx(client, input.id, patch.recoveryReview.cycleId, "recovery_needs_owner", {
      reviewId: patch.recoveryReview.id, reason: patch.recoveryReview.reason, tools: patch.recoveryReview.tools,
    });
  }
  if (ownerControl && from !== "paused") {
    await appendMissionEventTx(client, input.id, null, "takeover_started", {});
  }
  for (const event of input.events ?? []) {
    await appendMissionEventTx(
      client,
      input.id,
      event.cycleId ?? null,
      event.type,
      event.payload ?? {},
    );
  }

  if (input.title) {
    const trimmed = input.title.trim().slice(0, 120);
    if (trimmed) {
      const titled = await client.query<{ thread_id: string }>(
        `UPDATE missions SET title = $2, updated_at = now()
         WHERE id = $1 RETURNING thread_id`,
        [input.id, trimmed],
      );
      const threadId = titled.rows[0]?.thread_id;
      if (threadId) {
        await client.query(
          `UPDATE thread_metadata SET title = $2, updated_at = now()
           WHERE thread_id = $1`,
          [threadId, trimmed],
        );
      }
    }
  }

  if (input.message) {
    await addMissionMessageTx(client, {
      ...input.message,
      missionId: input.id,
    });
  }

  const terminal = ["completed", "failed", "cancelled"].includes(input.to);
  if (input.cancelOpenBlocker || terminal) {
    await client.query(
      `UPDATE mission_blockers SET status = 'cancelled', resolved_at = now()
       WHERE mission_id = $1 AND status = 'open'`,
      [input.id],
    );
  }

  if (terminal) {
    await client.query(
      `UPDATE mission_cycles SET status = 'interrupted', ended_at = now(), report_discarded = TRUE
       WHERE mission_id = $1 AND status = 'waiting_approval'`,
      [input.id],
    );
  }

  if (input.blocker) {
    const scoped = typeof input.blocker.payload?.taskId === "number";
    const pausedApproval = input.to === "paused" && input.parkApprovalCycleId;
    if (input.to !== "blocked" && !pausedApproval && !ownerControl && !recoveryHold &&
        !(scoped && ["queued", "waiting", "paused"].includes(input.to))) {
      throw new Error("Only task-specific requests can stay open during other work");
    }
    if (await getOpenMissionBlocker(input.id, client)) {
      throw new Error("Cannot replace an unanswered mission request");
    }
    await openMissionBlockerTx(client, {
      ...input.blocker,
      missionId: input.id,
    });
  }

  // Pending commands are only meaningful while a worker is running the
  // mission. Terminal transitions and running→paused/blocked settle them as
  // superseded; leaving pending rows behind lets a stale pause/stop fire
  // after a later resume or blocker resolve.
  const supersede =
    input.supersedePendingCommands ??
    (terminal ||
      (from === "running" &&
        (input.to === "paused" || input.to === "blocked")));
  if (supersede) {
    await client.query(
      `UPDATE mission_commands SET status = 'superseded', error = 'mission has left the running plane'
       WHERE mission_id = $1 AND status = 'pending'`,
      [input.id],
    );
  }

  return rowToMission(updated);
}

/**
 * Column-scoped non-status write for worker bookkeeping.
 *
 * Passing `leaseOwner` narrows the update to a live `running` mission owned by
 * that worker: a late per-tool activity write can then never overwrite the
 * settled activity/status after the cycle blocked, paused, or finished.
 */
export async function updateMissionActivity(
  id: string,
  fields: {
    currentActivity?: string | null;
    currentActivityAt?: Date | null;
    lastActivityAt?: Date | null;
  },
  options: { leaseOwner?: string } = {},
): Promise<void> {
  const setClauses: string[] = [];
  const values: unknown[] = [id];
  let param = 2;
  if (fields.currentActivity !== undefined) {
    setClauses.push(`current_activity = $${param++}`);
    values.push(fields.currentActivity);
  }
  if (fields.currentActivityAt !== undefined) {
    setClauses.push(`current_activity_at = $${param++}`);
    values.push(fields.currentActivityAt);
  }
  if (fields.lastActivityAt !== undefined) {
    setClauses.push(`last_activity_at = $${param++}`);
    values.push(fields.lastActivityAt);
  }
  if (setClauses.length === 0) return;
  let where = `id = $1`;
  if (options.leaseOwner !== undefined) {
    values.push(options.leaseOwner);
    where += ` AND status = 'running' AND lease_owner = $${param++}`;
  }
  await query(
    `UPDATE missions SET ${setClauses.join(", ")}, updated_at = now() WHERE ${where}`,
    values,
  );
}

/** Set the absolute cycle cap (top-up). Caller enforces the +500/lifetime
 *  caps and rate limit. */
export async function setMissionMaxCycles(
  id: string,
  maxCycles: number,
): Promise<Mission | null> {
  const result = await query<MissionRow>(
    `UPDATE missions SET max_cycles = $2, updated_at = now()
     WHERE id = $1 RETURNING ${MISSION_COLUMNS}`,
    [id, maxCycles],
  );
  return result.rows[0] ? rowToMission(result.rows[0]) : null;
}

/** Set the mission title and mirror it onto the thread row in one
 *  transaction (plan §8.5: a report's `title` updates both). */
export async function setMissionTitle(
  id: string,
  title: string,
): Promise<void> {
  const trimmed = title.trim().slice(0, 120);
  if (!trimmed) return;
  await withTransaction(async (client) => {
    const result = await client.query<{ thread_id: string }>(
      `UPDATE missions SET title = $2, updated_at = now()
       WHERE id = $1 RETURNING thread_id`,
      [id, trimmed],
    );
    const threadId = result.rows[0]?.thread_id;
    if (threadId) {
      await client.query(
        `UPDATE thread_metadata SET title = $2, updated_at = now()
         WHERE thread_id = $1`,
        [threadId, trimmed],
      );
    }
  });
}

export interface MissionSettingsPatch {
  toolPolicy?: MissionToolPolicy;
  spendingPolicy?: MissionSpendingPolicy;
  constraints?: string | null;
  schedule?: MissionSchedule | null;
  title?: string;
  emailNotifications?: boolean;
}

/** Only idle missions can change schedule. Serialize with claims so an
 *  in-flight report cannot overwrite a newly selected wake. */
export async function updateMissionSettings(
  id: string,
  patch: MissionSettingsPatch,
): Promise<Mission | null> {
  return withTransaction(async (client) => {
    const setClauses: string[] = ["updated_at = now()"];
    const values: unknown[] = [id];
    let param = 2;
    if (patch.title !== undefined) {
      setClauses.push(`title = $${param++}`);
      values.push(patch.title.trim().slice(0, 120));
    }
    let resumeSpending = false;
    if (patch.schedule !== undefined || patch.constraints !== undefined || patch.toolPolicy !== undefined ||
        patch.spendingPolicy !== undefined) {
      const mission = await getMission(id, {}, client);
      if (!mission || mission.status === "running") return null;
      if ((patch.schedule !== undefined || patch.constraints !== undefined) &&
          !["waiting", "paused", "blocked"].includes(mission.status)) return null;
      if (patch.spendingPolicy !== undefined) {
        const policy = missionSpendingSchema.parse(patch.spendingPolicy);
        const used = mission.spendingUsed ?? 0;
        if (policy.limit < used) throw new MissionSpendingBelowUsedError();
        setClauses.push(`spending_policy = $${param++}::jsonb`);
        values.push(JSON.stringify(policy));
        const pending = mission.spendingRequest;
        if (pending) {
          const price = operationAmount(policy, pending);
          const covered = price === undefined || used + price <= policy.limit;
          setClauses.push(`spending_request = $${param++}::jsonb`);
          values.push(covered ? null : JSON.stringify({ ...pending, amount: price }));
          resumeSpending = covered && mission.pausedReason === "spending" && hasBudgetHeadroom(mission);
        }
        await appendMissionEventTx(client, id, null, "spending_policy_changed", { limit: policy.limit });
      }
      if (patch.toolPolicy !== undefined) {
        setClauses.push(`tool_policy = $${param++}::jsonb`);
        values.push(JSON.stringify(missionToolPolicySchema.parse(patch.toolPolicy)));
        await appendMissionEventTx(client, id, null, "tool_policy_changed", {});
      }
      if (patch.constraints !== undefined) {
        // A confirmation resume continues the original tool call and prompt.
        // Never suggest that new instructions can change that pending action.
        if (mission.status === "blocked") return null;
        setClauses.push(`constraints = $${param++}`);
        values.push(patch.constraints);
      }
      if (patch.schedule !== undefined) {
        setClauses.push(`schedule = $${param++}::jsonb`);
        values.push(patch.schedule ? JSON.stringify(patch.schedule) : null);
        const checkIn = patch.schedule
          ? nextCheckIn(patch.schedule, new Date(), mission.quietHours)
          : null;
        setClauses.push(`next_check_in_at = $${param++}`);
        values.push(checkIn);
        // A finite wait already belongs to the agent. Preserve it when
        // enabling reminders, just like a pending recurring work wake.
        const work = mission.schedule ? mission.workWakeAt :
          mission.status === "waiting" ? mission.nextWakeAt : null;
        setClauses.push(`work_wake_at = $${param++}`);
        values.push(checkIn ? work : null);
        if (mission.status === "waiting") {
          setClauses.push(`next_wake_at = $${param++}`, "current_activity = NULL");
          const revisedWake = work && (!checkIn || work < checkIn) ? work : checkIn ?? mission.nextWakeAt;
          values.push(mission.wakeReason === "event" && mission.nextWakeAt < revisedWake
            ? mission.nextWakeAt : revisedWake);
        }
      }
      await appendMissionEventTx(client, id, null, "mission_settings_updated", {
        schedule: patch.schedule,
        constraintsChanged: patch.constraints !== undefined,
      });
    }
    if (patch.emailNotifications !== undefined) {
      setClauses.push(`email_notifications = $${param++}`);
      values.push(patch.emailNotifications);
    }
    const updated = await client.query<MissionRow>(
      `UPDATE missions SET ${setClauses.join(", ")}
       WHERE id = $1 RETURNING ${MISSION_COLUMNS}`,
      values,
    );
    const row = updated.rows[0];
    if (!row) return null;
    if (patch.title !== undefined) {
      await client.query(
        `UPDATE thread_metadata SET title = $2, updated_at = now()
         WHERE thread_id = $1`,
        [row.thread_id, patch.title.trim().slice(0, 120)],
      );
    }
    if (resumeSpending) {
      return transitionMissionTx(client, {
        id, expected: "paused", to: "queued",
        patch: { currentActivity: "Queued after spending limit review", needsAttention: false },
      });
    }
    return rowToMission(row);
  });
}

export class MissionSpendingBelowUsedError extends Error {
  readonly code = "MISSION_SPENDING_BELOW_USED";
}

/** Clear the needs-attention badge for the launcher. */
export async function markMissionSeen(id: string): Promise<Mission | null> {
  // Opening a mission clears its attention badge but must not count as
  // activity: bumping updated_at would reorder the sidebar every time a
  // user reviewed a completed mission.
  const result = await query<MissionRow>(
    `UPDATE missions SET needs_attention = false, has_unread_alert = false
     WHERE id = $1 RETURNING ${MISSION_COLUMNS}`,
    [id],
  );
  return result.rows[0] ? rowToMission(result.rows[0]) : null;
}

/**
 * Absolute budget top-up. The cap write and the optional resume of a
 * `budget`-paused mission commit together, so a crash cannot leave a
 * mission with a fresh cap but a stale budget pause (plan §6.4).
 */
export async function topUpMissionBudget(
  id: string,
  maxCycles: number,
): Promise<Mission | null> {
  return withTransaction(async (client) => {
    const updated = await client.query<MissionRow>(
      // GREATEST keeps concurrent top-ups monotonic: an absolute request
      // built from a stale read can never lower a cap another request just
      // raised.
      `UPDATE missions SET max_cycles = GREATEST(max_cycles, $2), updated_at = now()
       WHERE id = $1 RETURNING ${MISSION_COLUMNS}`,
      [id, maxCycles],
    );
    const row = updated.rows[0];
    if (!row) return null;
    const mission = rowToMission(row);
    if (mission.status !== "paused" || mission.pausedReason !== "budget") {
      return mission;
    }
    const resumed = await transitionMissionTx(client, {
      id,
      expected: "paused",
      to: "queued",
      patch: { wakeReason: "wake", needsAttention: false },
    });
    return resumed ?? mission;
  });
}

export type DeleteMissionResult =
  | {
      status: "deleted";
      missionId: string;
      threadId: string;
      /** Object keys captured before the cascade; delete after commit. */
      storageKeys: string[];
    }
  | { status: "not_found" }
  | { status: "live" };

/**
 * Delete a mission and its thread atomically (plan §9). The thread tables are
 * deleted with SQL rather than `runner.deleteThread()` — the runner's owner
 * check reads a process-local cache and misses directly-inserted mission
 * threads. The `deleted_threads` tombstone stops the id from being run again.
 *
 * Artifact rows cascade with the mission; their object keys are captured in
 * this transaction so the caller can remove the bytes after commit.
 */
export async function deleteMissionForUser(
  id: string,
  userId: string,
  orgId: string,
): Promise<DeleteMissionResult> {
  return withTransaction(async (client) => {
    const locked = await client.query<{
      thread_id: string;
      lease_owner: string | null;
      lease_live: boolean;
    }>(
      `SELECT thread_id, lease_owner,
              (lease_owner IS NOT NULL AND lease_expires_at > now()) AS lease_live
       FROM missions
       WHERE id = $1 AND user_id = $2 AND org_id = $3
       FOR UPDATE`,
      [id, userId, orgId],
    );
    const row = locked.rows[0];
    if (!row) return { status: "not_found" as const };
    if (row.lease_live) return { status: "live" as const };

    // Capture object keys before the mission row cascades the metadata rows.
    const artifacts = await client.query<{ storage_key: string }>(
      `SELECT storage_key FROM artifacts WHERE mission_id = $1`,
      [id],
    );

    // The mission row cascades cycles/events/messages/blockers/commands.
    await client.query(`DELETE FROM agent_runs WHERE thread_id = $1`, [
      row.thread_id,
    ]);
    await client.query(`DELETE FROM run_state WHERE thread_id = $1`, [
      row.thread_id,
    ]);
    await client.query(`DELETE FROM thread_messages WHERE thread_id = $1`, [
      row.thread_id,
    ]);
    await client.query(`DELETE FROM thread_metadata WHERE thread_id = $1`, [
      row.thread_id,
    ]);
    await client.query(
      `INSERT INTO deleted_threads (thread_id) VALUES ($1)
       ON CONFLICT (thread_id) DO NOTHING`,
      [row.thread_id],
    );
    await client.query(`DELETE FROM missions WHERE id = $1`, [id]);
    return {
      status: "deleted" as const,
      missionId: id,
      threadId: row.thread_id,
      storageKeys: artifacts.rows.map((artifact) => artifact.storage_key),
    };
  });
}

/** Locally refresh the launcher snapshot from the member row (worker §8.3). */
export async function refreshMissionOwnerSnapshot(
  id: string,
  snapshot: { name: string; email: string | null; role: string },
): Promise<void> {
  await query(
    `UPDATE missions SET user_name = $2, user_email = $3, user_role = $4, updated_at = now()
     WHERE id = $1`,
    [id, snapshot.name, snapshot.email, snapshot.role],
  );
}

/* ---------------------------------------------------------------------- */
/* Cycles                                                                 */
/* ---------------------------------------------------------------------- */

export interface CreateCycleInput {
  missionId: string;
  /** The worker that holds the mission lease. A cycle cannot start without it. */
  workerId: string;
  runId: string;
  platformKeyRun?: boolean;
  /** Resume a parked tool after intervening cycles, preserving sequence order. */
  resumeFrom?: string;
  /** Maximum queued messages to consume for this prompt. */
  maxMessages?: number;
}

export interface CreatedCycle {
  cycle: MissionCycle;
  openBlocker: MissionBlocker | null;
  /** Messages consumed for this cycle's prompt, oldest first. */
  messages: MissionMessage[];
  /** Bounded, already settled progress since the last owner report. */
  checkInHistory: string[];
  triggerEvents: MissionTriggerEvent[];
  mission: Mission;
}

/**
 * Start a cycle: seq = max+1, budget increment, wake reason copied from the
 * mission (then reset to "wake"), and queued messages claimed exactly once —
 * all in one transaction. The caller must still own the lease: a zombie
 * worker whose lease expired must not add a second in-flight cycle or spend
 * budget. A cycle cannot start past `max_cycles`; the conditional increment
 * is the authoritative guard (the worker's pre-check can race a budget
 * top-up/down only in the safe direction).
 */
export async function createMissionCycle(
  input: CreateCycleInput,
): Promise<CreatedCycle> {
  return withTransaction(async (client) => {
    const locked = await client.query<MissionRow & { lease_live: boolean }>(
      `SELECT ${MISSION_COLUMNS}, lease_expires_at > now() AS lease_live
       FROM missions WHERE id = $1 FOR UPDATE`,
      [input.missionId],
    );
    const missionRow = locked.rows[0];
    if (!missionRow) {
      throw new Error(`Mission ${input.missionId} not found`);
    }
    const mission = rowToMission(missionRow);
    if (mission.status !== "running" || mission.leaseOwner !== input.workerId) {
      throw new MissionLeaseLostError(input.missionId);
    }
    // Lease liveness is compared in the database clock so app/DB skew can
    // neither resurrect an expired lease nor reject a live one.
    if (!missionRow.lease_live) {
      throw new MissionLeaseLostError(input.missionId);
    }
    if (mission.takeover || mission.recoveryReview) throw new MissionTakeoverRequestedError();
    if (mission.cyclesUsed >= mission.maxCycles) {
      throw new MissionBudgetExhaustedError();
    }
    const openBlocker = await getOpenMissionBlocker(input.missionId, client);
    const held = openBlocker?.payload.taskId;
    const pendingTaskId = typeof held === "number" ? held : null;
    const inFlight = await client.query<{ id: string; status: string }>(
      `SELECT id, status FROM mission_cycles
       WHERE mission_id = $1 AND status IN ('running','waiting_approval')
       FOR UPDATE`,
      [input.missionId],
    );
    for (const row of inFlight.rows) {
      if (row.status === "waiting_approval" && (
        (pendingTaskId && openBlocker?.cycleId === row.id && openBlocker.kind === "approval") ||
        (input.resumeFrom === row.id && !openBlocker)
      )) continue;
      throw new MissionCycleInFlightError(input.missionId, row.id);
    }
    let resumedRecoveryTools: unknown = [];
    if (input.resumeFrom) {
      const parked = await client.query<{ recovery_tools: unknown }>(
        `UPDATE mission_cycles SET status = 'completed', ended_at = now()
         WHERE id = $1 AND mission_id = $2 AND status = 'waiting_approval'
         RETURNING recovery_tools`, [input.resumeFrom, input.missionId],
      );
      if (!parked.rows[0]) throw new Error("Approval is no longer waiting");
      resumedRecoveryTools = parked.rows[0].recovery_tools;
    }

    const seqResult = await client.query<{ seq: number | string }>(
      `SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM mission_cycles WHERE mission_id = $1`,
      [input.missionId],
    );
    const seq = Number(seqResult.rows[0]?.seq ?? 1);
    const cycleId = randomUUID();
    const cycleRow = await client.query<CycleRow>(
      `INSERT INTO mission_cycles (
         id, mission_id, seq, run_id, status, wake_reason, platform_key_run,
         pending_task_id, resumed_from, recovery_tools
       ) VALUES ($1,$2,$3,$4,'running',$5,$6,$7,$8,$9::jsonb)
       RETURNING id, mission_id, seq, run_id, status, wake_reason,
                 platform_key_run, pending_task_id, resumed_from, report, error, uncertain, recovery_tools, recovery_resolved_at, started_at, ended_at`,
      [
        cycleId,
        input.missionId,
        seq,
        input.runId,
        input.resumeFrom ? "approval_resolved" : mission.wakeReason,
        input.platformKeyRun ?? false,
        pendingTaskId,
        input.resumeFrom ?? null,
        JSON.stringify(resumedRecoveryTools),
      ],
    );

    const updated = await client.query<MissionRow>(
      `UPDATE missions SET
         status = 'running',
         cycles_used = cycles_used + 1,
         last_cycle_start = now(),
         wake_reason = 'wake',
         current_activity = $2,
         current_activity_at = now(),
         last_activity_at = now(),
         updated_at = now()
       WHERE id = $1
       RETURNING ${MISSION_COLUMNS}`,
      [input.missionId, "Starting a cycle"],
    );

    if (input.resumeFrom) {
      await client.query(
        `UPDATE mission_trigger_deliveries SET cycle_id = $2
         WHERE cycle_id = $1 AND processed_at IS NULL`,
        [input.resumeFrom, cycleId],
      );
    }
    const triggerEvents = input.resumeFrom ? [] : await claimTriggerEventsTx(client, input.missionId, cycleId);
    const messages = input.resumeFrom ? [] : await claimPendingMessagesTx(
      client,
      input.missionId,
      cycleId,
      input.maxMessages ?? 100,
    );

    await appendMissionEventTx(client, input.missionId, cycleId, "cycle_started", {
      cycleId,
      seq,
      wakeReason: input.resumeFrom ? "approval_resolved" : mission.wakeReason,
      platformKeyRun: input.platformKeyRun ?? false,
    });

    const cycle = rowToCycle(cycleRow.rows[0]);
    const checkInHistory: string[] = [];
    if (checkInDue(mission, cycle.startedAt)) {
      // Read only settled summaries, never raw tool results or unprocessed
      // callbacks. Event IDs keep the boundary stable across clock skew.
      const progress = await client.query<{ created_at: Date; summary: string }>(
        `SELECT created_at, payload->>'summary' AS summary
         FROM mission_events
         WHERE mission_id = $1 AND type = 'report_processed'
           AND payload->>'checkIn' = 'false'
           AND id > COALESCE((
             SELECT MAX(id) FROM mission_events
             WHERE mission_id = $1 AND type = 'report_processed'
               AND payload->>'checkIn' = 'true'
           ), 0)
         ORDER BY id DESC LIMIT 20`,
        [mission.id],
      );
      for (const row of progress.rows.reverse()) {
        if (row.summary) checkInHistory.push(`${row.created_at.toISOString()} ${row.summary.slice(0, 300)}`);
      }
    }
    return {
      cycle,
      openBlocker,
      messages,
      triggerEvents,
      checkInHistory,
      mission: rowToMission(updated.rows[0]),
    };
  });
}

export async function getMissionCycle(
  cycleId: string,
  client: PgQueryable = getPoolOrTestClient(),
): Promise<MissionCycle | null> {
  const result = await client.query<CycleRow>(
    `SELECT id, mission_id, seq, run_id, status, wake_reason, platform_key_run,
            pending_task_id, resumed_from, report, error, uncertain, recovery_tools, recovery_resolved_at, started_at, ended_at
     FROM mission_cycles WHERE id = $1`,
    [cycleId],
  );
  return result.rows[0] ? rowToCycle(result.rows[0]) : null;
}

/** Independent work can put other completed cycles after a paused call. */
export async function getWaitingApprovalCycle(missionId: string): Promise<MissionCycle | null> {
  const result = await query<CycleRow>(
    `SELECT id, mission_id, seq, run_id, status, wake_reason, platform_key_run,
            pending_task_id, resumed_from, report, error, uncertain, recovery_tools, recovery_resolved_at, started_at, ended_at
     FROM mission_cycles WHERE mission_id = $1 AND status = 'waiting_approval'
     ORDER BY seq DESC LIMIT 1`, [missionId],
  );
  return result.rows[0] ? rowToCycle(result.rows[0]) : null;
}

export async function getLatestMissionCycle(
  missionId: string,
): Promise<MissionCycle | null> {
  const result = await query<CycleRow>(
    `SELECT id, mission_id, seq, run_id, status, wake_reason, platform_key_run,
            pending_task_id, resumed_from, report, error, uncertain, recovery_tools, recovery_resolved_at, started_at, ended_at
     FROM mission_cycles WHERE mission_id = $1
     ORDER BY seq DESC LIMIT 1`,
    [missionId],
  );
  return result.rows[0] ? rowToCycle(result.rows[0]) : null;
}

/** The most recent cycle that HAS a report, regardless of its terminal
 *  status — a late callback must not be lost (§8.5). */
export async function getLatestReportedCycle(
  missionId: string,
): Promise<MissionCycle | null> {
  const result = await query<CycleRow>(
    `SELECT id, mission_id, seq, run_id, status, wake_reason, platform_key_run,
            pending_task_id, resumed_from, report, error, uncertain, recovery_tools, recovery_resolved_at, started_at, ended_at
     FROM mission_cycles
     WHERE mission_id = $1 AND report IS NOT NULL AND report_discarded = FALSE
     ORDER BY seq DESC LIMIT 1`,
    [missionId],
  );
  return result.rows[0] ? rowToCycle(result.rows[0]) : null;
}

export async function listMissionCycles(
  missionId: string,
  limit = 50,
): Promise<MissionCycle[]> {
  const result = await query<CycleRow>(
    `SELECT id, mission_id, seq, run_id, status, wake_reason, platform_key_run,
            pending_task_id, resumed_from, report, error, uncertain, recovery_tools, recovery_resolved_at, started_at, ended_at
     FROM mission_cycles WHERE mission_id = $1
     ORDER BY seq DESC LIMIT $2`,
    [missionId, limit],
  );
  return result.rows.map(rowToCycle);
}

/**
 * Store a report only if the cycle has none yet. This is the callback's
 * durable, idempotent write: a late report is accepted, but it can never
 * overwrite the report the worker already processed (or reopen a mission).
 */
export async function setCycleReportIfAbsent(
  cycleId: string,
  report: unknown,
): Promise<boolean> {
  const validated = missionReportSchema.parse(report);
  const result = await query(
    `UPDATE mission_cycles SET report = $2::jsonb
     WHERE id = $1 AND report IS NULL AND report_discarded = FALSE`,
    [cycleId, JSON.stringify(validated)],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * A user stop/interrupt wins over a report that landed before the signal:
 * clear the stored report and mark the cycle so a late callback cannot write
 * one back and the next claim does not reconcile it.
 */
export async function discardMissionCycleReport(
  cycleId: string,
  client: PgQueryable = getPoolOrTestClient(),
): Promise<void> {
  await client.query(
    `UPDATE mission_cycles
     SET report = NULL, report_discarded = TRUE
     WHERE id = $1`,
    [cycleId],
  );
}

/** Replace a stored report with its secret-scrubbed copy (worker-side after
 *  the gate resolves the per-run secrets to redact). */
export async function replaceMissionCycleReport(
  cycleId: string,
  report: unknown,
): Promise<void> {
  const validated = missionReportSchema.parse(report);
  await query(
    `UPDATE mission_cycles SET report = $2::jsonb WHERE id = $1`,
    [cycleId, JSON.stringify(validated)],
  );
}

/**
 * Settle a cycle. Guarded on `status = 'running'`: a late finish from a
 * worker that already lost its lease must not overwrite the `interrupted` /
 * `uncertain` row recovery wrote (that signal drives the next prompt's
 * "verify external state" instruction). `waiting_approval` is not an end:
 * the cycle stays resumable and its `ended_at` remains null.
 */
export async function finishMissionCycle(
  cycleId: string,
  status: MissionCycleStatus,
  fields: { error?: string | null; uncertain?: boolean; report?: unknown } = {},
  client: PgQueryable = getPoolOrTestClient(),
): Promise<boolean> {
  const sets = ["status = $2"];
  const values: unknown[] = [cycleId, status];
  let param = 3;
  if (status !== "waiting_approval") {
    sets.push("ended_at = now()");
  }
  if (fields.error !== undefined) {
    sets.push(`error = $${param++}`);
    values.push(fields.error);
  }
  if (fields.uncertain !== undefined) {
    sets.push(`uncertain = $${param++}`);
    values.push(fields.uncertain);
  }
  if (fields.report !== undefined) {
    // A second writer never replaces the authoritative report.
    const validated = missionReportSchema.parse(fields.report);
    sets.push(`report = COALESCE(report, $${param++}::jsonb)`);
    values.push(JSON.stringify(validated));
  }
  const result = await client.query(
    `UPDATE mission_cycles SET ${sets.join(", ")}
     WHERE id = $1 AND status = 'running'`,
    values,
  );
  return (result.rowCount ?? 0) > 0;
}

export async function updateCycleRunId(
  cycleId: string,
  runId: string,
): Promise<void> {
  await query(`UPDATE mission_cycles SET run_id = $2 WHERE id = $1`, [
    cycleId,
    runId,
  ]);
}

/** Flip a waiting_approval cycle back to running for an approval resume. */
export async function resumeWaitingApprovalCycle(
  cycleId: string,
  runId: string,
  wakeReason: WakeReason = "approval_resolved",
): Promise<void> {
  await withTransaction((client) =>
    resumeWaitingApprovalCycleTx(client, cycleId, runId, wakeReason),
  );
}

export async function resumeWaitingApprovalCycleTx(
  client: PgQueryable,
  cycleId: string,
  runId: string,
  wakeReason: WakeReason = "approval_resolved",
): Promise<void> {
  const validated = wakeReasonSchema.parse(wakeReason);
  await client.query(
    `UPDATE mission_cycles SET
       status = 'running', run_id = $2, wake_reason = $3,
       ended_at = NULL, error = NULL
     WHERE id = $1 AND status = 'waiting_approval'`,
    [cycleId, runId, validated],
  );
}

export interface ResumeApprovalCycleInput {
  missionId: string;
  cycleId: string;
  workerId: string;
  /** Fresh run id for the resume request (the paused run id already exists). */
  runId: string;
}

export interface ResumedApprovalCycle {
  cycle: MissionCycle;
  mission: Mission;
}

/**
 * Start the resume run for a `waiting_approval` cycle. This is the worker's
 * cycle-start path for an approval: it re-checks the live lease and budget,
 * flips the existing cycle back to `running` with the new run id, and charges
 * the resumed model run exactly once — all in one transaction. A generic
 * `transitionMission`/`resumeWaitingApprovalCycle` cannot do this safely:
 * budget + lease + cycle state must move together, or a stale worker could
 * resume a cycle someone else recovered.
 */
export async function resumeMissionCycleForApproval(
  input: ResumeApprovalCycleInput,
): Promise<ResumedApprovalCycle> {
  return withTransaction(async (client) => {
    const locked = await client.query<MissionRow & { lease_live: boolean }>(
      `SELECT ${MISSION_COLUMNS}, lease_expires_at > now() AS lease_live
       FROM missions WHERE id = $1 FOR UPDATE`,
      [input.missionId],
    );
    const missionRow = locked.rows[0];
    if (!missionRow) {
      throw new Error(`Mission ${input.missionId} not found`);
    }
    const mission = rowToMission(missionRow);
    if (
      mission.status !== "running" ||
      mission.leaseOwner !== input.workerId ||
      !missionRow.lease_live
    ) {
      throw new MissionLeaseLostError(input.missionId);
    }
    if (mission.takeover || mission.recoveryReview) throw new MissionTakeoverRequestedError();
    if (mission.cyclesUsed >= mission.maxCycles) {
      throw new MissionBudgetExhaustedError();
    }

    const resumed = await client.query<CycleRow>(
      `UPDATE mission_cycles SET
         status = 'running', run_id = $3, wake_reason = 'approval_resolved',
         ended_at = NULL, error = NULL, report_discarded = FALSE
       WHERE id = $1 AND mission_id = $2 AND status = 'waiting_approval'
       RETURNING id, mission_id, seq, run_id, status, wake_reason,
                 platform_key_run, pending_task_id, resumed_from, report, error, uncertain, recovery_tools, recovery_resolved_at, started_at, ended_at`,
      [input.cycleId, input.missionId, input.runId],
    );
    const cycleRow = resumed.rows[0];
    if (!cycleRow) {
      throw new Error(
        `Mission cycle ${input.cycleId} is not waiting for approval`,
      );
    }

    const updated = await client.query<MissionRow>(
      `UPDATE missions SET
         status = 'running',
         cycles_used = cycles_used + 1,
         last_cycle_start = now(),
         wake_reason = 'wake',
         current_activity = $2,
         current_activity_at = now(),
         last_activity_at = now(),
         updated_at = now()
       WHERE id = $1
       RETURNING ${MISSION_COLUMNS}`,
      [input.missionId, "Resuming an approved action"],
    );

    return {
      cycle: rowToCycle(cycleRow),
      mission: rowToMission(updated.rows[0]),
    };
  });
}

/* ---------------------------------------------------------------------- */
/* Leases                                                                 */
/* ---------------------------------------------------------------------- */

export async function releaseMissionLease(
  missionId: string,
  owner: string,
): Promise<boolean> {
  const result = await query(
    `UPDATE missions SET
       lease_owner = NULL, lease_expires_at = NULL, lease_heartbeat_at = NULL,
       updated_at = now()
     WHERE id = $1 AND lease_owner = $2`,
    [missionId, owner],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function heartbeatMissionLease(
  missionId: string,
  owner: string,
  ttlMs: number,
): Promise<Date | null> {
  const result = await query<{ lease_expires_at: Date | string }>(
    `UPDATE missions SET
       lease_expires_at = now() + ($3 || ' milliseconds')::interval,
       lease_heartbeat_at = now(),
       updated_at = now()
     WHERE id = $1 AND lease_owner = $2
     RETURNING lease_expires_at`,
    [missionId, owner, String(ttlMs)],
  );
  const row = result.rows[0];
  return row ? asDate(row.lease_expires_at) : null;
}

/* ---------------------------------------------------------------------- */
/* Messages                                                               */
/* ---------------------------------------------------------------------- */

export interface AddMissionMessageInput {
  missionId: string;
  cycleId?: string | null;
  role: MissionMessageRole;
  kind?: MissionMessageKind;
  content: string;
  metadata?: Record<string, unknown>;
  /** false → pending, consumed by the next cycle prompt. Defaults to false
   *  for a `user` steer and true for every other row: an assistant summary
   *  must never be replayed as queued user input. */
  consumed?: boolean;
}

export async function addMissionMessageTx(
  client: PgQueryable,
  input: AddMissionMessageInput,
): Promise<MissionMessage> {
  const content = input.content.slice(0, MAX_MESSAGE_CHARS);
  const consumed = input.consumed ?? input.role !== "user";
  const result = await client.query<MessageRow>(
    `INSERT INTO mission_messages (
       id, mission_id, cycle_id, role, kind, content, metadata, consumed_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)
     RETURNING id, seq, mission_id, cycle_id, role, kind, content, metadata,
               consumed_at, created_at`,
    [
      randomUUID(),
      input.missionId,
      input.cycleId ?? null,
      input.role,
      missionMessageKindSchema.parse(input.kind ?? "message"),
      content,
      JSON.stringify(input.metadata ?? {}),
      consumed ? new Date() : null,
    ],
  );
  return rowToMessage(result.rows[0]);
}

export async function addMissionMessage(
  input: AddMissionMessageInput,
): Promise<MissionMessage> {
  return withTransaction((client) => addMissionMessageTx(client, input));
}

export async function listMissionMessages(
  missionId: string,
  options: { limit?: number; beforeId?: string } = {},
): Promise<MissionMessage[]> {
  const limit = options.limit ?? 50;
  const result = await query<MessageRow>(
    `SELECT id, seq, mission_id, cycle_id, role, kind, content, metadata,
            consumed_at, created_at
     FROM mission_messages
     WHERE mission_id = $1
       AND ($3::text IS NULL OR seq < (
         SELECT seq FROM mission_messages WHERE id = $3 AND mission_id = $1
       ))
     ORDER BY seq DESC
     LIMIT $2`,
    [missionId, limit, options.beforeId ?? null],
  );
  return result.rows.map(rowToMessage).reverse();
}

/** Messages newer than a sequence cursor, oldest first — the incremental
 *  poll path for the combined detail endpoint (`messagesAfter`). */
export async function listMissionMessagesAfter(
  missionId: string,
  afterSeq: number,
  limit = 100,
): Promise<MissionMessage[]> {
  const result = await query<MessageRow>(
    `SELECT id, seq, mission_id, cycle_id, role, kind, content, metadata,
            consumed_at, created_at
     FROM mission_messages
     WHERE mission_id = $1 AND seq > $2
     ORDER BY seq ASC
     LIMIT $3`,
    [missionId, afterSeq, limit],
  );
  return result.rows.map(rowToMessage);
}

/**
 * Consume pending USER messages for a cycle exactly once. The UPDATE
 * re-checks `consumed_at IS NULL`, so two callers cannot both claim the same
 * row; assistant/system rows are never pending input. A crash after the
 * prompt is built cannot re-inject the message into a later cycle (recovery
 * explicitly clears the stamp for its own cycle when it marks a cycle
 * interrupted).
 */
async function claimPendingMessagesTx(
  client: PgQueryable,
  missionId: string,
  cycleId: string,
  limit: number,
): Promise<MissionMessage[]> {
  const result = await client.query<MessageRow>(
    `UPDATE mission_messages SET consumed_at = now(), cycle_id = $2
     WHERE id IN (
       SELECT id FROM mission_messages
       WHERE mission_id = $1
         AND consumed_at IS NULL
         AND role = 'user'
         AND kind IN ('steer','message')
       ORDER BY CASE WHEN metadata->>'handoff' = 'true' THEN 0 ELSE 1 END, seq ASC
       LIMIT $3
     )
     AND consumed_at IS NULL
     RETURNING id, seq, mission_id, cycle_id, role, kind, content, metadata,
               consumed_at, created_at`,
    [missionId, cycleId, limit],
  );
  return result.rows
    .sort((a, b) => Number(a.seq) - Number(b.seq))
    .map(rowToMessage);
}

/** Claim pending messages outside a cycle-start transaction (tests/recovery
 *  helpers). Worker prompt building uses createMissionCycle's claim. */
export async function claimPendingMessages(
  missionId: string,
  cycleId: string,
  limit = 100,
): Promise<MissionMessage[]> {
  return withTransaction((client) =>
    claimPendingMessagesTx(client, missionId, cycleId, limit),
  );
}

/** Recovery: make this cycle's consumed USER messages pending again so the
 *  next prompt redelivers them (at-least-once beats losing a steer). */
export async function redeliverCycleMessages(cycleId: string): Promise<number> {
  return withTransaction((client) => redeliverCycleMessagesTx(client, cycleId));
}

export async function redeliverCycleMessagesTx(client: PgQueryable, cycleId: string): Promise<number> {
  const result = await client.query(
    `UPDATE mission_messages SET consumed_at = NULL, cycle_id = NULL
     WHERE cycle_id = $1 AND role = 'user' AND kind IN ('steer','message')`,
    [cycleId],
  );
  await releaseTriggerEvents(cycleId, client);
  return result.rowCount ?? 0;
}

/* ---------------------------------------------------------------------- */
/* Events                                                                 */
/* ---------------------------------------------------------------------- */

const UTF8_ENCODER = new TextEncoder();

function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).length;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (utf8ByteLength(text) <= maxBytes) return text;
  let bytes = 0;
  let out = "";
  for (const char of text) {
    const size = utf8ByteLength(char);
    if (bytes + size > maxBytes) break;
    out += char;
    bytes += size;
  }
  return out;
}

function shrinkUtf8(text: string, ratio: number): string {
  const chars = [...text];
  const keep = Math.max(0, Math.floor(chars.length * ratio));
  return chars.slice(0, keep).join("");
}

function boundEventPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const size = serializedBytes(payload);
  if (Number.isFinite(size) && size <= MAX_EVENT_PAYLOAD_BYTES) return payload;
  let text: string;
  try {
    const encoded = JSON.stringify(payload);
    text = typeof encoded === "string" ? encoded : "null";
  } catch {
    // BigInt/circular payload — unrepresentable is treated as oversized.
    return { truncated: true, reason: "unserializable" };
  }
  // The preview is itself JSON-encoded inside the envelope, so quotes and
  // control characters can double or triple its size. Shrink until the whole
  // envelope fits the byte cap, not just the raw text slice.
  let preview = truncateUtf8(text, MAX_EVENT_PAYLOAD_BYTES - 256);
  const bounded = (): Record<string, unknown> => ({
    truncated: true,
    bytes: Number.isFinite(size) ? size : null,
    preview,
  });
  while (preview && serializedBytes(bounded()) > MAX_EVENT_PAYLOAD_BYTES) {
    preview = shrinkUtf8(preview, 0.8);
  }
  return bounded();
}

/** Transaction-scoped journal write, so a state change and its audit row
 *  commit together (also used by the artifact insert). */
export async function appendMissionEventTx(
  client: PgQueryable,
  missionId: string,
  cycleId: string | null,
  type: string,
  payload: Record<string, unknown>,
): Promise<MissionEvent> {
  const result = await client.query<EventRow>(
    `INSERT INTO mission_events (mission_id, cycle_id, type, payload)
     VALUES ($1,$2,$3,$4::jsonb)
     RETURNING id, mission_id, cycle_id, type, payload, created_at`,
    [missionId, cycleId, type, JSON.stringify(boundEventPayload(payload))],
  );
  // Keep the newest 2,000 rows per mission. Cheap with the (mission_id, id)
  // index; a long-running mission must not be able to fill the table.
  await client.query(
    `DELETE FROM mission_events
     WHERE mission_id = $1
       AND id NOT IN (
         SELECT id FROM mission_events
         WHERE mission_id = $1
         ORDER BY id DESC
         LIMIT 2000
       )`,
    [missionId],
  );
  return rowToEvent(result.rows[0]);
}

export async function appendMissionEvent(
  missionId: string,
  type: string,
  payload: Record<string, unknown> = {},
  cycleId: string | null = null,
): Promise<MissionEvent> {
  return withTransaction((client) =>
    appendMissionEventTx(client, missionId, cycleId, type, payload),
  );
}

export async function listMissionEvents(
  missionId: string,
  options: {
    afterId?: number;
    beforeId?: number;
    limit?: number;
    ascending?: boolean;
  } = {},
): Promise<MissionEvent[]> {
  const limit = options.limit ?? 200;
  const ascending = options.ascending ?? true;
  const after = options.afterId ?? 0;
  const params: unknown[] = [missionId, after];
  let where = `mission_id = $1 AND id > $2`;
  if (options.beforeId !== undefined) {
    params.push(options.beforeId);
    where += ` AND id < $${params.length}`;
  }
  params.push(limit);
  const result = await query<EventRow>(
    `SELECT id, mission_id, cycle_id, type, payload, created_at
     FROM mission_events
     WHERE ${where}
     ORDER BY id ${ascending ? "ASC" : "DESC"}
     LIMIT $${params.length}`,
    params,
  );
  return result.rows.map(rowToEvent);
}

/** The newest event of one type (optionally for one cycle). Used for
 *  idempotency and progress checks that must not be evicted by the 2,000-row
 *  event retention cap. */
export async function getLatestMissionEvent(
  missionId: string,
  type: string,
  options: { cycleId?: string | null } = {},
): Promise<MissionEvent | null> {
  const params: unknown[] = [missionId, type];
  let where = `mission_id = $1 AND type = $2`;
  if (options.cycleId !== undefined) {
    if (options.cycleId === null) {
      where += ` AND cycle_id IS NULL`;
    } else {
      params.push(options.cycleId);
      where += ` AND cycle_id = $${params.length}`;
    }
  }
  const result = await query<EventRow>(
    `SELECT id, mission_id, cycle_id, type, payload, created_at
     FROM mission_events
     WHERE ${where}
     ORDER BY id DESC
     LIMIT 1`,
    params,
  );
  return result.rows[0] ? rowToEvent(result.rows[0]) : null;
}

/* ---------------------------------------------------------------------- */
/* Blockers                                                               */
/* ---------------------------------------------------------------------- */

export interface OpenBlockerInput {
  missionId: string;
  cycleId?: string | null;
  kind: BlockerKind;
  title: string;
  detail: string;
  payload?: Record<string, unknown>;
}

/**
 * Open (or replace) the mission's single open blocker. The partial unique
 * index guarantees one open row; this transaction first locks the mission
 * row, because with no existing open blocker there is no blocker row to lock
 * and two concurrent first-opens would race the index. Updating rather than
 * inserting is deliberate: a second blocked report can only be a new request
 * for the same mission, and the user should see the current one.
 */
export async function openMissionBlocker(
  input: OpenBlockerInput,
): Promise<MissionBlocker> {
  return withTransaction((client) =>
    openMissionBlockerTx(client, input),
  );
}

export async function openMissionBlockerTx(
  client: PgQueryable,
  input: OpenBlockerInput,
): Promise<MissionBlocker> {
  const payload = boundEventPayload(input.payload ?? {});
  // Serialize every open/replace for this mission (including the first one,
  // where there is no open blocker row to lock).
  await client.query(`SELECT 1 FROM missions WHERE id = $1 FOR UPDATE`, [
    input.missionId,
  ]);
  const existing = await client.query<{ id: string }>(
    `SELECT id FROM mission_blockers
     WHERE mission_id = $1 AND status = 'open'
     FOR UPDATE`,
    [input.missionId],
  );
  if (existing.rows[0]) {
    const updated = await client.query<BlockerRow>(
      `UPDATE mission_blockers SET
         cycle_id = $2, kind = $3, title = $4, detail = $5, payload = $6::jsonb
       WHERE id = $1
       RETURNING id, mission_id, cycle_id, kind, status, title, detail,
                 payload, resolution, resolved_by, resolved_at, created_at`,
      [
        existing.rows[0].id,
        input.cycleId ?? null,
        input.kind,
        input.title,
        input.detail,
        JSON.stringify(payload),
      ],
    );
    return rowToBlocker(updated.rows[0]);
  }
  const inserted = await client.query<BlockerRow>(
    `INSERT INTO mission_blockers (
       id, mission_id, cycle_id, kind, status, title, detail, payload
     ) VALUES ($1,$2,$3,$4,'open',$5,$6,$7::jsonb)
     RETURNING id, mission_id, cycle_id, kind, status, title, detail,
               payload, resolution, resolved_by, resolved_at, created_at`,
    [
      randomUUID(),
      input.missionId,
      input.cycleId ?? null,
      input.kind,
      input.title,
      input.detail,
      JSON.stringify(payload),
    ],
  );
  return rowToBlocker(inserted.rows[0]);
}

export async function getOpenMissionBlocker(
  missionId: string,
  client: PgQueryable = getPoolOrTestClient(),
): Promise<MissionBlocker | null> {
  const result = await client.query<BlockerRow>(
    `SELECT id, mission_id, cycle_id, kind, status, title, detail, payload,
            resolution, resolved_by, resolved_at, created_at
     FROM mission_blockers WHERE mission_id = $1 AND status = 'open'`,
    [missionId],
  );
  return result.rows[0] ? rowToBlocker(result.rows[0]) : null;
}

export async function listMissionBlockers(
  missionId: string,
  limit = 50,
): Promise<MissionBlocker[]> {
  const result = await query<BlockerRow>(
    `SELECT id, mission_id, cycle_id, kind, status, title, detail, payload,
            resolution, resolved_by, resolved_at, created_at
     FROM mission_blockers WHERE mission_id = $1
     ORDER BY created_at DESC LIMIT $2`,
    [missionId, limit],
  );
  return result.rows.map(rowToBlocker);
}

/** The resolved approval for one cycle, independent of how many blockers the
 *  mission has accumulated (listMissionBlockers is capped and newest-first). */
export async function findResolvedApprovalBlocker(
  missionId: string,
  cycleId: string,
): Promise<MissionBlocker | null> {
  const result = await query<BlockerRow>(
    `SELECT id, mission_id, cycle_id, kind, status, title, detail, payload,
            resolution, resolved_by, resolved_at, created_at
     FROM mission_blockers
     WHERE mission_id = $1
       AND kind = 'approval'
       AND status = 'resolved'
       AND cycle_id = $2
     ORDER BY created_at DESC
     LIMIT 1`,
    [missionId, cycleId],
  );
  return result.rows[0] ? rowToBlocker(result.rows[0]) : null;
}

/** Resolve the open blocker. Returns null when it is not open (already
 *  resolved/superseded) — the blocker route maps that to a 404, and the
 *  mission-state race to a 409. */
export async function resolveMissionBlocker(
  missionId: string,
  blockerId: string,
  resolution: Record<string, unknown>,
  resolvedBy: string | null,
): Promise<MissionBlocker | null> {
  return withTransaction((client) =>
    resolveMissionBlockerTx(client, missionId, blockerId, resolution, resolvedBy),
  );
}

/** Transaction-scoped resolve, so a route can resolve the blocker and move
 *  the mission in one commit (and in the same lock order as open). */
export async function resolveMissionBlockerTx(
  client: PgQueryable,
  missionId: string,
  blockerId: string,
  resolution: Record<string, unknown>,
  resolvedBy: string | null,
): Promise<MissionBlocker | null> {
  const validated = blockerResolutionSchema.parse(resolution);
  const result = await client.query<BlockerRow>(
    `UPDATE mission_blockers SET
       status = 'resolved', resolution = $3::jsonb, resolved_by = $4,
       resolved_at = now()
     WHERE id = $1 AND mission_id = $2 AND status = 'open'
     RETURNING id, mission_id, cycle_id, kind, status, title, detail, payload,
               resolution, resolved_by, resolved_at, created_at`,
    [blockerId, missionId, JSON.stringify(validated), resolvedBy],
  );
  return result.rows[0] ? rowToBlocker(result.rows[0]) : null;
}

export async function cancelOpenMissionBlocker(
  missionId: string,
): Promise<string | null> {
  return withTransaction((client) =>
    cancelOpenMissionBlockerTx(client, missionId),
  );
}

export async function cancelOpenMissionBlockerTx(
  client: PgQueryable,
  missionId: string,
): Promise<string | null> {
  const result = await client.query<{ id: string }>(
    `UPDATE mission_blockers SET status = 'cancelled', resolved_at = now()
     WHERE mission_id = $1 AND status = 'open'
     RETURNING id`,
    [missionId],
  );
  return result.rows[0]?.id ?? null;
}

/** Resolve the approval blocker with the accepted/denied decision. The
 *  approval route moves the mission to `queued` in the same transaction. */
export async function recordApprovalDecision(
  missionId: string,
  blockerId: string,
  decision: Record<string, unknown>,
  resolvedBy: string | null,
): Promise<MissionBlocker | null> {
  return withTransaction((client) =>
    recordApprovalDecisionTx(client, missionId, blockerId, decision, resolvedBy),
  );
}

export async function recordApprovalDecisionTx(
  client: PgQueryable,
  missionId: string,
  blockerId: string,
  decision: Record<string, unknown>,
  resolvedBy: string | null,
): Promise<MissionBlocker | null> {
  return resolveMissionBlockerTx(
    client,
    missionId,
    blockerId,
    decision,
    resolvedBy,
  );
}

/* ---------------------------------------------------------------------- */
/* Commands                                                               */
/* ---------------------------------------------------------------------- */

export async function enqueueMissionCommand(
  missionId: string,
  type: MissionCommandType,
  payload: Record<string, unknown> = {},
  client: PgQueryable = getPoolOrTestClient(),
): Promise<MissionCommand> {
  const validatedType = missionCommandTypeSchema.parse(type);
  const validatedPayload = missionCommandPayloadSchema.parse(payload);
  const result = await client.query<CommandRow>(
    `INSERT INTO mission_commands (mission_id, type, payload)
     VALUES ($1,$2,$3::jsonb)
     RETURNING id, mission_id, type, payload, status, error, created_at, applied_at`,
    [missionId, validatedType, JSON.stringify(validatedPayload)],
  );
  return rowToCommand(result.rows[0]);
}

/** Idle-state audit row: the transition already happened synchronously, so
 *  the command is recorded as applied in the same transaction. */
export async function recordAppliedMissionCommand(
  client: PgQueryable,
  missionId: string,
  type: MissionCommandType,
  payload: Record<string, unknown> = {},
): Promise<void> {
  const validatedType = missionCommandTypeSchema.parse(type);
  const validatedPayload = missionCommandPayloadSchema.parse(payload);
  await client.query(
    `INSERT INTO mission_commands (mission_id, type, payload, status, applied_at)
     VALUES ($1,$2,$3::jsonb,'applied',now())`,
    [missionId, validatedType, JSON.stringify(validatedPayload)],
  );
}

export async function listPendingMissionCommands(
  missionId: string,
): Promise<MissionCommand[]> {
  const result = await query<CommandRow>(
    `SELECT id, mission_id, type, payload, status, error, created_at, applied_at
     FROM mission_commands
     WHERE mission_id = $1 AND status = 'pending'
     ORDER BY id ASC`,
    [missionId],
  );
  return result.rows.map(rowToCommand);
}

/** Apply + stamp in one statement. Returns false when another worker already
 *  applied it (idempotent replay). */
export async function markMissionCommandApplied(
  commandId: number,
  options: { supersededByTransition?: boolean } = {},
): Promise<boolean> {
  // A terminal transition (`stop`) supersedes every pending command in the
  // same transaction. The command that CAUSED that transition was applied,
  // not superseded, so the worker may claim it back from `superseded`.
  const result = await query(
    `UPDATE mission_commands SET status = 'applied', applied_at = now(), error = NULL
     WHERE id = $1
       AND (status = 'pending' OR ($2 AND status = 'superseded'))`,
    [commandId, options.supersededByTransition === true],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function markMissionCommandSuperseded(
  commandId: number,
  error: string,
): Promise<void> {
  await query(
    `UPDATE mission_commands SET status = 'superseded', error = $2
     WHERE id = $1 AND status = 'pending'`,
    [commandId, error.slice(0, 2000)],
  );
}

export async function supersedePendingMissionCommands(
  missionId: string,
  error = "mission has left the running plane",
): Promise<number> {
  const result = await query(
    `UPDATE mission_commands SET status = 'superseded', error = $2
     WHERE mission_id = $1 AND status = 'pending'`,
    [missionId, error],
  );
  return result.rowCount ?? 0;
}

/* ---------------------------------------------------------------------- */
/* Rule helpers                                                           */
/* ---------------------------------------------------------------------- */

/** Active missions count toward the creation cap; terminal ones do not. */
export function missionCountsTowardActiveCap(status: MissionStatus): boolean {
  return ["queued", "running", "waiting", "blocked", "paused"].includes(status);
}

/** Exposed for the approval route: a mission is resumable when there is
 *  budget headroom. */
export function hasBudgetHeadroom(mission: Pick<Mission, "cyclesUsed" | "maxCycles">): boolean {
  return mission.cyclesUsed < mission.maxCycles;
}
