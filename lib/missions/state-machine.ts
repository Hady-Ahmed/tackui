/**
 * The mission state machine — one table of legal status transitions, shared
 * by the API routes (idle-state actions) and the worker (cycle outcomes).
 *
 * Two planes (plan §6.3): an idle-state action is applied synchronously by
 * the route; a running mission is controlled through durable commands the
 * worker applies in its own process. Either way the transition itself is
 * checked here, so an invalid transition is a programming error with a
 * stable error code, not a silent state corruption.
 */

import type { MissionStatus } from "./types";

/**
 * Legal transitions. Note what is deliberately absent:
 *
 * - `cancelled` is terminal (no reopen).
 * - `completed` only reopens to `queued` (a new goal means a new mission).
 * - `failed` only retries to `queued`.
 * - `blocked` never goes straight to `running`: resolving writes `queued`
 *   first, then the worker's claim is the running transition. Keeping that
 *   hop is what makes a resolve safe while no worker holds a lease.
 * - No transition INTO `running` except from `queued`/`waiting` — that is
 *   the worker claim, and it is guarded by the lease in the store.
 */
export const MISSION_TRANSITIONS: Record<MissionStatus, readonly MissionStatus[]> = {
  queued: ["running", "waiting", "blocked", "paused", "completed", "failed", "cancelled"],
  running: ["queued", "waiting", "blocked", "paused", "completed", "failed", "cancelled"],
  waiting: ["running", "queued", "blocked", "paused", "failed", "completed", "cancelled"],
  blocked: ["queued", "paused", "cancelled"],
  paused: ["queued", "cancelled"],
  completed: ["queued"],
  failed: ["queued"],
  cancelled: [],
};

export class InvalidMissionTransitionError extends Error {
  readonly code = "INVALID_MISSION_TRANSITION";
  readonly from: MissionStatus;
  readonly to: MissionStatus;

  constructor(from: MissionStatus, to: MissionStatus) {
    super(`Invalid mission transition: ${from} → ${to}`);
    this.name = "InvalidMissionTransitionError";
    this.from = from;
    this.to = to;
  }
}

export function canTransition(from: MissionStatus, to: MissionStatus): boolean {
  // Idempotent updates are not transitions (e.g. a recovery re-read that
  // confirms the same status). Callers that write only on a real change
  // still go through assertMissionTransition.
  if (from === to) return true;
  return MISSION_TRANSITIONS[from].includes(to);
}

export function assertMissionTransition(
  from: MissionStatus,
  to: MissionStatus,
): void {
  if (!canTransition(from, to)) {
    throw new InvalidMissionTransitionError(from, to);
  }
}

/** The worker may claim only these statuses (mirrors the claim SQL). */
export function isClaimable(status: MissionStatus): boolean {
  return status === "queued" || status === "waiting";
}
