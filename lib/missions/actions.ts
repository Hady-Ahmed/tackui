/**
 * Idle-state mission actions (plan §6.3/§9).
 *
 * A mission that no worker leases is controlled synchronously: the route
 * performs the transition in one transaction, and (when the target runs) a
 * queued message rides along in the same transaction. A `running` mission is
 * controlled through durable commands instead — the worker applies them on
 * its poll or at the cycle boundary. Keeping those two planes separate is
 * what stops a pause from deadlocking behind the cycle it is trying to stop.
 */

import {
  addMissionMessageTx,
  appendMissionEventTx,
  getMission,
  countActiveMissionsTx,
  deleteMissionForUser,
  enqueueMissionCommand,
  getMissionForUser,
  getOpenMissionBlocker,
  hasBudgetHeadroom,
  markMissionCommandSuperseded,
  markMissionSeen,
  resolveMissionBlockerTx,
  redeliverCycleMessagesTx,
  topUpMissionBudget,
  transitionMission,
  transitionMissionTx,
  updateMissionSettings,
  withUserMissionLock,
  type DeleteMissionResult,
  type MissionSettingsPatch,
} from "./store";
import {
  TERMINAL_MISSION_STATUSES,
  type Mission,
  type MissionBlocker,
  type MissionStatus,
} from "./types";
import {
  MISSION_LIFETIME_BUDGET_CAP,
  MISSION_MAX_BUDGET_STEP,
} from "./limits";
import {
  getCredentialDecrypted,
  listCredentials,
  setCredential,
} from "@/lib/credentials/credential-store";
import { withKeyedLock, KeyedLockUnavailableError } from "@/lib/db/keyed-lock";
import { query, withTransaction, type PgQueryable } from "@/lib/db/pg";
import { logWarn } from "@/lib/log/error";
import { deleteObject } from "@/lib/storage/client";
import {
  connectionProviderMeta,
  connectionReadiness,
  getConnection,
  isConnectionProvider,
} from "@/lib/integrations/connections";
import { appSlugForTool } from "@/lib/integrations/composio/contract";
import { getActiveAppConnections } from "@/lib/integrations/composio/store";
import {
  isCredentialFieldKey,
  isCredentialProvider,
  normalizeMissionBlocker,
  readToolBlockerRequest,
} from "./blockers";
import { AgentosError, BuilderValidationError } from "@/lib/agents/builder";
import { validateMissionSetup } from "./execution";
import { evaluateToolBlocker } from "./resolver";
import { approvalToolCallIds, isMissionAppTool } from "./setup";

export type MissionActionErrorCode =
  | "MISSION_NOT_FOUND"
  | "MISSION_INVALID_STATE"
  | "MISSION_BUDGET_EXHAUSTED"
  | "MISSION_BUDGET_STEP"
  | "MISSION_LIMIT"
  | "MISSION_LIVE"
  | "MISSION_BLOCKER_NOT_FOUND"
  | "MISSION_BLOCKER_KIND"
  | "MISSION_BLOCKER_UNRESOLVED"
  | "MISSION_BLOCKER_RESOLUTION_INVALID"
  | "MISSION_RESOLVER_UNAVAILABLE"
  | "MISSION_RETRY_LATER"
  | "MISSION_TOOL_DENIED"
  | "MISSION_SETUP_INVALID";

export class MissionActionError extends Error {
  readonly code: MissionActionErrorCode;
  readonly status: number;

  constructor(
    status: number,
    code: MissionActionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "MissionActionError";
    this.status = status;
    this.code = code;
  }
}

export interface MissionActor {
  userId: string;
  orgId: string;
}

const DEFAULT_ACTIVE_MISSION_LIMIT = 5;

/**
 * Active missions allowed per user. "Active" is the plan's set
 * (queued/running/waiting/blocked/paused); terminal missions do not count.
 * Read at call time so a self-host operator can tune it without a build.
 */
export function activeMissionLimit(): number {
  const raw = Number(process.env.MISSION_ACTIVE_LIMIT);
  return Number.isInteger(raw) && raw > 0
    ? raw
    : DEFAULT_ACTIVE_MISSION_LIMIT;
}

function notFound(): never {
  throw new MissionActionError(404, "MISSION_NOT_FOUND", "Mission not found");
}

function invalidState(mission: Mission, action: string): never {
  throw new MissionActionError(
    409,
    "MISSION_INVALID_STATE",
    `Cannot ${action} a mission that is ${mission.status}.`,
  );
}

async function loadMission(
  actor: MissionActor,
  id: string,
): Promise<Mission> {
  const mission = await getMissionForUser(id, actor.userId, actor.orgId);
  if (!mission) notFound();
  return mission;
}

async function reload(
  actor: MissionActor,
  id: string,
): Promise<Mission> {
  const mission = await getMissionForUser(id, actor.userId, actor.orgId);
  if (!mission) notFound();
  return mission;
}

/**
 * Queue a running-plane command and close the tiny claim/completion race:
 * if the mission left the running plane (terminal, or paused/blocked) before/
 * just after the insert, the command is superseded instead of surviving into
 * a later resume/reopen (a stale `stop` would cancel the resumed mission).
 * Queued/waiting remain valid: the next claim applies the command at start.
 */
async function enqueueWhileRunning(
  actor: MissionActor,
  id: string,
  type: "pause" | "stop" | "interrupt",
): Promise<Mission> {
  const command = await enqueueMissionCommand(id, type);
  const current = await reload(actor, id);
  if (
    TERMINAL_MISSION_STATUSES.includes(current.status) ||
    current.status === "paused" ||
    current.status === "blocked"
  ) {
    await markMissionCommandSuperseded(
      command.id,
      "mission already left the running plane",
    );
  }
  return current;
}

function idleOrRunning(
  status: MissionStatus,
  ...allowed: MissionStatus[]
): boolean {
  return status === "running" || allowed.includes(status);
}

/**
 * Pause. Task requests survive a pause so the owner can still reply.
 * A running mission gets a command and finishes its current cycle normally.
 */
export async function pauseMission(
  actor: MissionActor,
  id: string,
): Promise<Mission> {
  const mission = await loadMission(actor, id);
  if (mission.status === "running") {
    return enqueueWhileRunning(actor, id, "pause");
  }
  if (!idleOrRunning(mission.status, "queued", "waiting", "blocked")) {
    invalidState(mission, "pause");
  }
  const updated = await transitionMission({
    id,
    expected: mission.status,
    to: "paused",
    patch: {
      pausedReason: "user",
      needsAttention: false,
      currentActivity: "Paused by you",
      currentActivityAt: new Date(),
    },
    cancelOpenBlocker: mission.status === "blocked" && !(await getOpenMissionBlocker(id))?.payload.taskId,
  });
  if (updated) return updated;
  // A worker may have claimed the mission between the read and the write.
  const current = await reload(actor, id);
  if (current.status === "running") {
    return enqueueWhileRunning(actor, id, "pause");
  }
  if (current.status === "paused") return current;
  invalidState(current, "pause");
}

/** Resume a paused mission. Budget pauses need headroom (top up first). */
export async function resumeMission(
  actor: MissionActor,
  id: string,
): Promise<Mission> {
  return withTransaction(async (client) => {
    const mission = await getMission(id, actor, client);
    if (!mission) notFound();
    if (mission.status !== "paused" || mission.takeover) {
      if (mission.takeover) {
        throw new MissionActionError(409, "MISSION_INVALID_STATE", "Use Hand back to return control to the agent.");
      }
      invalidState(mission, "resume");
    }
    checkRecoveryReview(mission);
    checkResumeBudget(mission);
    return (await transitionMissionTx(client, {
      id,
      expected: "paused",
      to: "queued",
      patch: {
        wakeReason: "wake",
        needsAttention: false,
        consecutiveFailures: mission.pausedReason === "failures" ? 0 : mission.consecutiveFailures,
        stallCount: mission.pausedReason === "stalled" ? 0 : mission.stallCount,
        currentActivity: "Queued to resume",
        currentActivityAt: new Date(),
      },
    }))!;
  });
}

function checkRecoveryReview(mission: Mission) {
  if (mission.recoveryReview) {
    throw new MissionActionError(409, "MISSION_INVALID_STATE", "Review the failed work before returning control to the agent.");
  }
}

function checkResumeBudget(mission: Mission) {
  if (!hasBudgetHeadroom(mission)) {
    throw new MissionActionError(409, "MISSION_BUDGET_EXHAUSTED", "The mission's cycle budget is exhausted. Top up the budget first.");
  }
}

/** Hold dispatch immediately. Let the worker wind down a running cycle. */
export async function takeOverMission(actor: MissionActor, id: string): Promise<Mission> {
  return withTransaction(async (client) => {
    const mission = await getMission(id, actor, client);
    if (!mission) notFound();
    if (TERMINAL_MISSION_STATUSES.includes(mission.status)) invalidState(mission, "take over");
    if (mission.takeover) return mission;

    await client.query(
      `UPDATE missions SET takeover_requested_at = now(), takeover_activity = current_activity,
         updated_at = now()
       WHERE id = $1`, [id],
    );
    await appendMissionEventTx(client, id, null, "takeover_requested", {});
    if (mission.status === "running") {
      await enqueueMissionCommand(id, "interrupt", { takeover: true }, client);
    } else {
      if (mission.status === "paused") await appendMissionEventTx(client, id, null, "takeover_started", {});
      return (await transitionMissionTx(client, {
        id, expected: mission.status, to: "paused", patch: { pausedReason: "user" },
      }))!;
    }
    // The caller already holds the row lock.
    return (await getMission(id, actor, client))!;
  });
}

/** Resume with a fresh prompt so manual changes are seen before any tool call. */
export async function handBackMission(
  actor: MissionActor, id: string, handoff: { requestedAt: string; note?: string },
): Promise<Mission> {
  return withTransaction(async (client) => {
    const mission = await getMission(id, actor, client);
    if (!mission) notFound();
    if (!mission.takeover || mission.status !== "paused") invalidState(mission, "hand back");
    if (mission.takeover.requestedAt.toISOString() !== handoff.requestedAt) {
      throw new MissionActionError(409, "MISSION_INVALID_STATE", "Control changed. Review the current takeover before handing it back.");
    }
    checkRecoveryReview(mission);
    checkResumeBudget(mission);

    const retiredApprovals = await retireParkedApprovals(client, id);
    await client.query("UPDATE missions SET takeover_requested_at = NULL, takeover_activity = NULL WHERE id = $1", [id]);
    return (await transitionMissionTx(client, {
      id, expected: "paused", to: "queued",
      patch: { wakeReason: "steer", currentActivity: "Queued after your handoff", needsAttention: false },
      message: {
        role: "user", kind: "message", consumed: false, metadata: { handoff: true },
        content: [
          "Owner handoff. Review my updates and verify external state before acting. Reconcile the plan and avoid repeating work already completed.",
          ...(retiredApprovals ? ["A previous tool confirmation was retired. Request a fresh approval if that action is still needed."] : []),
          ...(handoff.note ? [handoff.note] : []),
        ].join("\n\n"),
      },
      events: [{ type: "mission_handed_back", payload: { retiredApprovals } }],
    }))!;
  });
}

async function retireParkedApprovals(client: PgQueryable, id: string): Promise<number> {
  // A confirmation parked before manual work refers to stale arguments.
  // Preserve the audit trail and let the next fresh cycle propose the action again.
  const parked = await client.query<{ id: string }>(
    `UPDATE mission_cycles SET status = 'interrupted', ended_at = now(),
       uncertain = TRUE, report = NULL, report_discarded = TRUE
     WHERE mission_id = $1 AND status = 'waiting_approval' RETURNING id`, [id],
  );
  for (const cycle of parked.rows) {
    await client.query(
      `UPDATE mission_blockers SET status = 'cancelled', resolved_at = now()
       WHERE mission_id = $1 AND cycle_id = $2 AND kind = 'approval' AND status = 'open'`,
      [id, cycle.id],
    );
    await redeliverCycleMessagesTx(client, cycle.id);
  }
  return parked.rows.length;
}

/** Resolve exactly the review the owner saw. A stale tab cannot clear a later failure. */
export async function reviewMissionFailure(
  actor: MissionActor, id: string, review: { reviewId: string; note: string },
): Promise<Mission> {
  return withTransaction(async (client) => {
    const mission = await getMission(id, actor, client);
    if (!mission) notFound();
    if (mission.status !== "paused" || mission.recoveryReview?.id !== review.reviewId) {
      throw new MissionActionError(409, "MISSION_INVALID_STATE", "This recovery review is no longer open.");
    }
    const retiredApprovals = await retireParkedApprovals(client, id);
    await client.query(
      "UPDATE mission_cycles SET recovery_resolved_at = now() WHERE id = $1 AND mission_id = $2",
      [mission.recoveryReview.cycleId, id],
    );
    await client.query("UPDATE missions SET recovery_review = NULL WHERE id = $1", [id]);

    const pausedReason = mission.takeover ? "user"
      : hasBudgetHeadroom(mission) ? null : "budget";
    return (await transitionMissionTx(client, {
      id, expected: "paused", to: pausedReason ? "paused" : "queued",
      patch: {
        ...(pausedReason ? { pausedReason } : {}),
        wakeReason: "steer",
        consecutiveFailures: 0, stallCount: 0,
        needsAttention: !!pausedReason && pausedReason !== "user",
        currentActivity: pausedReason === "user" ? "You’re in control"
          : pausedReason ? "Waiting for budget approval" : "Queued after your recovery review",
      },
      message: {
        role: "user", kind: "message", consumed: false, metadata: { handoff: true, recovery: true },
        content: [
          "Owner recovery review. Check the current external state and the verified outcomes below. Do not repeat completed actions.",
          ...(retiredApprovals ? ["Request fresh approval if a previous tool confirmation is still needed."] : []),
          review.note,
        ].join("\n\n"),
      },
      events: [{ type: "recovery_reviewed", cycleId: mission.recoveryReview.cycleId, payload: { reviewId: review.reviewId, retiredApprovals } }],
    }))!;
  });
}

/**
 * Stop now. Idle missions cancel synchronously; a running mission gets a
 * command that stops the run and cancels it. Terminal missions cannot stop.
 */
export async function stopMission(
  actor: MissionActor,
  id: string,
): Promise<Mission> {
  const mission = await loadMission(actor, id);
  if (mission.status === "running") {
    return enqueueWhileRunning(actor, id, "stop");
  }
  if (
    mission.status === "completed" ||
    mission.status === "failed" ||
    mission.status === "cancelled"
  ) {
    invalidState(mission, "stop");
  }
  const updated = await transitionMission({
    id,
    expected: mission.status,
    to: "cancelled",
    patch: {
      currentActivity: "Stopped by you",
      currentActivityAt: new Date(),
    },
    cancelOpenBlocker: true,
  });
  if (updated) return updated;
  const current = await reload(actor, id);
  if (current.status === "running") {
    return enqueueWhileRunning(actor, id, "stop");
  }
  if (current.status === "cancelled") return current;
  invalidState(current, "stop");
}

export interface SteerInput {
  message: string;
  interrupt?: boolean;
}

/**
 * Steer. Queued/waiting missions wake immediately with the message pending;
 * running missions store it for the next prompt (optionally interrupting the
 * current run); blocked/paused missions only store it — their blocker card or
 * Resume remains the action that starts the next cycle.
 */
export async function steerMission(
  actor: MissionActor,
  id: string,
  input: SteerInput,
): Promise<Mission> {
  return withTransaction(async (client) => {
    // Serialize delivery with cycle start and report settlement. A message
    // either reaches this prompt, queues a follow-up, or sees the new status.
    const mission = await getMission(id, actor, client);
    if (!mission) notFound();
    if (TERMINAL_MISSION_STATUSES.includes(mission.status)) {
      invalidState(mission, "steer");
    }
    await addMissionMessageTx(client, {
      missionId: id,
      role: "user",
      kind: "steer",
      content: input.message,
      consumed: false,
    });
    if (mission.status === "queued" || mission.status === "waiting") {
      const updated = await transitionMissionTx(client, {
        id,
        expected: mission.status,
        to: "queued",
        patch: {
          wakeReason: "steer",
          nextWakeAt: new Date(),
          needsAttention: false,
          currentActivity: "Queued for your message",
          currentActivityAt: new Date(),
        },
      });
      if (!updated) invalidState(mission, "steer");
      return updated;
    }
    if (mission.status === "running" && input.interrupt && !mission.takeover) {
      await enqueueMissionCommand(id, "interrupt", {}, client);
    }
    return mission;
  });
}

/**
 * Reopen a completed mission with an optional reply. The active-cap check and
 * the transition + queued message share one transaction under the same
 * per-user advisory lock a worker claim uses.
 */
export async function reopenMission(
  actor: MissionActor,
  id: string,
  message?: string,
): Promise<Mission> {
  const mission = await loadMission(actor, id);
  if (mission.status !== "completed") invalidState(mission, "reopen");
  if (!hasBudgetHeadroom(mission)) {
    throw new MissionActionError(
      409,
      "MISSION_BUDGET_EXHAUSTED",
      "The mission's cycle budget is exhausted. Top up the budget first.",
    );
  }

  const updated = await withUserMissionLock(actor.userId, async (client) => {
    if ((await countActiveMissionsTx(client, actor.userId)) >= activeMissionLimit()) {
      throw new MissionActionError(
        409,
        "MISSION_LIMIT",
        `You already have ${activeMissionLimit()} active missions.`,
      );
    }
    return transitionMissionTx(client, {
      id,
      expected: "completed",
      to: "queued",
      patch: {
        wakeReason: "reopen",
        needsAttention: false,
        currentActivity: "Reopened",
        currentActivityAt: new Date(),
      },
      message: message
        ? {
            role: "user",
            kind: "steer",
            content: message,
            consumed: false,
          }
        : undefined,
    });
  });
  if (updated) return updated;
  const current = await reload(actor, id);
  invalidState(current, "reopen");
}

/** Retry a failed mission (terminal → active, subject to the same cap). */
export async function retryMission(
  actor: MissionActor,
  id: string,
): Promise<Mission> {
  const mission = await loadMission(actor, id);
  if (mission.status !== "failed") invalidState(mission, "retry");
  if (!hasBudgetHeadroom(mission)) {
    throw new MissionActionError(
      409,
      "MISSION_BUDGET_EXHAUSTED",
      "The mission's cycle budget is exhausted. Top up the budget first.",
    );
  }

  const updated = await withUserMissionLock(actor.userId, async (client) => {
    if ((await countActiveMissionsTx(client, actor.userId)) >= activeMissionLimit()) {
      throw new MissionActionError(
        409,
        "MISSION_LIMIT",
        `You already have ${activeMissionLimit()} active missions.`,
      );
    }
    return transitionMissionTx(client, {
      id,
      expected: "failed",
      to: "queued",
      patch: {
        wakeReason: "retry",
        needsAttention: false,
        consecutiveFailures: 0,
        currentActivity: "Queued to retry",
        currentActivityAt: new Date(),
      },
    });
  });
  if (updated) return updated;
  const current = await reload(actor, id);
  invalidState(current, "retry");
}

/**
 * Absolute budget top-up. At most +500 per request; lifetime cap 2000.
 * Resuming a budget-paused mission is atomic with the cap write.
 */
export async function topUpBudget(
  actor: MissionActor,
  id: string,
  maxCycles: number,
): Promise<Mission> {
  const mission = await loadMission(actor, id);
  if (maxCycles < mission.maxCycles) {
    throw new MissionActionError(
      400,
      "MISSION_BUDGET_STEP",
      `maxCycles cannot be lower than the current cap (${mission.maxCycles}).`,
    );
  }
  // An absolute cap is replayable: a retried request that already succeeded
  // is a no-op, not an error.
  if (maxCycles === mission.maxCycles) return mission;
  if (maxCycles - mission.maxCycles > MISSION_MAX_BUDGET_STEP) {
    throw new MissionActionError(
      400,
      "MISSION_BUDGET_STEP",
      `A top-up can add at most ${MISSION_MAX_BUDGET_STEP} cycles.`,
    );
  }
  if (maxCycles > MISSION_LIFETIME_BUDGET_CAP) {
    throw new MissionActionError(
      400,
      "MISSION_BUDGET_STEP",
      `The lifetime budget cap is ${MISSION_LIFETIME_BUDGET_CAP} cycles.`,
    );
  }
  const updated = await topUpMissionBudget(id, maxCycles);
  if (!updated) notFound();
  return updated;
}

export async function updateMission(
  actor: MissionActor,
  id: string,
  patch: MissionSettingsPatch,
): Promise<Mission> {
  const mission = await loadMission(actor, id);
  if (patch.model !== undefined || patch.tools !== undefined) {
    try {
      await validateMissionSetup(actor.orgId, patch.model ?? mission.model, patch.tools ?? mission.tools, mission.tools);
    } catch (error) {
      if (error instanceof BuilderValidationError || error instanceof AgentosError) {
        throw new MissionActionError(error instanceof AgentosError ? error.status : 400, "MISSION_SETUP_INVALID", error.message);
      }
      throw error;
    }
  }
  const updated = await updateMissionSettings(id, patch);
  if (!updated && (patch.tools !== undefined || patch.model !== undefined || patch.ownerAlerts !== undefined)) {
    invalidState(await reload(actor, id), "change the setup for");
  }
  if (!updated && (patch.schedule !== undefined || patch.constraints !== undefined)) {
    invalidState(await reload(actor, id), "change the instructions or schedule for");
  }
  if (!updated) notFound();
  return updated;
}

function blockerNotFound(): never {
  throw new MissionActionError(
    404,
    "MISSION_BLOCKER_NOT_FOUND",
    "That blocker is no longer open.",
  );
}

/**
 * The user-visible answer that must reach the agent's next prompt. A blocker
 * resolution is not only a state change: for `needs_input` the answers are
 * the whole point, and the dossier's queued-message section is how the next
 * cycle receives them. Inserting it in the resolve transaction means a crash
 * cannot leave the mission queued without the answer.
 */
/**
 * Display name for a blocker's provider. A connection provider uses its
 * public label; any other provider slug (secret blockers are not limited to
 * the connection registry) is shown as-is.
 */
function providerLabel(provider: string): string {
  return isConnectionProvider(provider)
    ? connectionProviderMeta(provider).label
    : appSlugForTool(provider) ?? provider;
}

function blockerResolutionMessage(
  kind: MissionBlocker["kind"],
  normalized: ReturnType<typeof normalizeMissionBlocker>,
  resolution: Record<string, unknown>,
): string | null {
  if (kind === "input") {
    const raw = resolution.values;
    const values =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : {};
    const lines = normalized.questions.flatMap((question) => {
      const value = values[question.key];
      return typeof value === "string" && value.trim()
        ? [`- ${question.label}: ${value.trim()}`]
        : [];
    });
    return lines.length > 0
      ? `Answers to your questions:\n${lines.join("\n")}`
      : null;
  }
  if (kind === "secret" && normalized.provider) {
    return `I saved the ${providerLabel(normalized.provider)} credential.`;
  }
  if (kind === "connection" && normalized.provider) {
    return `I connected my ${normalized.providerLabel ?? providerLabel(normalized.provider)} account.`;
  }
  return null;
}

async function loadOpenBlocker(
  missionId: string,
  blockerId: string,
): Promise<MissionBlocker> {
  const blocker = await getOpenMissionBlocker(missionId);
  if (!blocker || blocker.id !== blockerId) blockerNotFound();
  return blocker;
}

function resolveTransition(
  missionId: string,
  blocker: MissionBlocker,
  resolution: Record<string, unknown>,
  resolvedBy: string,
  message: string | null,
  approval?: { action: string; accepted: boolean; toolLevel: boolean; toolCallIds?: string[] },
) {
  return async (client: PgQueryable): Promise<Mission> => {
    // Serialize with cycle start and settlement. Never release a worker's
    // lease or resume a user pause just because the answer arrived.
    const current = await getMission(missionId, { userId: resolvedBy }, client);
    if (!current) notFound();
    const taskId = blocker.payload.taskId;
    const scoped = typeof taskId === "number";
    if ((current.takeover || current.recoveryReview) && approval?.toolLevel) {
      throw new MissionActionError(409, "MISSION_INVALID_STATE", "Hand back control before approving a new tool call.");
    }
    const pausedInput = current.status === "paused" && (approval?.toolLevel || current.takeover);
    if (current.status !== "blocked" && !pausedInput &&
        (!scoped || TERMINAL_MISSION_STATUSES.includes(current.status))) {
      invalidState(current, "resolve a request on");
    }
    if (approval?.accepted && blocker.payload.argumentsOmitted === true) {
      throw new MissionActionError(409, "MISSION_TOOL_DENIED",
        "The full arguments could not be displayed. Deny this request and ask for a smaller call.");
    }
    if (approval && !hasBudgetHeadroom(current)) {
      throw new MissionActionError(409, "MISSION_BUDGET_EXHAUSTED",
        "The mission's cycle budget is exhausted. Top up before deciding.");
    }
    const resolved = await resolveMissionBlockerTx(
      client, missionId, blocker.id, resolution, resolvedBy,
    );
    if (!resolved) blockerNotFound();
    const reason = approval ? "approval_resolved" : "blocker_resolved";
    await appendMissionEventTx(client, missionId, blocker.cycleId, reason, {
      blockerId: blocker.id, ...(approval ?? { kind: blocker.kind }),
      ...(scoped ? { taskId } : {}),
    });
    // Pending user messages force a follow-up even when the independent
    // cycle was about to go to sleep. Tool decisions still travel only via
    // the authenticated approval row and the original tool call id.
    if (message || scoped) {
      const body = message ?? (approval?.toolLevel
        ? "A tool decision was recorded. Verify its outcome before continuing."
        : "The request was resolved. Recheck the task.");
      await addMissionMessageTx(client, {
        missionId, role: "user", kind: "message", consumed: false,
        content: scoped ? `Task #${taskId}: ${body}` : body,
      });
    }
    if (current.status === "running" || current.status === "paused") return current;
    const updated = await transitionMissionTx(client, {
      id: missionId, expected: current.status, to: "queued",
      patch: {
        wakeReason: reason, nextWakeAt: new Date(), needsAttention: false,
        currentActivity: approval
          ? approval.toolLevel ? "Queued to deliver your decision"
            : approval.accepted ? "Queued after your approval" : "Queued after your denial"
          : "Queued after you resolved a blocker",
        currentActivityAt: new Date(), lastActivityAt: new Date(),
      },
    });
    if (!updated) invalidState(current, "resolve a request on");
    return updated;
  };
}

/**
 * Resolve the mission's open request. Independent work may still be running.
 *
 * `needs_secret` blockers cannot be resolved through this route — the
 * write-only secret route saves the value and then resolves. `needs_tool`
 * re-runs the deterministic resolver; `needs_input` requires every declared
 * question to be answered.
 */
export async function resolveBlocker(
  actor: MissionActor,
  id: string,
  blockerId: string,
  resolution: Record<string, unknown>,
): Promise<Mission> {
  const mission = await loadMission(actor, id);
  if (TERMINAL_MISSION_STATUSES.includes(mission.status)) invalidState(mission, "resolve a blocker on");
  const blocker = await loadOpenBlocker(id, blockerId);
  const normalized = normalizeMissionBlocker({
    kind: blocker.kind,
    payload: blocker.payload,
  });

  switch (blocker.kind) {
    case "input": {
      // A declared question list that could not be normalized (unknown shape)
      // must never collapse into "no questions" and let an empty resolution
      // through: the agent would wake without the answer it asked for.
      if (normalized.hasDeclaredQuestions && normalized.questions.length === 0) {
        throw new MissionActionError(
          400,
          "MISSION_BLOCKER_RESOLUTION_INVALID",
          "This blocker's questions couldn't be read. Reload the mission and try again.",
        );
      }
      if (normalized.questions.length > 0) {
        const raw = resolution.values;
        const values =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : null;
        const missing = normalized.questions.filter((question) => {
          const value = values?.[question.key];
          return typeof value !== "string" || !value.trim();
        });
        if (!values || missing.length > 0) {
          throw new MissionActionError(
            400,
            "MISSION_BLOCKER_RESOLUTION_INVALID",
            `Answer every question before sending${
              missing.length > 0
                ? `: ${missing.map((question) => question.label).join(", ")}`
                : ""
            }.`,
          );
        }
      }
      break;
    }
    case "secret": {
      const provider = normalized.provider;
      if (!provider) {
        throw new MissionActionError(
          400,
          "MISSION_BLOCKER_RESOLUTION_INVALID",
          "This blocker doesn't name a credential provider.",
        );
      }
      const stored = await getCredentialDecrypted(actor.userId, provider);
      const missing = normalized.fields.filter(
        (field) => !stored?.[field.key]?.trim(),
      );
      if (normalized.fields.length === 0 || missing.length > 0) {
        throw new MissionActionError(
          409,
          "MISSION_BLOCKER_UNRESOLVED",
          `Save the credential in the card first${
            missing.length > 0
              ? `: ${missing.map((field) => field.label).join(", ")}`
              : ""
          }.`,
        );
      }
      break;
    }
    case "tool": {
      const gap = await evaluateToolBlocker(
        mission,
        readToolBlockerRequest(blocker.payload),
      );
      if (!gap.attached) {
        if (!gap.catalogAvailable) {
          throw new MissionActionError(
            503,
            "MISSION_RESOLVER_UNAVAILABLE",
            gap.reason,
          );
        }
        throw new MissionActionError(
          409,
          "MISSION_BLOCKER_UNRESOLVED",
          gap.reason,
        );
      }
      break;
    }
    case "connection": {
      const provider = normalized.provider;
      const app = provider && appSlugForTool(provider);
      if (app) {
        if (!mission.tools.some((tool) => isMissionAppTool(tool) && tool.source === app)) break;
        const connected = await getActiveAppConnections(actor.userId, new Set([app])).catch(() => {
          throw new MissionActionError(503, "MISSION_RESOLVER_UNAVAILABLE", "Couldn’t verify your app connection. Try again shortly.");
        });
        if (!connected.has(app)) {
          throw new MissionActionError(409, "MISSION_BLOCKER_UNRESOLVED", normalized.message ?? "Connect this app first.");
        }
        break;
      }
      if (!provider || !isConnectionProvider(provider)) {
        throw new MissionActionError(
          400,
          "MISSION_BLOCKER_RESOLUTION_INVALID",
          "This blocker doesn't name a supported connection provider.",
        );
      }
      const row = await getConnection(actor.userId, provider);
      const readiness = connectionReadiness(row, provider);
      if (!readiness.ready) {
        const meta = connectionProviderMeta(provider);
        const message =
          readiness.stage === "app_credentials"
            ? `Save your ${meta.label} ${meta.appLabel} credentials first.`
            : readiness.stage === "scopes"
              ? `Reconnect your ${meta.label} ${meta.accountNoun} and approve the required permissions first.`
              : `Connect your ${meta.label} ${meta.accountNoun} first.`;
        throw new MissionActionError(
          409,
          "MISSION_BLOCKER_UNRESOLVED",
          message,
        );
      }
      break;
    }
    case "approval":
      throw new MissionActionError(
        409,
        "MISSION_BLOCKER_KIND",
        "Approvals are handled by the approval action, not the blocker card.",
      );
  }

  return withTransaction(
    resolveTransition(
      id,
      blocker,
      resolution,
      actor.userId,
      blockerResolutionMessage(blocker.kind, normalized, resolution),
    ),
  );
}

export interface ApprovalDecisionInput {
  accepted: boolean;
  note?: string;
}

/**
 * Resolve an `approval` blocker (plan §7.5): record the decision, cancel the
 * card, and queue the mission. The route is the executor, not the worker:
 *
 * - **tool-level** (payload carries `toolCallId`): the worker's next claim
 *   finds the parked cycle even after independent work and resumes that
 *   call with a trailing `ToolMessage`.
 * - **protocol-level** (no `toolCallId`): the decision is written as a user
 *   message so the next cycle's prompt receives it.
 *
 * The budget is checked before anything is written. A `waiting_approval`
 * cycle resumed without headroom would be stranded, so an exhausted budget
 * leaves the card open for a top-up (`409 MISSION_BUDGET_EXHAUSTED`).
 */
export async function resolveApproval(
  actor: MissionActor,
  id: string,
  blockerId: string,
  decision: ApprovalDecisionInput,
): Promise<Mission> {
  const mission = await loadMission(actor, id);
  if (TERMINAL_MISSION_STATUSES.includes(mission.status)) invalidState(mission, "approve a tool on");
  const blocker = await loadOpenBlocker(id, blockerId);
  if (blocker.kind !== "approval") {
    throw new MissionActionError(
      409,
      "MISSION_BLOCKER_KIND",
      "That blocker is not an approval.",
    );
  }
  if (!hasBudgetHeadroom(mission)) {
    throw new MissionActionError(
      409,
      "MISSION_BUDGET_EXHAUSTED",
      "The mission's cycle budget is exhausted. Top it up, then approve.",
    );
  }

  const toolCallId =
    typeof blocker.payload.toolCallId === "string" &&
    blocker.payload.toolCallId.trim().length > 0
      ? blocker.payload.toolCallId.trim()
      : null;
  const action =
    typeof blocker.payload.action === "string" &&
    blocker.payload.action.trim().length > 0
      ? blocker.payload.action.trim()
      : blocker.title;
  const note = decision.note?.trim() || undefined;
  const resolution: Record<string, unknown> = {
    accepted: decision.accepted,
    ...(note ? { note } : {}),
  };
  // Tool-level approve resumes the paused tool call with a ToolMessage, so the
  // protocol-level "Approved:" message would be a duplicate. A note attached
  // to an approve cannot ride that ToolMessage (Agno only reads `note` when
  // rejecting), so persist it for the agent's next cycle instead of dropping
  // what the user typed. Tool-level deny already carries its note in the
  // rejection payload.
  const message =
    toolCallId !== null
      ? decision.accepted && note
        ? `Approved: ${action}\nNote: ${note}`
        : null
      : decision.accepted
        ? `Approved: ${action}${note ? `\nNote: ${note}` : ""}`
        : `Denied: ${action}; do not proceed; propose an alternative.${
            note ? `\nNote: ${note}` : ""
          }`;

  return withTransaction(resolveTransition(id, blocker, resolution, actor.userId, message, {
    action, accepted: decision.accepted, toolLevel: toolCallId !== null,
    ...(toolCallId !== null ? { toolCallIds: approvalToolCallIds(blocker.payload) } : {}),
  }));
}

export interface SaveBlockerSecretInput {
  provider: string;
  values: Record<string, string>;
}

export interface SaveBlockerSecretResult {
  mission: Mission;
  blocker: MissionBlocker | null;
  resolved: boolean;
  warning: string | null;
}

/**
 * Save a `needs_secret` blocker's credential fields (write-only) and then
 * resolve the blocker in a SECOND transaction. The credential write is never
 * rolled back by a failed resolve: the plan's rule is "key first, then the
 * card can Check again".
 *
 * The provider and field keys are pinned to the blocker: a card can only
 * write the credential it was opened for, never an arbitrary provider.
 */
export async function saveBlockerSecret(
  actor: MissionActor,
  id: string,
  blockerId: string,
  input: SaveBlockerSecretInput,
): Promise<SaveBlockerSecretResult> {
  const mission = await loadMission(actor, id);
  if (TERMINAL_MISSION_STATUSES.includes(mission.status)) invalidState(mission, "save a credential for");
  const blocker = await loadOpenBlocker(id, blockerId);
  if (blocker.kind !== "secret") {
    throw new MissionActionError(
      409,
      "MISSION_BLOCKER_KIND",
      "This blocker doesn't take credentials.",
    );
  }
  const normalized = normalizeMissionBlocker({
    kind: blocker.kind,
    payload: blocker.payload,
  });
  const provider = normalized.provider;
  if (!provider) {
    throw new MissionActionError(
      400,
      "MISSION_BLOCKER_RESOLUTION_INVALID",
      "This blocker doesn't name a credential provider.",
    );
  }
  if (!isCredentialProvider(provider)) {
    throw new MissionActionError(
      400,
      "MISSION_BLOCKER_RESOLUTION_INVALID",
      "This blocker names an invalid credential provider.",
    );
  }
  if (input.provider !== provider) {
    throw new MissionActionError(
      400,
      "MISSION_BLOCKER_RESOLUTION_INVALID",
      "The provider doesn't match this blocker.",
    );
  }
  const declared = normalized.fields;
  if (declared.length === 0) {
    throw new MissionActionError(
      400,
      "MISSION_BLOCKER_RESOLUTION_INVALID",
      "This blocker doesn't declare any credential fields.",
    );
  }
  const invalidKey = declared.find((field) => !isCredentialFieldKey(field.key));
  if (invalidKey) {
    throw new MissionActionError(
      400,
      "MISSION_BLOCKER_RESOLUTION_INVALID",
      "This blocker declares an invalid credential field name.",
    );
  }
  const allowed = new Set(declared.map((field) => field.key));
  const submitted: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.values)) {
    if (!allowed.has(key)) {
      throw new MissionActionError(
        400,
        "MISSION_BLOCKER_RESOLUTION_INVALID",
        `Unknown field "${key}" for this blocker.`,
      );
    }
    const trimmed = value.trim();
    if (trimmed) submitted[key] = trimmed;
  }
  if (Object.keys(submitted).length === 0) {
    throw new MissionActionError(
      400,
      "MISSION_BLOCKER_RESOLUTION_INVALID",
      "Enter at least one credential field.",
    );
  }

  const existing = (await listCredentials(actor.userId)).find(
    (credential) => credential.provider === provider,
  );
  const kind = existing?.kind ?? (normalized.code?.includes("MODEL_KEY") ? "llm" : "tool");

  let mergeResult: { ok: true } | { ok: false; missing: string[] };
  try {
    mergeResult = await withKeyedLock(
      `credentials:${actor.userId}:${provider}`,
      () =>
        withTransaction(async (tx) => {
          await tx.query(
            `SELECT fields FROM credentials WHERE user_id = $1 AND provider = $2 FOR UPDATE`,
            [actor.userId, provider],
          );
          const stored = await getCredentialDecrypted(actor.userId, provider, tx);
          const fields = { ...(stored ?? {}), ...submitted };
          const missing = declared
            .filter((field) => !fields[field.key]?.trim())
            .map((field) => field.label);
          if (missing.length > 0) return { ok: false as const, missing };
          await setCredential(
            { userId: actor.userId, provider, kind, fields },
            tx,
          );
          return { ok: true as const };
        }),
    );
  } catch (err) {
    if (err instanceof KeyedLockUnavailableError) {
      throw new MissionActionError(
        503,
        "MISSION_RETRY_LATER",
        "Couldn't save the credential — please try again.",
      );
    }
    throw err;
  }
  if (!mergeResult.ok) {
    throw new MissionActionError(
      400,
      "MISSION_BLOCKER_RESOLUTION_INVALID",
      `Add every credential field: ${mergeResult.missing.join(", ")}`,
    );
  }

  const resolution = {
    saved: true,
    provider,
    fields: declared.map((field) => field.key),
  };
  try {
    const updated = await withTransaction(
      resolveTransition(
        id,
        blocker,
        resolution,
        actor.userId,
        blockerResolutionMessage("secret", normalized, resolution),
      ),
    );
    return {
      mission: updated,
      blocker: null,
      resolved: true,
      warning: null,
    };
  } catch (err) {
    // The credential is committed. Report the state instead of rolling the
    // save back (or pretending this request failed). The expected cause is a
    // lost blocked-state race; log it so a genuine fault stays visible.
    logWarn("[missions] credential saved but blocker resolve failed", err, {
      missionId: id,
      blockerId,
    });
    const current = await getMissionForUser(id, actor.userId, actor.orgId);
    if (!current) notFound();
    const open = await getOpenMissionBlocker(id);
    if (TERMINAL_MISSION_STATUSES.includes(current.status)) {
      return {
        mission: current,
        blocker: null,
        resolved: true,
        warning: "Your credential is saved. The mission already moved on.",
      };
    }
    if (!open) {
      return {
        mission: current,
        blocker: null,
        resolved: true,
        warning: "Your credential is saved.",
      };
    }
    return {
      mission: current,
      blocker: open,
      resolved: false,
      warning:
        open.id === blockerId
          ? "Your credential is saved, but the mission is still blocked. Use Check again in the card."
          : "Your credential is saved. The mission is waiting on a different blocker now.",
    };
  }
}

export async function markSeen(
  actor: MissionActor,
  id: string,
): Promise<Mission> {
  await loadMission(actor, id);
  const updated = await markMissionSeen(id);
  if (!updated) notFound();
  return updated;
}

export async function deleteMission(
  actor: MissionActor,
  id: string,
): Promise<DeleteMissionResult> {
  const result = await deleteMissionForUser(id, actor.userId, actor.orgId);
  if (result.status === "deleted" && result.storageKeys.length > 0) {
    // The rows are gone; object cleanup is best-effort and logged. A failure
    // must not resurrect the mission (the bucket owner can reap orphans).
    const outcomes = await Promise.allSettled(
      result.storageKeys.map((key) => deleteObject(key)),
    );
    outcomes.forEach((outcome, index) => {
      if (outcome.status === "rejected") {
        logWarn("[storage] failed to delete a mission artifact object", outcome.reason, {
          missionId: id,
          storageKey: result.storageKeys[index],
        });
      }
    });
  }
  return result;
}

/**
 * Auto-resolve every open `needs_connection` blocker for this user/provider
 * after a successful OAuth callback. Each mission resolves in its own
 * transaction; one already moved by another tab (or a stale row) is logged
 * and skipped, never rolled into another mission's outcome.
 *
 * Returns the number of missions queued. The connection grant is stored
 * before this runs, so a failure here is recoverable with Check again.
 */
export async function resolveConnectionBlockers(
  userId: string,
  provider: string,
): Promise<number> {
  const app = appSlugForTool(provider);
  if (app) {
    if (!(await getActiveAppConnections(userId, new Set([app]))).has(app)) return 0;
  } else if (!isConnectionProvider(provider) ||
    !connectionReadiness(await getConnection(userId, provider), provider).ready) {
    return 0;
  }

  const rows = await query<{ mission_id: string; blocker_id: string }>(
    `SELECT m.id AS mission_id, b.id AS blocker_id
     FROM missions m
     JOIN mission_blockers b
       ON b.mission_id = m.id AND b.status = 'open'
     WHERE m.user_id = $1
       AND (m.status = 'blocked' OR (m.status IN ('waiting','running','queued','paused')
            AND b.payload->>'taskId' IS NOT NULL))
       AND b.kind = 'connection'
       AND COALESCE(b.payload->>'provider', b.payload->'request'->>'provider') = $2`,
    [userId, provider],
  );

  let resolved = 0;
  for (const row of rows.rows) {
    try {
      const blocker = await getOpenMissionBlocker(row.mission_id);
      if (!blocker || blocker.id !== row.blocker_id) continue;
      await withTransaction(
        resolveTransition(
          row.mission_id,
          blocker,
          { provider, source: "oauth_callback" },
          userId,
          blockerResolutionMessage("connection", normalizeMissionBlocker({
            kind: "connection",
            payload: blocker.payload,
          }), { provider, source: "oauth_callback" }),
        ),
      );
      resolved += 1;
    } catch (err) {
      logWarn("[missions] failed to auto-resolve a connection blocker", err, {
        missionId: row.mission_id,
        provider,
      });
    }
  }
  return resolved;
}
