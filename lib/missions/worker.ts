/**
 * The mission worker loop (plan §8.1). One process runs up to
 * `MISSION_WORKER_CONCURRENCY` cycles at once; it claims one due mission at a
 * time from the lease-safe `claimDueMission`, runs it to settlement, and polls
 * again. The web process never runs a cycle, which is why stop/interrupt are
 * durable commands instead of a direct `runner.stop()`.
 *
 * The loop is deliberately thin. Everything stateful about a cycle lives in
 * `run-cycle.ts` and the store; this file owns only:
 * - boot-time recovery (a crashed worker's expired leases),
 * - the claim loop and its concurrency bound,
 * - periodic lease recovery and AgentOS session cleanup while running,
 * - graceful shutdown: abort in-flight runs, wait a bounded window for them
 *   to settle, and never launch a new cycle after the signal.
 *
 * Shutdown does NOT release leases for runs that are still in flight — the
 * run-cycle executor owns release, and releasing under a run that may still be
 * writing would let a second worker duplicate its writes. A run that ignores
 * the abort keeps its lease until expiry, and recovery settles it.
 */

import { logError, logWarn, TEXT_LIMIT } from "@/lib/log/error";
import { query } from "@/lib/db/pg";
import { runner } from "@/lib/agents/runner-instance";
import { claimDueMission, recoverExpiredLeases, type ClaimOptions } from "./scheduler";
import type { MissionWorkerConfig } from "./lease";
import {
  runMission,
  type RunMissionOptions,
  type RunMissionResult,
} from "./run-cycle";
import { releaseMissionLease, transitionMission } from "./store";
import type { Mission } from "./types";
import { cleanUpMissionSessions } from "./session-cleanup";

export interface MissionWorkerDeps {
  claim?: (options: ClaimOptions) => Promise<Mission | null>;
  recover?: () => Promise<unknown>;
  cleanupSessions?: () => Promise<void>;
  run?: (
    mission: Mission,
    options: RunMissionOptions,
  ) => Promise<RunMissionResult>;
  /** Test seam; defaults to a real timer (unref'd). */
  sleep?: (ms: number) => Promise<void>;
}

export interface MissionWorkerOptions {
  workerId: string;
  config: MissionWorkerConfig;
  deps?: MissionWorkerDeps;
  /** SIGINT/SIGTERM wiring from the script. */
  signal?: AbortSignal;
  /** How long shutdown waits for in-flight cycles. Default 30 s. */
  shutdownTimeoutMs?: number;
  /** Called after each cycle settles (metrics/tests). */
  onCycleFinished?: (result: RunMissionResult) => void;
}

/**
 * The production runner wiring. `runMission` takes its runner through deps
 * (tests inject a fake), so the worker must supply the shared
 * `PostgresAgentRunner` explicitly — without it every claimed mission dies
 * with "runMission requires a runner".
 */
export function runMissionWithRunner(
  mission: Mission,
  options: RunMissionOptions,
): Promise<RunMissionResult> {
  return runMission(mission, options, { runner });
}

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export class MissionWorker {
  private readonly workerId: string;
  private readonly config: MissionWorkerConfig;
  private readonly deps: Required<MissionWorkerDeps>;
  private readonly abort = new AbortController();
  private readonly shutdownTimeoutMs: number;
  private readonly onCycleFinished?: (result: RunMissionResult) => void;

  private running = false;
  private inFlight = 0;
  private recoveryTimer: NodeJS.Timeout | null = null;
  private claimFailed = false;
  private recoveryFailed = false;
  private recovering = false;
  private cleaningSessions = false;
  private idleWaiters: Array<() => void> = [];
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private stopRequested = false;

  constructor(options: MissionWorkerOptions) {
    this.workerId = options.workerId;
    this.config = options.config;
    this.shutdownTimeoutMs =
      options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    this.onCycleFinished = options.onCycleFinished;
    this.deps = {
      claim: options.deps?.claim ?? claimDueMission,
      recover: options.deps?.recover ?? (() => recoverExpiredLeases()),
      cleanupSessions: options.deps?.cleanupSessions ?? cleanUpMissionSessions,
      run: options.deps?.run ?? runMissionWithRunner,
      sleep: options.deps?.sleep ?? delay,
    };
    if (options.signal) {
      if (options.signal.aborted) this.stopRequested = true;
      else options.signal.addEventListener("abort", () => void this.stop(), {
        once: true,
      });
    }
  }

  /** Cycles launched but not yet settled. */
  get inFlightCount(): number {
    return this.inFlight;
  }

  /**
   * Run the claim loop until `stop()`/the shutdown signal. Resolves only after
   * in-flight cycles settle or the shutdown window expires.
   */
  start(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    if (this.stopRequested) return Promise.resolve();
    this.running = true;
    this.startPromise = this.loop();
    return this.startPromise;
  }

  /**
   * Claim and launch up to the remaining concurrency slots. Returns the number
   * started (0 means nothing was claimable this tick). Exposed for tests and
   * for a script that wants one deterministic tick.
   */
  async runOnce(): Promise<number> {
    if (this.stopRequested) return 0;
    let launched = 0;
    while (this.inFlight < this.config.concurrency) {
      let mission: Mission | null;
      try {
        mission = await this.deps.claim({
          workerId: this.workerId,
          leaseTtlMs: this.config.leaseTtlMs,
          maxConcurrentPerUser: this.config.maxConcurrentPerUser,
        });
      } catch (err) {
        if (!this.claimFailed) logError("[missions] claim failed", err);
        this.claimFailed = true;
        break;
      }
      this.claimFailed = false;
      if (!mission) break;

      if (this.stopRequested) {
        // The shutdown signal arrived while the claim was in flight. Give the
        // mission back without spending a cycle.
        await this.releaseUnstartedClaim(mission);
        break;
      }

      this.launch(mission);
      launched += 1;
    }
    return launched;
  }

  /** Stop claiming, abort in-flight runs, and wait (bounded) for them. */
  async stop(): Promise<void> {
    this.stopRequested = true;
    this.running = false;
    if (this.recoveryTimer) {
      clearInterval(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    this.abort.abort();
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this.waitForIdle();
    return this.stopPromise;
  }

  /** True once `stop()` has been requested. */
  get stopping(): boolean {
    return this.stopRequested;
  }

  private async loop(): Promise<void> {
    await this.recoverSafely();
    if (this.running) this.startMaintenance();

    while (this.running) {
      const started = await this.runOnce();
      if (!this.running) break;
      if (started === 0) await this.deps.sleep(this.config.pollMs);
    }
    await this.waitForIdle();
  }

  private startMaintenance(): void {
    void this.cleanUpSessionsSafely();
    this.recoveryTimer = setInterval(() => {
      void this.recoverSafely();
      void this.cleanUpSessionsSafely();
    }, this.config.recoveryIntervalMs);
    this.recoveryTimer.unref?.();
  }

  private async cleanUpSessionsSafely(): Promise<void> {
    if (this.cleaningSessions) return;
    this.cleaningSessions = true;
    try {
      await this.deps.cleanupSessions();
    } catch (err) {
      logWarn("[missions] could not process the AgentOS session cleanup queue", err);
    } finally {
      this.cleaningSessions = false;
      this.notifyIdle();
    }
  }

  private async recoverSafely(): Promise<void> {
    if (this.recovering) return;
    this.recovering = true;
    try {
      await this.deps.recover();
      this.recoveryFailed = false;
    } catch (err) {
      if (!this.recoveryFailed) logError("[missions] lease recovery failed", err);
      this.recoveryFailed = true;
    } finally {
      this.recovering = false;
    }
  }

  private launch(mission: Mission): void {
    this.inFlight += 1;
    const options: RunMissionOptions = {
      workerId: this.workerId,
      leaseTtlMs: this.config.leaseTtlMs,
      heartbeatMs: this.config.heartbeatMs,
      commandPollMs: this.config.commandPollMs,
      signal: this.abort.signal,
    };
    void this.deps
      .run(mission, options)
      .then((result) => {
        this.onCycleFinished?.(result);
      })
      .catch((err: unknown) => {
        logError("[missions] mission cycle failed", err, {
          missionId: mission.id.slice(0, 64),
        });
      })
      .finally(() => {
        this.inFlight -= 1;
        this.notifyIdle();
      });
  }

  /**
   * A claim that arrives after shutdown started is undone without a model
   * call: put it back in `queued` (which clears the lease) so another worker
   * can claim it immediately.
   */
  private async releaseUnstartedClaim(mission: Mission): Promise<void> {
    try {
      const queued = await transitionMission({
        id: mission.id,
        expected: "running",
        to: "queued",
        leaseOwner: this.workerId,
        patch: {
          wakeReason: "wake",
          nextWakeAt: new Date(),
          currentActivity: "Queued: the worker shut down before starting the cycle",
          lastActivityAt: new Date(),
        },
      });
      if (!queued) await releaseMissionLease(mission.id, this.workerId);
    } catch (err) {
      logWarn("[missions] could not release an unstarted claim", err, {
        missionId: mission.id.slice(0, 64),
      });
      await releaseMissionLease(mission.id, this.workerId).catch(() => undefined);
    }
  }

  private waitForIdle(): Promise<void> {
    if (this.inFlight === 0 && !this.cleaningSessions) return Promise.resolve();
    const idle = new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
    return Promise.race([idle, delay(this.shutdownTimeoutMs)]).then(
      () => undefined,
    );
  }

  private notifyIdle(): void {
    if (this.inFlight > 0 || this.cleaningSessions) return;
    const waiters = this.idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }
}

export function createMissionWorker(
  options: MissionWorkerOptions,
): MissionWorker {
  return new MissionWorker(options);
}

/* ---------------------------------------------------------------------- */
/* Schema readiness                                                       */
/* ---------------------------------------------------------------------- */

/** The migration the worker needs before its first claim (plan §8.1). */
export const MISSION_SCHEMA_MIGRATION_ID = "0049";

export interface WaitForMissionSchemaOptions {
  attempts?: number;
  intervalMs?: number;
  /** Test seam: true when `schema_migrations` contains the mission row. */
  hasMigration?: () => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Wait for the app's boot migration to land. The worker must never run
 * migrations itself: two processes racing DDL is a duplicate-key hazard, and
 * the app already applies the migration at boot (`instrumentation.ts`). A bounded
 * wait turns "the app has not started yet" into a clear operator error instead
 * of a worker that crash-loops on missing tables.
 */
export async function waitForMissionSchema(
  options: WaitForMissionSchemaOptions = {},
): Promise<void> {
  const attempts = options.attempts ?? 60;
  const intervalMs = options.intervalMs ?? 2_000;
  const sleep = options.sleep ?? delay;
  const hasMigration =
    options.hasMigration ??
    (async () => {
      const result = await query<{ id: string }>(
        "SELECT id FROM schema_migrations WHERE id = $1",
        [MISSION_SCHEMA_MIGRATION_ID],
      );
      return result.rows.length > 0;
    });

  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      if (await hasMigration()) return;
      lastError = undefined;
    } catch (err) {
      lastError = err;
    }
    if (attempt < attempts - 1) await sleep(intervalMs);
  }

  const detail =
    lastError instanceof Error
      ? ` Last error: ${lastError.message.slice(0, TEXT_LIMIT)}`
      : "";
  throw new Error(
    `Migration ${MISSION_SCHEMA_MIGRATION_ID} was not applied after ${attempts} attempt(s). ` +
      "Start the app once so it runs migrations at boot (or run `npm run migrate`), then start the worker." +
      detail,
  );
}
