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
  addMissionMessage,
  countActiveMissionsTx,
  deleteMissionForUser,
  enqueueMissionCommand,
  getMissionForUser,
  hasBudgetHeadroom,
  markMissionCommandSuperseded,
  markMissionSeen,
  topUpMissionBudget,
  transitionMission,
  transitionMissionTx,
  updateMissionSettings,
  withUserMissionLock,
  type DeleteMissionResult,
  type MissionSettingsPatch,
} from "./store";
import { TERMINAL_MISSION_STATUSES, type Mission, type MissionStatus } from "./types";
import {
  MISSION_LIFETIME_BUDGET_CAP,
  MISSION_MAX_BUDGET_STEP,
} from "./limits";

export type MissionActionErrorCode =
  | "MISSION_NOT_FOUND"
  | "MISSION_INVALID_STATE"
  | "MISSION_BUDGET_EXHAUSTED"
  | "MISSION_BUDGET_STEP"
  | "MISSION_LIMIT"
  | "MISSION_LIVE";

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
 * if the mission left the running plane before/just after the insert, the
 * command is superseded instead of surviving into a later reopen (a stale
 * `stop` would cancel the reopened mission). Terminal transitions supersede
 * pending commands themselves; this only catches the insert-after-commit
 * ordering.
 */
async function enqueueWhileRunning(
  actor: MissionActor,
  id: string,
  type: "pause" | "stop" | "interrupt",
): Promise<Mission> {
  const command = await enqueueMissionCommand(id, type);
  const current = await reload(actor, id);
  if (TERMINAL_MISSION_STATUSES.includes(current.status)) {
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
 * Pause. An idle mission pauses synchronously (and its blocker is cancelled);
 * a running mission gets a command and finishes its current cycle normally.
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
    cancelOpenBlocker: true,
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
  const mission = await loadMission(actor, id);
  if (mission.status !== "paused") invalidState(mission, "resume");
  if (!hasBudgetHeadroom(mission)) {
    throw new MissionActionError(
      409,
      "MISSION_BUDGET_EXHAUSTED",
      "The mission's cycle budget is exhausted. Top up the budget first.",
    );
  }
  const updated = await transitionMission({
    id,
    expected: "paused",
    to: "queued",
    patch: {
      wakeReason: "wake",
      needsAttention: false,
      consecutiveFailures:
        mission.pausedReason === "failures"
          ? 0
          : mission.consecutiveFailures,
      stallCount:
        mission.pausedReason === "stalled" ? 0 : mission.stallCount,
      currentActivity: "Queued to resume",
      currentActivityAt: new Date(),
    },
  });
  if (updated) return updated;
  const current = await reload(actor, id);
  if (current.status === "queued") return current;
  invalidState(current, "resume");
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
  const mission = await loadMission(actor, id);

  if (mission.status === "running") {
    await addMissionMessage({
      missionId: id,
      role: "user",
      kind: "steer",
      content: input.message,
      consumed: false,
    });
    if (input.interrupt) {
      return enqueueWhileRunning(actor, id, "interrupt");
    }
    return mission;
  }

  if (mission.status === "queued" || mission.status === "waiting") {
    const updated = await transitionMission({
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
      message: {
        role: "user",
        kind: "steer",
        content: input.message,
        consumed: false,
      },
    });
    if (updated) return updated;
    const current = await reload(actor, id);
    if (current.status === "running") {
      await addMissionMessage({
        missionId: id,
        role: "user",
        kind: "steer",
        content: input.message,
        consumed: false,
      });
      if (input.interrupt) {
        return enqueueWhileRunning(actor, id, "interrupt");
      }
      return current;
    }
    invalidState(current, "steer");
  }

  if (mission.status === "blocked" || mission.status === "paused") {
    await addMissionMessage({
      missionId: id,
      role: "user",
      kind: "steer",
      content: input.message,
      consumed: false,
    });
    return mission;
  }

  invalidState(mission, "steer");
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
  await loadMission(actor, id);
  const updated = await updateMissionSettings(id, patch);
  if (!updated) notFound();
  return updated;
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
  return deleteMissionForUser(id, actor.userId, actor.orgId);
}
